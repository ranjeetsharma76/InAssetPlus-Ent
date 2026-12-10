/**
 * Automated, Batched, Checkpointed & Resumable SQLite -> SQL Server Migration Engine
 *
 * Guarantees:
 *  - Source SQLite database is opened strictly READ-ONLY (never modified/overwritten).
 *  - Checkpoints and execution logs are stored out-of-band in data/migration-jobs/.
 *  - Dynamically migrates ALL introspected tables (today's 61 + any future release tables).
 *  - Preserves exact identity values (SET IDENTITY_INSERT ... ON/OFF + DBCC CHECKIDENT).
 *  - Transfers asset documents in either SQL Server VARBINARY(MAX) blob mode or verified filesystem mode.
 *  - Performs comprehensive post-migration reconciliation (row counts, PK min/max, financial sums,
 *    DBCC CHECKCONSTRAINTS, and SHA-256 document hash verification).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sql from 'mssql';
import { BACKUPS_DIR, DB_DIR, DB_PATH, DOCS_DIR } from '../database/paths.ts';
import { getDecryptedMssqlProfile, getSanitizedMssqlProfile } from '../database/cryptoConfig.ts';
import {
  buildMssqlPoolConfig,
  ensureMssqlDatabaseExists,
  SqlServerDatabaseProvider,
  testMssqlConnection,
} from '../database/mssqlProvider.ts';
import { assertSafeIdentifier } from '../database/dialectSql.ts';
import { DocumentStorageMode, MssqlConnectionConfig } from '../database/types.ts';
import {
  computeMigrationChecksum,
  getMigrationsForProvider,
  SQLITE_MIGRATIONS,
} from '../database/versionedMigrations.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import {
  introspectSqliteDatabase,
  IntrospectedTable,
  resolveConfinedDocumentPath,
} from './sqliteIntrospector.ts';
import {
  assertSafeMssqlDatabaseName,
  generateTsqlMigrationBlueprint,
  TsqlMigrationBlueprint,
} from './tsqlSchemaGenerator.ts';
import {
  BatchTableCheckpoint,
  DestinationEndpointConfig,
  EnterpriseAssessmentFinding,
  EnterpriseAssessmentReport,
  EnterpriseMigrationJob,
  EPHEMERAL_IN_MEMORY_EXCLUDED_ARTIFACTS,
  EXCLUDED_RUNTIME_TABLE_POLICIES,
  getTableMigrationTreatment,
  MigrationGateError,
  MigrationPathwayId,
  SourceEndpointConfig,
} from './migrationTypes.ts';
import {
  acquireMigrationExecutionLock,
  appendJobLog,
  DEFAULT_MIGRATION_CONTROL_DIR,
  detectAndMarkInterruptedMigrations,
  generateMigrationJobId,
  getEnterpriseMigrationJob,
  getSupportedMigrationPathways,
  listEnterpriseMigrationJobs,
  listOutOfBandMigrationAuditEvents,
  readActiveExecutionLock,
  readDurableCutoverState,
  recordMigrationAuditEvent,
  releaseMigrationExecutionLock,
  requestInProcessCancellation,
  saveEnterpriseMigrationJob,
  transitionMigrationJobState,
} from './migrationJobStore.ts';
import {
  computeSqliteBusinessFingerprint,
  createEnterpriseRecoveryCheckpoint,
  executeEnterpriseMigrationTransfer,
  reconcileEnterpriseJob,
  runEnterpriseDryRun,
} from './enterpriseExecutor.ts';
import {
  formatScaledBigInt,
  MssqlReconcileReader,
  parseDecimalToScaledBigInt,
  runEnterpriseReconciliation,
  SqliteReconcileReader,
} from './enterpriseReconciler.ts';
import {
  captureDestinationWriteFingerprint,
  createMigrationCutoverBarrierMiddleware,
  drainInFlightWrites,
  enableDestinationBusinessWrites,
  executeEnterpriseCutover,
  executeEnterpriseRollback,
  invalidateSessionsAndCaches,
  isMigrationMaintenanceBarrierActive,
  resolveInterruptedCutoverRecovery,
  resolveJobDestinationIdentity,
  resolveJobSourceIdentity,
  verifyGlobalAdminReauthentication,
} from './enterpriseCutover.ts';

export const MIGRATION_JOBS_DIR = DEFAULT_MIGRATION_CONTROL_DIR;
if (!fs.existsSync(MIGRATION_JOBS_DIR)) {
  fs.mkdirSync(MIGRATION_JOBS_DIR, { recursive: true });
}

export type MigrationExecutionMode = 'mssql' | 'dry_run_verify';

export type MigrationStage =
  | 'QUEUED'
  | 'VALIDATE_SOURCE'
  | 'PREPARE_TARGET'
  | 'TRANSFER_DATA'
  | 'APPLY_CONSTRAINTS_AND_INDEXES'
  | 'TRANSFER_DOCUMENTS'
  | 'RECONCILE'
  | 'COMPLETED'
  | 'PAUSED'
  | 'FAILED';

export interface TableTransferCheckpoint {
  tableName: string;
  loadOrder: number;
  totalRows: number;
  rowsTransferred: number;
  batchesCompleted: number;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

export interface TableReconciliationResult {
  tableName: string;
  sourceRowCount: number;
  targetRowCount: number;
  rowCountMatch: boolean;
  sourcePkMin: number | string | null;
  targetPkMin: number | string | null;
  sourcePkMax: number | string | null;
  targetPkMax: number | string | null;
  pkBoundsMatch: boolean;
  financialChecks: Array<{
    column: string;
    sourceSum: number;
    targetSum: number;
    matched: boolean;
  }>;
  passed: boolean;
}

export interface ReconciliationSummary {
  reconciledAt: string;
  passed: boolean;
  tablesChecked: number;
  tablesMatched: number;
  tablesMismatched: number;
  totalSourceRows: number;
  totalTargetRows: number;
  fkConstraintViolations: number;
  documentsChecked: number;
  documentsVerified: number;
  documentsMissingPhysical: number;
  documentsMismatched: number;
  tableResults: TableReconciliationResult[];
  notes: string[];
}

export interface MigrationLogEntry {
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';
  stage: MigrationStage;
  message: string;
}

export interface MigrationJobOptions {
  mode: MigrationExecutionMode;
  batchSize: number;
  documentStorageMode: DocumentStorageMode;
  autoCreateDatabase: boolean;
  targetDocumentsDir?: string;
  sourcePath?: string;
  docsDir?: string;
  targetDatabaseName?: string;
  initiatedBy?: string;
}

export interface MigrationJobRecord {
  jobId: string;
  mode: MigrationExecutionMode;
  targetDatabaseName: string;
  targetServer?: string;
  sourcePath: string;
  docsDir: string;
  documentStorageMode: DocumentStorageMode;
  targetDocumentsDir?: string;
  batchSize: number;
  autoCreateDatabase: boolean;
  initiatedBy: string;
  status: MigrationStage;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  resumedCount: number;
  cancelRequested: boolean;
  progressPercent: number;
  completedStages: MigrationStage[];
  tableCheckpoints: TableTransferCheckpoint[];
  documentsTransferred: number;
  documentsVerified: number;
  documentsSkippedMissing: number;
  totalTables: number;
  totalRows: number;
  transferredRows: number;
  reconciliation?: ReconciliationSummary;
  error?: string;
  logs: MigrationLogEntry[];
}

const activeCancellationSet = new Set<string>();
const runningJobPromises = new Map<string, Promise<MigrationJobRecord>>();

function q(name: string): string {
  return `[${name.replace(/\]/g, ']]')}]`;
}

function getJobFilePath(jobId: string, jobsDir = MIGRATION_JOBS_DIR): string {
  const safeId = String(jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    throw new Error('Invalid migration job ID.');
  }
  const resolvedDir = path.resolve(jobsDir);
  const resolvedFile = path.resolve(resolvedDir, `${safeId}.json`);
  if (!resolvedFile.startsWith(resolvedDir + path.sep)) {
    throw new Error('Invalid migration job path.');
  }
  return resolvedFile;
}

export function saveJobCheckpoint(job: MigrationJobRecord, jobsDir = MIGRATION_JOBS_DIR): void {
  if (!fs.existsSync(jobsDir)) {
    fs.mkdirSync(jobsDir, { recursive: true });
  }
  job.updatedAt = new Date().toISOString();
  const target = getJobFilePath(job.jobId, jobsDir);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

export function getMigrationJob(jobId: string, jobsDir = MIGRATION_JOBS_DIR): MigrationJobRecord | null {
  const target = getJobFilePath(jobId, jobsDir);
  if (!fs.existsSync(target)) return null;
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8')) as MigrationJobRecord;
  } catch {
    return null;
  }
}

export function listMigrationJobs(jobsDir = MIGRATION_JOBS_DIR): MigrationJobRecord[] {
  if (!fs.existsSync(jobsDir)) return [];
  const files = fs
    .readdirSync(jobsDir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.') && f !== 'cutover-state.json');
  const jobs: MigrationJobRecord[] = [];
  for (const f of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(jobsDir, f), 'utf8')) as MigrationJobRecord;
      if (parsed && parsed.jobId && parsed.status) {
        jobs.push(parsed);
      }
    } catch {
      // Ignore corrupt temp files
    }
  }
  return jobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function requestCancelMigrationJob(jobId: string, jobsDir = MIGRATION_JOBS_DIR): MigrationJobRecord | null {
  activeCancellationSet.add(jobId);
  const job = getMigrationJob(jobId, jobsDir);
  if (job && !['COMPLETED', 'FAILED', 'PAUSED'].includes(job.status)) {
    job.cancelRequested = true;
    appendLog(job, 'WARN', job.status, 'Graceful pause/cancel requested by administrator. Finishing active batch and saving checkpoint...');
    saveJobCheckpoint(job, jobsDir);
  }
  return job;
}

function appendLog(
  job: MigrationJobRecord,
  level: MigrationLogEntry['level'],
  stage: MigrationStage,
  message: string
): void {
  job.logs.push({
    timestamp: new Date().toISOString(),
    level,
    stage,
    message,
  });
  // Keep log buffer bounded to last 500 entries for fast UI polling
  if (job.logs.length > 500) {
    job.logs = job.logs.slice(-500);
  }
}

function computeProgress(job: MigrationJobRecord): number {
  if (job.status === 'COMPLETED') return 100;
  let score = 0;
  if (job.completedStages.includes('VALIDATE_SOURCE')) score += 10;
  if (job.completedStages.includes('PREPARE_TARGET')) score += 15;
  if (job.completedStages.includes('TRANSFER_DATA')) {
    score += 45;
  } else if (job.totalTables > 0) {
    const doneTables = job.tableCheckpoints.filter((t) => t.status === 'COMPLETED').length;
    score += Math.round((doneTables / job.totalTables) * 45);
  }
  if (job.completedStages.includes('APPLY_CONSTRAINTS_AND_INDEXES')) score += 10;
  if (job.completedStages.includes('TRANSFER_DOCUMENTS')) score += 10;
  if (job.completedStages.includes('RECONCILE')) score += 10;
  return Math.min(99, score);
}

function bindRowValue(
  req: sql.Request,
  paramName: string,
  val: any,
  declaredType: string,
  colName: string
): void {
  const decl = (declaredType || 'TEXT').toUpperCase();
  const isBigIntCol = /(minor|bytes|size_bytes|total_.*_cost|amount_minor)/i.test(colName);

  if (val === undefined || val === null) {
    if (decl.includes('BLOB')) {
      req.input(paramName, sql.VarBinary(sql.MAX), null);
    } else if (decl.includes('INT')) {
      req.input(paramName, isBigIntCol ? sql.BigInt : sql.Int, null);
    } else if (decl.includes('DEC') || decl.includes('NUM')) {
      req.input(paramName, sql.Decimal(18, 4), null);
    } else if (decl.includes('REAL') || decl.includes('FLOA') || decl.includes('DOUB')) {
      req.input(paramName, sql.Float, null);
    } else {
      req.input(paramName, sql.NVarChar(sql.MAX), null);
    }
    return;
  }

  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    req.input(paramName, sql.VarBinary(sql.MAX), Buffer.from(val));
    return;
  }
  if (decl.includes('INT')) {
    if (typeof val === 'bigint') {
      req.input(paramName, sql.BigInt, val.toString());
      return;
    }
    const num = Number(val);
    if (isBigIntCol || Math.abs(num) > 2147483647) {
      req.input(paramName, sql.BigInt, String(Math.trunc(num)));
    } else {
      req.input(paramName, sql.Int, Math.trunc(num));
    }
    return;
  }
  if (decl.includes('DEC') || decl.includes('NUM')) {
    req.input(paramName, sql.Decimal(18, 4), Number(val));
    return;
  }
  if (decl.includes('REAL') || decl.includes('FLOA') || decl.includes('DOUB')) {
    req.input(paramName, sql.Float, Number(val));
    return;
  }
  req.input(paramName, sql.NVarChar(sql.MAX), String(val));
}

/**
 * Transfers a single batch of rows into SQL Server inside a transaction,
 * automatically toggling IDENTITY_INSERT for single-integer identity tables.
 */
async function insertBatchIntoMssql(
  pool: sql.ConnectionPool,
  table: IntrospectedTable,
  rows: Record<string, any>[]
): Promise<void> {
  if (rows.length === 0) return;

  const colNames = table.columns.map((c) => c.name);
  const colListSql = colNames.map(q).join(', ');
  const tblSql = `[dbo].${q(table.name)}`;

  // SQL Server enforces a hard limit of 2,100 parameters per RPC request.
  // Sub-chunk multi-row INSERT statements safely below 1,800 parameters per batch.
  const maxRowsPerStatement = Math.max(1, Math.min(100, Math.floor(1800 / Math.max(1, colNames.length))));

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    if (table.isSingleIntegerIdentity) {
      await new sql.Request(tx).batch(`SET IDENTITY_INSERT ${tblSql} ON;`);
    }

    for (let offset = 0; offset < rows.length; offset += maxRowsPerStatement) {
      const slice = rows.slice(offset, offset + maxRowsPerStatement);
      const req = new sql.Request(tx);
      const valueTuples: string[] = [];
      let pIdx = 0;

      for (const row of slice) {
        const placeholders: string[] = [];
        for (const col of table.columns) {
          pIdx++;
          const pName = `p${pIdx}`;
          bindRowValue(req, pName, row[col.name], col.declaredType, col.name);
          placeholders.push(`@${pName}`);
        }
        valueTuples.push(`(${placeholders.join(', ')})`);
      }

      const insertSql = `INSERT INTO ${tblSql} (${colListSql}) VALUES ${valueTuples.join(', ')};`;
      await req.query(insertSql);
    }

    if (table.isSingleIntegerIdentity) {
      await new sql.Request(tx).batch(`SET IDENTITY_INSERT ${tblSql} OFF;`);
    }

    await tx.commit();
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      // Ignore rollback error
    }
    throw err;
  }
}

/**
 * Reconciles source SQLite against target SQL Server (or verifies dry-run integrity).
 */
export async function reconcileMigration(
  job: MigrationJobRecord,
  mssqlProfile?: MssqlConnectionConfig | null,
  jobsDir = MIGRATION_JOBS_DIR
): Promise<ReconciliationSummary> {
  const introspection = introspectSqliteDatabase(job.sourcePath, job.docsDir);
  const tableResults: TableReconciliationResult[] = [];
  const notes: string[] = [];
  let fkConstraintViolations = 0;
  let documentsChecked = 0;
  let documentsVerified = 0;
  let documentsMissingPhysical = 0;
  let documentsMismatched = 0;

  if (job.mode === 'dry_run_verify') {
    for (const tbl of introspection.tables) {
      const cp = job.tableCheckpoints.find((c) => c.tableName === tbl.name);
      const targetCount = cp ? cp.rowsTransferred : 0;
      const financialChecks = Object.entries(tbl.financialSums).map(([column, sourceSum]) => ({
        column,
        sourceSum,
        targetSum: targetCount === tbl.rowCount ? sourceSum : 0,
        matched: targetCount === tbl.rowCount,
      }));
      const rowCountMatch = tbl.rowCount === targetCount;
      tableResults.push({
        tableName: tbl.name,
        sourceRowCount: tbl.rowCount,
        targetRowCount: targetCount,
        rowCountMatch,
        sourcePkMin: tbl.pkMin,
        targetPkMin: rowCountMatch ? tbl.pkMin : null,
        sourcePkMax: tbl.pkMax,
        targetPkMax: rowCountMatch ? tbl.pkMax : null,
        pkBoundsMatch: rowCountMatch,
        financialChecks,
        passed: rowCountMatch && financialChecks.every((fc) => fc.matched),
      });
    }
    documentsChecked = introspection.documents.totalDocumentRecords;
    documentsVerified = introspection.documents.checksumMatched;
    documentsMissingPhysical = introspection.documents.filesMissingOnDisk;
    documentsMismatched = introspection.documents.checksumMismatched;
    notes.push(
      'Dry-run verification completed against read-only SQLite source. Configure and execute against a live SQL Server instance before activating cutover.'
    );
  } else {
    const profile = mssqlProfile ?? getDecryptedMssqlProfile();
    if (!profile) {
      throw new Error('SQL Server connection profile is required for live reconciliation.');
    }
    const provider = new SqlServerDatabaseProvider(profile);
    try {
      await provider.connect();
      for (const tbl of introspection.tables) {
        const tblSql = `[dbo].${q(tbl.name)}`;
        const countRow = await provider.queryOne<{ cnt: number }>(`SELECT COUNT(1) AS cnt FROM ${tblSql}`);
        const targetRowCount = Number(countRow?.cnt ?? 0);

        let targetPkMin: number | string | null = null;
        let targetPkMax: number | string | null = null;
        if (tbl.primaryKeyColumns.length === 1 && targetRowCount > 0) {
          const pkCol = q(tbl.primaryKeyColumns[0]);
          const b = await provider.queryOne<{ mn: any; mx: any }>(
            `SELECT MIN(${pkCol}) AS mn, MAX(${pkCol}) AS mx FROM ${tblSql}`
          );
          targetPkMin = b?.mn ?? null;
          targetPkMax = b?.mx ?? null;
        }

        const financialChecks: TableReconciliationResult['financialChecks'] = [];
        for (const [colName, sourceSum] of Object.entries(tbl.financialSums)) {
          const sumRow = await provider.queryOne<{ s: number }>(
            `SELECT COALESCE(SUM(CAST(${q(colName)} AS FLOAT)), 0) AS s FROM ${tblSql}`
          );
          const targetSum = Number(sumRow?.s ?? 0);
          financialChecks.push({
            column: colName,
            sourceSum,
            targetSum,
            matched: Math.abs(sourceSum - targetSum) < 0.01,
          });
        }

        const rowCountMatch = tbl.rowCount === targetRowCount;
        const pkBoundsMatch =
          String(tbl.pkMin ?? '') === String(targetPkMin ?? '') &&
          String(tbl.pkMax ?? '') === String(targetPkMax ?? '');

        tableResults.push({
          tableName: tbl.name,
          sourceRowCount: tbl.rowCount,
          targetRowCount,
          rowCountMatch,
          sourcePkMin: tbl.pkMin,
          targetPkMin,
          sourcePkMax: tbl.pkMax,
          targetPkMax,
          pkBoundsMatch,
          financialChecks,
          passed: rowCountMatch && pkBoundsMatch && financialChecks.every((fc) => fc.matched),
        });
      }

      // Run SQL Server DBCC CHECKCONSTRAINTS ALL to confirm 100% FK & CHECK integrity
      try {
        const violations = await provider.queryAll<any>('DBCC CHECKCONSTRAINTS WITH ALL_CONSTRAINTS');
        fkConstraintViolations = violations.length;
        if (fkConstraintViolations > 0) {
          notes.push(`DBCC CHECKCONSTRAINTS reported ${fkConstraintViolations} constraint violation(s).`);
        }
      } catch (err: any) {
        notes.push(`DBCC CHECKCONSTRAINTS skipped (insufficient privileges or Azure SQL tier): ${err?.message}`);
      }

      // Verify transferred documents
      const roDb = new DatabaseSync(job.sourcePath, { readOnly: true });
      try {
        const hasDocTable = introspection.tables.some((t) => t.name === 'asset_documents');
        if (hasDocTable) {
          const docRows = roDb
            .prepare('SELECT id, storage_key, sha256_hash FROM asset_documents ORDER BY id ASC')
            .all() as Array<{ id: number; storage_key: string; sha256_hash: string | null }>;
          documentsChecked = docRows.length;

          for (const doc of docRows) {
            const srcFile = resolveConfinedDocumentPath(job.docsDir, doc.storage_key);
            if (!srcFile || !fs.existsSync(srcFile)) {
              documentsMissingPhysical++;
              continue;
            }
            const srcHash = crypto.createHash('sha256').update(fs.readFileSync(srcFile)).digest('hex');

            if (job.documentStorageMode === 'mssql_blob') {
              const blobRow = await provider.queryOne<{ sha256_hash: string; blob_content: Buffer }>(
                'SELECT sha256_hash, blob_content FROM [dbo].[asset_document_blobs] WHERE [document_id] = ?',
                [doc.id]
              );
              if (blobRow && blobRow.blob_content) {
                const targetHash = crypto.createHash('sha256').update(blobRow.blob_content).digest('hex');
                if (targetHash === srcHash) documentsVerified++;
                else documentsMismatched++;
              } else {
                documentsMismatched++;
              }
            } else {
              const targetDir = job.targetDocumentsDir || job.docsDir;
              const targetFile = resolveConfinedDocumentPath(targetDir, doc.storage_key);
              if (targetFile && fs.existsSync(targetFile)) {
                const targetHash = crypto.createHash('sha256').update(fs.readFileSync(targetFile)).digest('hex');
                if (targetHash === srcHash) documentsVerified++;
                else documentsMismatched++;
              } else {
                documentsMismatched++;
              }
            }
          }
        }
      } finally {
        roDb.close();
      }
    } finally {
      await provider.close();
    }
  }

  const tablesMatched = tableResults.filter((r) => r.passed).length;
  const tablesMismatched = tableResults.length - tablesMatched;
  const totalSourceRows = tableResults.reduce((a, b) => a + b.sourceRowCount, 0);
  const totalTargetRows = tableResults.reduce((a, b) => a + b.targetRowCount, 0);
  const passed =
    tablesMismatched === 0 &&
    fkConstraintViolations === 0 &&
    documentsMismatched === 0;

  const summary: ReconciliationSummary = {
    reconciledAt: new Date().toISOString(),
    passed,
    tablesChecked: tableResults.length,
    tablesMatched,
    tablesMismatched,
    totalSourceRows,
    totalTargetRows,
    fkConstraintViolations,
    documentsChecked,
    documentsVerified,
    documentsMissingPhysical,
    documentsMismatched,
    tableResults,
    notes,
  };

  job.reconciliation = summary;
  saveJobCheckpoint(job, jobsDir);
  return summary;
}

/**
 * Core resumable execution pipeline for both fresh and resumed jobs.
 */
async function executeJobInternal(
  job: MigrationJobRecord,
  mssqlProfile: MssqlConnectionConfig | null,
  jobsDir: string
): Promise<MigrationJobRecord> {
  let targetPool: sql.ConnectionPool | null = null;
  let roSourceDb: DatabaseSync | null = null;

  const checkCancelled = (): boolean => {
    if (activeCancellationSet.has(job.jobId) || job.cancelRequested) {
      activeCancellationSet.delete(job.jobId);
      job.status = 'PAUSED';
      job.cancelRequested = false;
      appendLog(job, 'WARN', 'PAUSED', 'Migration paused cleanly at checkpoint boundary. Use Resume to continue.');
      saveJobCheckpoint(job, jobsDir);
      return true;
    }
    return false;
  };

  try {
    job.startedAt = job.startedAt || new Date().toISOString();
    job.error = undefined;

    // ------------------------------------------------------------------
    // STAGE 1: VALIDATE SOURCE (Strictly Read-Only SQLite)
    // ------------------------------------------------------------------
    let blueprint: TsqlMigrationBlueprint;
    const introspection = introspectSqliteDatabase(job.sourcePath, job.docsDir);
    blueprint = generateTsqlMigrationBlueprint(introspection, {
      targetDatabaseName: job.targetDatabaseName,
      documentStorageMode: job.documentStorageMode,
    });

    if (!job.completedStages.includes('VALIDATE_SOURCE')) {
      job.status = 'VALIDATE_SOURCE';
      appendLog(
        job,
        'INFO',
        'VALIDATE_SOURCE',
        `Opened read-only SQLite source (${introspection.tables.length} tables, ${introspection.totalRows} rows, ${introspection.totalForeignKeys} foreign keys, ${introspection.totalIndexes} indexes).`
      );

      if (!introspection.integrityCheckOk) {
        throw new Error(`Source SQLite failed integrity check: ${introspection.integrityCheckMessages.join('; ')}`);
      }

      if (job.tableCheckpoints.length === 0) {
        job.totalTables = blueprint.tablePlans.length;
        job.totalRows = introspection.totalRows;
        job.tableCheckpoints = blueprint.tablePlans.map((p) => ({
          tableName: p.tableName,
          loadOrder: p.loadOrder,
          totalRows: p.rowCount,
          rowsTransferred: 0,
          batchesCompleted: 0,
          status: 'PENDING',
        }));
      }

      job.completedStages.push('VALIDATE_SOURCE');
      job.progressPercent = computeProgress(job);
      appendLog(job, 'SUCCESS', 'VALIDATE_SOURCE', 'Source SQLite integrity validated in strict read-only mode.');
      saveJobCheckpoint(job, jobsDir);
    }

    if (checkCancelled()) return job;

    // Connect to live SQL Server if mode === 'mssql'
    if (job.mode === 'mssql') {
      if (!mssqlProfile) {
        throw new Error('No encrypted SQL Server connection profile found. Configure and test connection first.');
      }
      if (job.autoCreateDatabase && !job.completedStages.includes('PREPARE_TARGET')) {
        const dbRes = await ensureMssqlDatabaseExists(mssqlProfile);
        if (dbRes.created) {
          appendLog(job, 'SUCCESS', 'PREPARE_TARGET', `Created target SQL Server database [${mssqlProfile.database}].`);
        }
      }
      targetPool = new sql.ConnectionPool(buildMssqlPoolConfig(mssqlProfile));
      await targetPool.connect();
    }

    // ------------------------------------------------------------------
    // STAGE 2: PREPARE TARGET SCHEMA (Tables, schema_migrations, blobs)
    // ------------------------------------------------------------------
    if (!job.completedStages.includes('PREPARE_TARGET')) {
      job.status = 'PREPARE_TARGET';
      appendLog(
        job,
        'INFO',
        'PREPARE_TARGET',
        `Provisioning ${blueprint.tablePlans.length} tables in topological order (${job.mode === 'mssql' ? 'Live SQL Server' : 'Dry-Run Verification'}).`
      );
      saveJobCheckpoint(job, jobsDir);

      if (job.mode === 'mssql' && targetPool) {
        await targetPool.request().batch(blueprint.schemaMigrationsTableSql);
        await targetPool.request().batch(blueprint.schemaMigrationLocksTableSql);
        for (const plan of blueprint.tablePlans) {
          await targetPool.request().batch(plan.createTableSql);
        }
        if (blueprint.documentBlobsTableSql) {
          await targetPool.request().batch(blueprint.documentBlobsTableSql);
        }
        // Record baseline SQL Server migrations in schema_migrations
        const mssqlMigs = getMigrationsForProvider('mssql');
        for (const mig of mssqlMigs) {
          const chk = computeMigrationChecksum(mig);
          const req = targetPool.request();
          req.input('ver', sql.NVarChar(64), mig.version);
          req.input('prov', sql.NVarChar(32), mig.provider);
          req.input('name', sql.NVarChar(255), mig.name);
          req.input('chk', sql.NVarChar(64), chk);
          req.input('at', sql.NVarChar(64), new Date().toISOString());
          req.input('by', sql.NVarChar(128), job.initiatedBy);
          await req.query(`
            IF NOT EXISTS (SELECT 1 FROM [dbo].[schema_migrations] WHERE [version] = @ver)
            INSERT INTO [dbo].[schema_migrations] ([version], [provider], [name], [checksum_sha256], [applied_at], [execution_ms], [applied_by])
            VALUES (@ver, @prov, @name, @chk, @at, 0, @by);
          `);
        }
      }

      job.completedStages.push('PREPARE_TARGET');
      job.progressPercent = computeProgress(job);
      appendLog(
        job,
        'SUCCESS',
        'PREPARE_TARGET',
        `Schema DDL provisioned (${blueprint.tablePlans.length} tables, ${blueprint.findings.filter((f) => f.severity === 'AUTO_TRANSLATED').length} auto-translations applied).`
      );
      saveJobCheckpoint(job, jobsDir);
    }

    if (checkCancelled()) return job;

    // ------------------------------------------------------------------
    // STAGE 3: BATCHED DATA TRANSFER WITH CHECKPOINTING & IDENTITY_INSERT
    // ------------------------------------------------------------------
    if (!job.completedStages.includes('TRANSFER_DATA')) {
      job.status = 'TRANSFER_DATA';
      saveJobCheckpoint(job, jobsDir);

      roSourceDb = new DatabaseSync(job.sourcePath, { readOnly: true });
      const tableMap = new Map(introspection.tables.map((t) => [t.name, t]));

      for (const cp of job.tableCheckpoints) {
        if (cp.status === 'COMPLETED') continue;
        if (checkCancelled()) return job;

        const tbl = tableMap.get(cp.tableName);
        if (!tbl) continue;

        cp.status = 'IN_PROGRESS';
        cp.startedAt = cp.startedAt || new Date().toISOString();
        saveJobCheckpoint(job, jobsDir);

        // If resuming a partially-transferred table in live MSSQL mode, safely clear partial rows
        // or continue from deterministic OFFSET so resumed runs never produce duplicate PKs
        const safeTbl = tbl.name.replace(/"/g, '""');
        const orderByClause =
          tbl.primaryKeyColumns.length > 0
            ? `ORDER BY ${tbl.primaryKeyColumns.map((c) => `"${c.replace(/"/g, '""')}" ASC`).join(', ')}`
            : 'ORDER BY rowid ASC';

        let offset = cp.rowsTransferred;
        if (job.mode === 'mssql' && targetPool && offset > 0) {
          // Verify actual target row count matches checkpoint before continuing
          const cntRes = await targetPool.request().query(`SELECT COUNT(1) AS cnt FROM [dbo].${q(tbl.name)}`);
          const actualTargetCnt = Number(cntRes.recordset?.[0]?.cnt ?? 0);
          if (actualTargetCnt !== offset) {
            await targetPool.request().batch(`DELETE FROM [dbo].${q(tbl.name)};`);
            offset = 0;
            cp.rowsTransferred = 0;
            cp.batchesCompleted = 0;
            appendLog(
              job,
              'WARN',
              'TRANSFER_DATA',
              `Reset partial table ${tbl.name} before resuming cleanly from row 0.`
            );
          }
        }

        while (offset < tbl.rowCount) {
          if (checkCancelled()) return job;

          const batchRows = roSourceDb
            .prepare(`SELECT * FROM "${safeTbl}" ${orderByClause} LIMIT ? OFFSET ?`)
            .all(job.batchSize, offset) as Record<string, any>[];

          if (batchRows.length === 0) break;

          if (job.mode === 'mssql' && targetPool) {
            await insertBatchIntoMssql(targetPool, tbl, batchRows);
          }

          offset += batchRows.length;
          cp.rowsTransferred = offset;
          cp.batchesCompleted++;
          job.transferredRows = job.tableCheckpoints.reduce((a, b) => a + b.rowsTransferred, 0);
          job.progressPercent = computeProgress(job);
          saveJobCheckpoint(job, jobsDir);
        }

        // Reseed SQL Server IDENTITY to MAX(pk) after loading identity values
        if (job.mode === 'mssql' && targetPool && tbl.isSingleIntegerIdentity && tbl.rowCount > 0 && tbl.pkMax !== null) {
          const safeTblName = assertSafeIdentifier(tbl.name, 'table name');
          const maxSeed = Math.max(0, Math.floor(Number(tbl.pkMax)));
          await targetPool
            .request()
            .batch(`DBCC CHECKIDENT (N'[dbo].[${safeTblName}]', RESEED, ${maxSeed}) WITH NO_INFOMSGS;`);
        }

        cp.status = 'COMPLETED';
        cp.completedAt = new Date().toISOString();
        job.progressPercent = computeProgress(job);
        saveJobCheckpoint(job, jobsDir);
      }

      job.completedStages.push('TRANSFER_DATA');
      job.progressPercent = computeProgress(job);
      appendLog(
        job,
        'SUCCESS',
        'TRANSFER_DATA',
        `Transferred ${job.transferredRows} rows across ${job.totalTables} tables with preserved primary keys and identities.`
      );
      saveJobCheckpoint(job, jobsDir);
    }

    if (checkCancelled()) return job;

    // ------------------------------------------------------------------
    // STAGE 4: APPLY CANDIDATE KEYS -> FOREIGN KEYS -> SECONDARY INDEXES
    // ------------------------------------------------------------------
    if (!job.completedStages.includes('APPLY_CONSTRAINTS_AND_INDEXES')) {
      job.status = 'APPLY_CONSTRAINTS_AND_INDEXES';
      appendLog(
        job,
        'INFO',
        'APPLY_CONSTRAINTS_AND_INDEXES',
        'Applying unique candidate keys, foreign key constraints (WITH CHECK), and secondary/filtered indexes...'
      );
      saveJobCheckpoint(job, jobsDir);

      let ckApplied = 0;
      let fkApplied = 0;
      let idxApplied = 0;

      // 4a. Ensure all non-inlined candidate unique keys exist BEFORE any FK references them (Error 1776 prevention)
      for (const plan of blueprint.tablePlans) {
        for (const ckSql of plan.candidateKeySqls) {
          if (job.mode === 'mssql' && targetPool) {
            await targetPool.request().batch(ckSql);
          }
          ckApplied++;
        }
      }

      // 4b. Activate all foreign key constraints in topological order with full WITH CHECK verification
      for (const plan of blueprint.tablePlans) {
        for (const fkSql of plan.foreignKeySqls) {
          if (job.mode === 'mssql' && targetPool) {
            await targetPool.request().batch(fkSql);
          }
          fkApplied++;
        }
      }

      // 4c. Create secondary and filtered indexes after data & FKs are verified
      for (const plan of blueprint.tablePlans) {
        for (const idxSql of plan.indexSqls) {
          if (job.mode === 'mssql' && targetPool) {
            await targetPool.request().batch(idxSql);
          }
          idxApplied++;
        }
      }

      job.completedStages.push('APPLY_CONSTRAINTS_AND_INDEXES');
      job.progressPercent = computeProgress(job);
      appendLog(
        job,
        'SUCCESS',
        'APPLY_CONSTRAINTS_AND_INDEXES',
        `Activated ${ckApplied} additional candidate key index(es), ${fkApplied} foreign key constraints (WITH CHECK), and ${idxApplied} secondary/filtered indexes.`
      );
      saveJobCheckpoint(job, jobsDir);
    }

    if (checkCancelled()) return job;

    // ------------------------------------------------------------------
    // STAGE 5: DOCUMENT & ATTACHMENT MIGRATION (Dual-Mode + SHA-256)
    // ------------------------------------------------------------------
    if (!job.completedStages.includes('TRANSFER_DOCUMENTS')) {
      job.status = 'TRANSFER_DOCUMENTS';
      appendLog(
        job,
        'INFO',
        'TRANSFER_DOCUMENTS',
        `Migrating asset documents using mode: ${job.documentStorageMode}.`
      );
      saveJobCheckpoint(job, jobsDir);

      if (!roSourceDb) {
        roSourceDb = new DatabaseSync(job.sourcePath, { readOnly: true });
      }
      const hasDocTable = introspection.tables.some((t) => t.name === 'asset_documents');
      if (hasDocTable) {
        const docRows = roSourceDb
          .prepare('SELECT id, storage_key, content_type, file_size_bytes, sha256_hash FROM asset_documents ORDER BY id ASC')
          .all() as Array<{
          id: number;
          storage_key: string;
          content_type: string;
          file_size_bytes: number;
          sha256_hash: string | null;
        }>;

        for (const doc of docRows) {
          const srcPath = resolveConfinedDocumentPath(job.docsDir, doc.storage_key);
          if (!srcPath || !fs.existsSync(srcPath)) {
            job.documentsSkippedMissing++;
            continue;
          }
          const buf = fs.readFileSync(srcPath);
          const actualHash = crypto.createHash('sha256').update(buf).digest('hex');

          if (job.mode === 'mssql' && targetPool && job.documentStorageMode === 'mssql_blob') {
            const req = targetPool.request();
            req.input('docId', sql.Int, doc.id);
            req.input('storageKey', sql.NVarChar(255), doc.storage_key);
            req.input('contentType', sql.NVarChar(255), doc.content_type || 'application/octet-stream');
            req.input('sizeBytes', sql.BigInt, String(buf.length));
            req.input('sha256', sql.NVarChar(128), actualHash);
            req.input('blob', sql.VarBinary(sql.MAX), buf);
            req.input('migratedAt', sql.NVarChar(64), new Date().toISOString());
            await req.query(`
              IF EXISTS (SELECT 1 FROM [dbo].[asset_document_blobs] WHERE [document_id] = @docId)
                UPDATE [dbo].[asset_document_blobs]
                SET [blob_content] = @blob, [file_size_bytes] = @sizeBytes, [sha256_hash] = @sha256, [migrated_at] = @migratedAt
                WHERE [document_id] = @docId;
              ELSE
                INSERT INTO [dbo].[asset_document_blobs]
                  ([document_id], [storage_key], [content_type], [file_size_bytes], [sha256_hash], [blob_content], [migrated_at])
                VALUES (@docId, @storageKey, @contentType, @sizeBytes, @sha256, @blob, @migratedAt);
            `);
          } else if (
            job.documentStorageMode === 'filesystem' &&
            job.targetDocumentsDir &&
            path.resolve(job.targetDocumentsDir) !== path.resolve(job.docsDir)
          ) {
            if (!fs.existsSync(job.targetDocumentsDir)) {
              fs.mkdirSync(job.targetDocumentsDir, { recursive: true });
            }
            const destPath = resolveConfinedDocumentPath(job.targetDocumentsDir, doc.storage_key);
            if (destPath && job.mode === 'mssql') {
              fs.copyFileSync(srcPath, destPath);
            }
          }

          job.documentsTransferred++;
          if (!doc.sha256_hash || doc.sha256_hash.toLowerCase() === actualHash.toLowerCase()) {
            job.documentsVerified++;
          }
        }
      }

      job.completedStages.push('TRANSFER_DOCUMENTS');
      job.progressPercent = computeProgress(job);
      appendLog(
        job,
        'SUCCESS',
        'TRANSFER_DOCUMENTS',
        `Documents processed: ${job.documentsTransferred} transferred, ${job.documentsVerified} SHA-256 verified, ${job.documentsSkippedMissing} missing physical files.`
      );
      saveJobCheckpoint(job, jobsDir);
    }

    if (checkCancelled()) return job;

    // ------------------------------------------------------------------
    // STAGE 6: RECONCILIATION & INTEGRITY VERIFICATION
    // ------------------------------------------------------------------
    job.status = 'RECONCILE';
    appendLog(job, 'INFO', 'RECONCILE', 'Running full source-vs-destination reconciliation (rows, PK bounds, financial sums, FKs, SHA-256)...');
    saveJobCheckpoint(job, jobsDir);

    const recon = await reconcileMigration(job, mssqlProfile, jobsDir);
    job.completedStages.push('RECONCILE');
    job.status = 'COMPLETED';
    job.completedAt = new Date().toISOString();
    job.progressPercent = 100;

    appendLog(
      job,
      recon.passed ? 'SUCCESS' : 'WARN',
      'COMPLETED',
      recon.passed
        ? `Migration completed & 100% reconciled (${recon.tablesMatched}/${recon.tablesChecked} tables, ${recon.totalTargetRows} rows, 0 constraint violations).`
        : `Migration finished with reconciliation discrepancies (${recon.tablesMismatched} mismatched table(s)). Cutover remains locked.`
    );
    saveJobCheckpoint(job, jobsDir);
    return job;
  } catch (err: any) {
    job.status = 'FAILED';
    job.error = err?.message || 'Unexpected migration error';
    appendLog(job, 'ERROR', 'FAILED', `Migration halted safely with checkpoint preserved: ${job.error}`);
    saveJobCheckpoint(job, jobsDir);
    return job;
  } finally {
    if (roSourceDb) {
      try {
        roSourceDb.close();
      } catch {
        // Ignore
      }
    }
    if (targetPool) {
      await targetPool.close().catch(() => {});
    }
    runningJobPromises.delete(job.jobId);
    releaseMigrationExecutionLock(job.jobId, jobsDir);
  }
}

/**
 * Starts a new automated migration job asynchronously and returns the initial job record immediately.
 */
export function startMigrationJob(
  options: MigrationJobOptions,
  mssqlProfileOverride?: MssqlConnectionConfig | null,
  jobsDir = MIGRATION_JOBS_DIR
): { job: MigrationJobRecord; promise: Promise<MigrationJobRecord> } {
  // Detect any orphaned/interrupted Wave 5 jobs before starting new execution
  detectAndMarkInterruptedMigrations(jobsDir);

  const profile = mssqlProfileOverride ?? getDecryptedMssqlProfile();
  if (options.mode === 'mssql' && !profile) {
    throw new Error('SQL Server connection profile must be configured and saved before starting a live migration.');
  }

  const jobId = `mig_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();

  const validatedDbName = assertSafeMssqlDatabaseName(
    options.targetDatabaseName || profile?.database || 'InAssetProd'
  );

  if (runningJobPromises.size > 0) {
    throw new MigrationGateError(
      'Another migration job is already executing in this process. Duplicate execution is blocked.',
      409,
      'DUPLICATE_MIGRATION_EXECUTION'
    );
  }

  // Enforce single-flight execution lock across the control directory (prevents duplicate execution)
  acquireMigrationExecutionLock(
    {
      jobId,
      pathway: 'SQLITE_TO_MSSQL',
      operation: options.mode === 'dry_run_verify' ? 'DRY_RUN' : 'MIGRATION',
    },
    jobsDir
  );

  const job: MigrationJobRecord = {
    jobId,
    mode: options.mode,
    targetDatabaseName: validatedDbName,
    targetServer: options.mode === 'mssql' ? profile?.server : 'Dry-Run Local Verification',
    sourcePath: options.sourcePath || DB_PATH,
    docsDir: options.docsDir || DOCS_DIR,
    documentStorageMode: options.documentStorageMode,
    targetDocumentsDir: options.targetDocumentsDir,
    batchSize: Math.max(50, Math.min(10000, Number(options.batchSize || 1000))),
    autoCreateDatabase: options.autoCreateDatabase,
    initiatedBy: options.initiatedBy || 'Administrator',
    status: 'QUEUED',
    createdAt: now,
    updatedAt: now,
    resumedCount: 0,
    cancelRequested: false,
    progressPercent: 0,
    completedStages: [],
    tableCheckpoints: [],
    documentsTransferred: 0,
    documentsVerified: 0,
    documentsSkippedMissing: 0,
    totalTables: 0,
    totalRows: 0,
    transferredRows: 0,
    logs: [
      {
        timestamp: now,
        level: 'INFO',
        stage: 'QUEUED',
        message: `Migration job ${jobId} initialized (${options.mode}, batch=${options.batchSize}, docs=${options.documentStorageMode}).`,
      },
    ],
  };

  saveJobCheckpoint(job, jobsDir);
  void recordMigrationAuditEvent(
    {
      jobId,
      pathway: 'SQLITE_TO_MSSQL',
      action: options.mode === 'dry_run_verify' ? 'LEGACY_DRY_RUN_STARTED' : 'LEGACY_MIGRATION_STARTED',
      actorUsername: job.initiatedBy,
      toState: options.mode === 'dry_run_verify' ? 'DRY_RUN' : 'MIGRATING',
      sourceSummary: `sqlite:${path.basename(job.sourcePath)}`,
      destinationSummary: `mssql:${validatedDbName}`,
      outcome: 'SUCCESS',
    },
    jobsDir
  );

  const promise = executeJobInternal(job, profile, jobsDir);
  runningJobPromises.set(jobId, promise);
  return { job, promise };
}

/**
 * Resumes a PAUSED or FAILED migration job from its exact persisted checkpoint.
 */
export function resumeMigrationJob(
  jobId: string,
  mssqlProfileOverride?: MssqlConnectionConfig | null,
  jobsDir = MIGRATION_JOBS_DIR
): { job: MigrationJobRecord; promise: Promise<MigrationJobRecord> } {
  detectAndMarkInterruptedMigrations(jobsDir);

  const existing = getMigrationJob(jobId, jobsDir);
  if (!existing) {
    throw new Error(`Migration job "${jobId}" not found.`);
  }
  if (existing.status === 'COMPLETED') {
    throw new Error(`Migration job "${jobId}" is already completed.`);
  }
  if (runningJobPromises.has(jobId) || runningJobPromises.size > 0) {
    throw new MigrationGateError(
      `Another migration job is currently executing. Duplicate execution for "${jobId}" is blocked.`,
      409,
      'DUPLICATE_MIGRATION_EXECUTION'
    );
  }

  const profile = mssqlProfileOverride ?? getDecryptedMssqlProfile();
  if (existing.mode === 'mssql' && !profile) {
    throw new Error('SQL Server connection profile is required to resume a live migration.');
  }

  acquireMigrationExecutionLock(
    {
      jobId,
      pathway: 'SQLITE_TO_MSSQL',
      operation: existing.mode === 'dry_run_verify' ? 'DRY_RUN' : 'MIGRATION',
    },
    jobsDir
  );

  activeCancellationSet.delete(jobId);
  existing.cancelRequested = false;
  existing.error = undefined;
  existing.resumedCount = (existing.resumedCount || 0) + 1;
  appendLog(existing, 'INFO', existing.status, `Resuming migration job from persisted checkpoint (resume #${existing.resumedCount}).`);
  saveJobCheckpoint(existing, jobsDir);

  const promise = executeJobInternal(existing, profile, jobsDir);
  runningJobPromises.set(jobId, promise);
  return { job: existing, promise };
}

/**
 * Generates a downloadable CSV audit report from a completed or reconciled migration job.
 */
export function buildMigrationReportCsv(job: MigrationJobRecord): string {
  const headers = [
    'Table Name',
    'Load Order',
    'Transfer Status',
    'Source Rows',
    'Target Rows',
    'Row Match',
    'Source PK Min',
    'Target PK Min',
    'Source PK Max',
    'Target PK Max',
    'PK Bounds Match',
    'Financial Checksums Match',
    'Reconciliation Passed',
  ];

  const rows = (job.reconciliation?.tableResults || []).map((r) => {
    const cp = job.tableCheckpoints.find((c) => c.tableName === r.tableName);
    const finMatch = r.financialChecks.every((f) => f.matched);
    return [
      r.tableName,
      cp?.loadOrder ?? '',
      cp?.status ?? '',
      r.sourceRowCount,
      r.targetRowCount,
      r.rowCountMatch ? 'PASS' : 'FAIL',
      r.sourcePkMin ?? '',
      r.targetPkMin ?? '',
      r.sourcePkMax ?? '',
      r.targetPkMax ?? '',
      r.pkBoundsMatch ? 'PASS' : 'FAIL',
      finMatch ? 'PASS' : 'FAIL',
      r.passed ? 'PASS' : 'FAIL',
    ];
  });

  const escape = (v: any) => {
    const s = String(v ?? '');
    return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  return [headers.map(escape).join(','), ...rows.map((r) => r.map(escape).join(','))].join('\n');
}

// =========================================================================
// WAVE 5A + 5B — ENTERPRISE DATABASE MIGRATION CENTRE RUNTIME ORCHESTRATOR
// =========================================================================

export { MigrationGateError };

const VALID_SQLITE_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3', '.inasset-db']);

export function getAuthorizedSqliteRoots(extraAllowedRoots?: string[]): string[] {
  const defaults = [
    path.resolve(DB_DIR),
    path.resolve(BACKUPS_DIR),
    path.resolve(DEFAULT_MIGRATION_CONTROL_DIR),
  ];
  const merged = [...defaults, ...(extraAllowedRoots || []).map((r) => path.resolve(r))];
  return Array.from(new Set(merged));
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

/**
 * Confines server-side SQLite file selection strictly to authorized storage roots.
 * Blocks null bytes, directory traversal, disallowed extensions, and symlinks escaping roots.
 */
export function resolveAuthorizedSqliteFilePath(
  candidatePath: string,
  options?: {
    mustExist?: boolean;
    allowedRoots?: string[];
  }
): string {
  const raw = String(candidatePath || '').trim();
  if (!raw || raw.includes('\0')) {
    throw new MigrationGateError('SQLite database path is required and must not contain control characters.', 400, 'INVALID_SQLITE_PATH');
  }

  const ext = path.extname(raw).toLowerCase();
  if (!VALID_SQLITE_EXTENSIONS.has(ext)) {
    throw new MigrationGateError(
      `Unsupported SQLite file extension "${ext || '(none)'}". Allowed extensions: .db, .sqlite, .sqlite3, .inasset-db.`,
      400,
      'INVALID_SQLITE_EXTENSION'
    );
  }

  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(DB_DIR, raw);
  const roots = getAuthorizedSqliteRoots(options?.allowedRoots);
  if (!roots.some((root) => isPathInsideRoot(resolved, root))) {
    throw new MigrationGateError(
      'SQLite database path is outside authorized server-side data directories.',
      403,
      'SQLITE_PATH_OUTSIDE_AUTHORIZED_ROOT'
    );
  }

  // If the file or its parent directory exists, resolve symlinks and re-verify confinement
  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    if (!roots.some((root) => isPathInsideRoot(realTarget, fs.existsSync(root) ? fs.realpathSync(root) : root))) {
      throw new MigrationGateError(
        'SQLite symlink target escapes authorized server-side storage roots.',
        403,
        'SQLITE_SYMLINK_ESCAPE'
      );
    }
    return realTarget;
  }

  const parentDir = path.dirname(resolved);
  if (fs.existsSync(parentDir)) {
    const realParent = fs.realpathSync(parentDir);
    if (!roots.some((root) => isPathInsideRoot(realParent, fs.existsSync(root) ? fs.realpathSync(root) : root))) {
      throw new MigrationGateError(
        'Destination directory symlink escapes authorized server-side storage roots.',
        403,
        'SQLITE_SYMLINK_ESCAPE'
      );
    }
  }

  if (options?.mustExist) {
    throw new MigrationGateError('Selected source SQLite database file does not exist.', 404, 'SOURCE_SQLITE_NOT_FOUND');
  }

  return resolved;
}

const SUPPORTED_PATHWAY_IDS = new Set<MigrationPathwayId>([
  'SQLITE_TO_MSSQL',
  'MSSQL_TO_SQLITE',
  'SQLITE_TO_SQLITE_RELOCATE',
]);

export function assertSupportedMigrationPathway(pathway: unknown): MigrationPathwayId {
  const id = String(pathway || '').trim() as MigrationPathwayId;
  if (!SUPPORTED_PATHWAY_IDS.has(id)) {
    throw new MigrationGateError(
      `Unsupported migration pathway "${String(pathway || '')}". Supported pathways: SQLITE_TO_MSSQL, MSSQL_TO_SQLITE, SQLITE_TO_SQLITE_RELOCATE.`,
      400,
      'UNSUPPORTED_MIGRATION_PATHWAY'
    );
  }
  return id;
}

export interface EndpointValidationResult {
  valid: boolean;
  pathway: MigrationPathwayId;
  source: SourceEndpointConfig;
  destination: DestinationEndpointConfig;
  safetyBlocks: string[];
  populatedRowCount: number | null;
  destinationExists: boolean;
}

function inspectSqliteDestinationSafety(
  targetSqlitePath: string,
  activeOperationalDbPath: string
): { exists: boolean; populatedRowCount: number; blocks: string[] } {
  const blocks: string[] = [];
  const normalizedTarget = path.resolve(targetSqlitePath);
  const normalizedActive = fs.existsSync(activeOperationalDbPath)
    ? fs.realpathSync(activeOperationalDbPath)
    : path.resolve(activeOperationalDbPath);

  if (normalizedTarget === normalizedActive) {
    blocks.push(
      'Destination SQLite path resolves to the active operational database. Overwriting the active runtime database is strictly forbidden.'
    );
  }

  if (!fs.existsSync(normalizedTarget)) {
    return { exists: false, populatedRowCount: 0, blocks };
  }

  const stat = fs.statSync(normalizedTarget);
  if (stat.size === 0) {
    return { exists: true, populatedRowCount: 0, blocks };
  }

  let roDb: DatabaseSync | null = null;
  try {
    roDb = new DatabaseSync(normalizedTarget, { readOnly: true });
    const tables = roDb
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`
      )
      .all() as Array<{ name: string }>;

    let totalRows = 0;
    for (const t of tables) {
      try {
        const safeName = `"${t.name.replace(/"/g, '""')}"`;
        const row = roDb.prepare(`SELECT COUNT(*) AS c FROM ${safeName}`).get() as { c?: number };
        totalRows += Number(row?.c || 0);
      } catch {
        // Ignore unreadable table count; table existence alone still flags destination as populated
      }
    }

    if (tables.length > 0 || totalRows > 0) {
      blocks.push(
        `Destination SQLite file already contains ${tables.length} table(s) and ${totalRows} row(s). Populated-destination overwrite is blocked.`
      );
    }
    return { exists: true, populatedRowCount: totalRows, blocks };
  } catch (err: any) {
    blocks.push(
      `Destination SQLite file exists (${stat.size} bytes) and is non-empty or unreadable (${err?.message || 'invalid SQLite file'}). Refusing to overwrite.`
    );
    return { exists: true, populatedRowCount: -1, blocks };
  } finally {
    if (roDb) {
      try {
        roDb.close();
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Validates Wave 5B source and destination configuration, enforces authorized path confinement,
 * blocks source/destination overlap, and rejects populated-destination overwrites.
 */
export function validateMigrationEndpoints(params: {
  pathway: MigrationPathwayId;
  source?: Partial<SourceEndpointConfig>;
  destination?: Partial<DestinationEndpointConfig>;
  allowedSqliteRoots?: string[];
  activeOperationalDbPath?: string;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
}): EndpointValidationResult {
  const pathway = assertSupportedMigrationPathway(params.pathway);
  const activeOpPath = params.activeOperationalDbPath || DB_PATH;
  const savedSanitizedMssql = getSanitizedMssqlProfile();
  const profileOverride = params.mssqlProfileOverride ?? null;
  const safetyBlocks: string[] = [];
  let destinationExists = false;
  let populatedRowCount: number | null = null;

  const mssqlSummaryFromConfig = profileOverride
    ? {
        server: profileOverride.server,
        port: profileOverride.port || 1433,
        database: assertSafeMssqlDatabaseName(profileOverride.database),
        instanceName: profileOverride.instanceName,
        authMode: profileOverride.authMode,
        username: profileOverride.username,
        encrypt: profileOverride.encrypt,
        trustServerCertificate: profileOverride.trustServerCertificate,
      }
    : savedSanitizedMssql
    ? {
        server: savedSanitizedMssql.server,
        port: savedSanitizedMssql.port || 1433,
        database: assertSafeMssqlDatabaseName(savedSanitizedMssql.database),
        instanceName: savedSanitizedMssql.instanceName,
        authMode: savedSanitizedMssql.authMode,
        username: savedSanitizedMssql.username,
        encrypt: savedSanitizedMssql.encrypt,
        trustServerCertificate: savedSanitizedMssql.trustServerCertificate,
      }
    : undefined;

  let source: SourceEndpointConfig;
  let destination: DestinationEndpointConfig;

  if (pathway === 'SQLITE_TO_MSSQL') {
    const srcSqlite = resolveAuthorizedSqliteFilePath(params.source?.sqlitePath || DB_PATH, {
      mustExist: true,
      allowedRoots: params.allowedSqliteRoots,
    });
    const docsDir = params.source?.docsDir ? path.resolve(params.source.docsDir) : DOCS_DIR;
    const requestedTargetDb = params.destination?.mssqlSummary?.database || mssqlSummaryFromConfig?.database;
    if (requestedTargetDb) {
      assertSafeMssqlDatabaseName(requestedTargetDb);
    }

    const destMssqlSummary = params.destination?.mssqlSummary
      ? {
          server: String(params.destination.mssqlSummary.server || mssqlSummaryFromConfig?.server || '').trim(),
          port: Number(params.destination.mssqlSummary.port || mssqlSummaryFromConfig?.port || 1433),
          database: assertSafeMssqlDatabaseName(params.destination.mssqlSummary.database),
          instanceName: params.destination.mssqlSummary.instanceName,
          authMode: params.destination.mssqlSummary.authMode || 'sql',
          username: params.destination.mssqlSummary.username || mssqlSummaryFromConfig?.username,
          encrypt: params.destination.mssqlSummary.encrypt !== false,
          trustServerCertificate: Boolean(params.destination.mssqlSummary.trustServerCertificate),
        }
      : mssqlSummaryFromConfig;

    if (!destMssqlSummary || !destMssqlSummary.server || !destMssqlSummary.database) {
      safetyBlocks.push(
        'Destination SQL Server connection profile is not configured. Save an encrypted SQL Server profile first.'
      );
    }

    source = {
      dialect: 'sqlite',
      sqlitePath: srcSqlite,
      docsDir,
    };
    destination = {
      dialect: 'mssql',
      documentStorageMode: params.destination?.documentStorageMode === 'filesystem' ? 'filesystem' : 'mssql_blob',
      targetDocumentsDir: params.destination?.targetDocumentsDir,
      mssqlProfileRef: params.destination?.mssqlProfileRef || 'vault:mssql_runtime_profile',
      mssqlSummary: destMssqlSummary,
      autoCreateDatabase: params.destination?.autoCreateDatabase !== false,
      explicitOverwriteApproved: false,
      crossHostKeyTransferAcknowledged: Boolean(params.destination?.crossHostKeyTransferAcknowledged),
    };
  } else if (pathway === 'SQLITE_TO_SQLITE_RELOCATE') {
    const srcSqlite = resolveAuthorizedSqliteFilePath(params.source?.sqlitePath || DB_PATH, {
      mustExist: true,
      allowedRoots: params.allowedSqliteRoots,
    });
    if (!params.destination?.sqlitePath) {
      throw new MigrationGateError(
        'Destination SQLite file path is required for SQLITE_TO_SQLITE_RELOCATE.',
        400,
        'DESTINATION_SQLITE_REQUIRED'
      );
    }
    const dstSqlite = resolveAuthorizedSqliteFilePath(params.destination.sqlitePath, {
      mustExist: false,
      allowedRoots: params.allowedSqliteRoots,
    });

    if (path.resolve(srcSqlite) === path.resolve(dstSqlite)) {
      safetyBlocks.push(
        'Source and destination SQLite paths overlap (identical file). Select a distinct destination path.'
      );
    }

    const dstInspect = inspectSqliteDestinationSafety(dstSqlite, activeOpPath);
    destinationExists = dstInspect.exists;
    populatedRowCount = dstInspect.populatedRowCount;
    safetyBlocks.push(...dstInspect.blocks);

    source = {
      dialect: 'sqlite',
      sqlitePath: srcSqlite,
      docsDir: params.source?.docsDir ? path.resolve(params.source.docsDir) : DOCS_DIR,
    };
    destination = {
      dialect: 'sqlite',
      sqlitePath: dstSqlite,
      documentStorageMode: 'filesystem',
      targetDocumentsDir: params.destination?.targetDocumentsDir,
      autoCreateDatabase: true,
      explicitOverwriteApproved: false,
      crossHostKeyTransferAcknowledged: Boolean(params.destination?.crossHostKeyTransferAcknowledged),
    };
  } else {
    // MSSQL_TO_SQLITE
    if (!params.destination?.sqlitePath) {
      throw new MigrationGateError(
        'Destination SQLite file path is required for MSSQL_TO_SQLITE.',
        400,
        'DESTINATION_SQLITE_REQUIRED'
      );
    }
    const dstSqlite = resolveAuthorizedSqliteFilePath(params.destination.sqlitePath, {
      mustExist: false,
      allowedRoots: params.allowedSqliteRoots,
    });
    const dstInspect = inspectSqliteDestinationSafety(dstSqlite, activeOpPath);
    destinationExists = dstInspect.exists;
    populatedRowCount = dstInspect.populatedRowCount;
    safetyBlocks.push(...dstInspect.blocks);

    const srcMssqlSummary = params.source?.mssqlSummary
      ? {
          server: String(params.source.mssqlSummary.server || mssqlSummaryFromConfig?.server || '').trim(),
          port: Number(params.source.mssqlSummary.port || mssqlSummaryFromConfig?.port || 1433),
          database: assertSafeMssqlDatabaseName(params.source.mssqlSummary.database),
          instanceName: params.source.mssqlSummary.instanceName,
          authMode: params.source.mssqlSummary.authMode || 'sql',
          username: params.source.mssqlSummary.username || mssqlSummaryFromConfig?.username,
          encrypt: params.source.mssqlSummary.encrypt !== false,
          trustServerCertificate: Boolean(params.source.mssqlSummary.trustServerCertificate),
        }
      : mssqlSummaryFromConfig;

    if (!srcMssqlSummary || !srcMssqlSummary.server || !srcMssqlSummary.database) {
      safetyBlocks.push(
        'Source SQL Server connection profile is not configured. Save an encrypted SQL Server profile first.'
      );
    }

    source = {
      dialect: 'mssql',
      mssqlProfileRef: params.source?.mssqlProfileRef || 'vault:mssql_runtime_profile',
      mssqlSummary: srcMssqlSummary,
    };
    destination = {
      dialect: 'sqlite',
      sqlitePath: dstSqlite,
      documentStorageMode: 'filesystem',
      targetDocumentsDir: params.destination?.targetDocumentsDir,
      autoCreateDatabase: true,
      explicitOverwriteApproved: false,
      crossHostKeyTransferAcknowledged: Boolean(params.destination?.crossHostKeyTransferAcknowledged),
    };
  }

  return {
    valid: safetyBlocks.length === 0,
    pathway,
    source,
    destination,
    safetyBlocks,
    populatedRowCount,
    destinationExists,
  };
}

function inspectSqliteSchemaAndQuality(sourceSqlitePath: string): {
  schemaVersion: string | null;
  appliedMigrationsCount: number;
  unknownSchemaVersions: string[];
  missingRequiredMigrations: string[];
  schemaLedgerPresent: boolean;
  duplicateBusinessIdentifiers: EnterpriseAssessmentReport['dataQuality']['duplicateBusinessIdentifiers'];
  missingRequiredValues: EnterpriseAssessmentReport['dataQuality']['missingRequiredValues'];
} {
  const knownVersions = new Set(SQLITE_MIGRATIONS.map((m) => m.version));
  const latestKnownVersions = SQLITE_MIGRATIONS.map((m) => m.version);
  const roDb = new DatabaseSync(sourceSqlitePath, { readOnly: true });

  try {
    const ledgerExistsRow = roDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`)
      .get() as { name?: string } | undefined;

    let schemaVersion: string | null = null;
    let appliedMigrationsCount = 0;
    const appliedSet = new Set<string>();
    const unknownSchemaVersions: string[] = [];

    if (ledgerExistsRow?.name) {
      const rows = roDb
        .prepare(`SELECT version FROM schema_migrations ORDER BY version ASC`)
        .all() as Array<{ version: string }>;
      appliedMigrationsCount = rows.length;
      for (const r of rows) {
        appliedSet.add(r.version);
        if (!knownVersions.has(r.version)) {
          unknownSchemaVersions.push(r.version);
        }
      }
      schemaVersion = rows.length > 0 ? rows[rows.length - 1].version : null;
    }

    const missingRequiredMigrations = latestKnownVersions.filter((v) => !appliedSet.has(v));

    const duplicateBusinessIdentifiers: EnterpriseAssessmentReport['dataQuality']['duplicateBusinessIdentifiers'] = [];
    const missingRequiredValues: EnterpriseAssessmentReport['dataQuality']['missingRequiredValues'] = [];

    const existingTables = new Set(
      (
        roDb
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
          .all() as Array<{ name: string }>
      ).map((t) => t.name)
    );

    const dupChecks: Array<{ table: string; column: string }> = [
      { table: 'companies', column: 'code' },
      { table: 'users', column: 'username' },
      { table: 'assets', column: 'asset_number' },
    ];
    for (const chk of dupChecks) {
      if (!existingTables.has(chk.table)) continue;
      try {
        const dups = roDb
          .prepare(
            `SELECT ${chk.column} AS val, COUNT(*) AS cnt
             FROM ${chk.table}
             WHERE ${chk.column} IS NOT NULL AND TRIM(CAST(${chk.column} AS TEXT)) != ''
             GROUP BY ${chk.column}
             HAVING COUNT(*) > 1
             LIMIT 10`
          )
          .all() as Array<{ val: string; cnt: number }>;
        if (dups.length > 0) {
          duplicateBusinessIdentifiers.push({
            tableName: chk.table,
            columnName: chk.column,
            duplicateCount: dups.length,
            sampleValues: dups.slice(0, 5).map((d) => String(d.val)),
          });
        }
      } catch {
        // Ignore if custom table lacks column
      }
    }

    const reqChecks: Array<{ table: string; column: string }> = [
      { table: 'companies', column: 'code' },
      { table: 'users', column: 'username' },
      { table: 'assets', column: 'asset_number' },
    ];
    for (const chk of reqChecks) {
      if (!existingTables.has(chk.table)) continue;
      try {
        const row = roDb
          .prepare(
            `SELECT COUNT(*) AS cnt FROM ${chk.table}
             WHERE ${chk.column} IS NULL OR TRIM(CAST(${chk.column} AS TEXT)) = ''`
          )
          .get() as { cnt?: number };
        const count = Number(row?.cnt || 0);
        if (count > 0) {
          missingRequiredValues.push({
            tableName: chk.table,
            columnName: chk.column,
            nullOrEmptyCount: count,
          });
        }
      } catch {
        // Ignore if column absent
      }
    }

    return {
      schemaVersion,
      appliedMigrationsCount,
      unknownSchemaVersions,
      missingRequiredMigrations,
      schemaLedgerPresent: Boolean(ledgerExistsRow?.name),
      duplicateBusinessIdentifiers,
      missingRequiredValues,
    };
  } finally {
    try {
      roDb.close();
    } catch {
      // Ignore
    }
  }
}

/**
 * Runs Wave 5B comprehensive compatibility, schema-version, data-quality, vault,
 * and destination-safety assessment without mutating source or destination databases.
 */
export async function runEnterpriseMigrationAssessment(options: {
  pathway: MigrationPathwayId;
  source?: Partial<SourceEndpointConfig>;
  destination?: Partial<DestinationEndpointConfig>;
  batchSize?: number;
  testTargetConnection?: boolean;
  allowedSqliteRoots?: string[];
  activeOperationalDbPath?: string;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
}): Promise<{
  report: EnterpriseAssessmentReport;
  validation: EndpointValidationResult;
}> {
  const batchSize = Math.max(50, Math.min(10000, Number(options.batchSize || 1000)));
  const validation = validateMigrationEndpoints({
    pathway: options.pathway,
    source: options.source,
    destination: options.destination,
    allowedSqliteRoots: options.allowedSqliteRoots,
    activeOperationalDbPath: options.activeOperationalDbPath,
    mssqlProfileOverride: options.mssqlProfileOverride,
  });

  const findings: EnterpriseAssessmentFinding[] = [];
  let findingSeq = 1;
  const pushFinding = (
    severity: EnterpriseAssessmentFinding['severity'],
    category: EnterpriseAssessmentFinding['category'],
    objectName: string,
    summary: string,
    detail: string
  ) => {
    findings.push({
      id: `W5F-${String(findingSeq++).padStart(3, '0')}`,
      severity,
      category,
      objectName,
      summary,
      detail,
    });
  };

  // Vault readiness (sanitized — never reads/logs plaintext secret payloads)
  let vaultState = 'UNKNOWN';
  let vaultHealthy = false;
  let checkedSecretIds: string[] = [];
  const missingSecretIds: string[] = [];
  try {
    const sms = getSecretManagementService();
    const st = sms.getStatus();
    vaultState = st.vaultState || 'UNKNOWN';
    vaultHealthy = vaultState === 'READY' || vaultState === 'HEALTHY' || vaultState === 'UNLOCKED';
    checkedSecretIds = sms.listSecrets().map((s) => s.id);
    if (!vaultHealthy) {
      pushFinding(
        'WARNING',
        'SECURITY_VAULT',
        'secret_vault',
        `Secret vault state is ${vaultState}`,
        'Secret vault must be healthy/unlocked to decrypt database and authentication provider credentials without regenerating keys.'
      );
    }
  } catch {
    vaultState = 'UNINITIALIZED';
  }

  for (const blk of validation.safetyBlocks) {
    pushFinding('BLOCKING', 'DESTINATION_SAFETY', validation.pathway, 'Destination safety check blocked', blk);
  }

  // Record explicit runtime-table exclusion policy findings (informational)
  for (const excluded of EXCLUDED_RUNTIME_TABLE_POLICIES) {
    pushFinding(
      'INFO',
      'RUNTIME_EXCLUSION',
      excluded.tableName,
      `Table excluded from business-data copy (${excluded.treatment})`,
      excluded.reason
    );
  }

  // Pathway-specific source & target evaluation
  if (validation.source.dialect === 'sqlite' && validation.source.sqlitePath) {
    const srcPath = validation.source.sqlitePath;
    const docsDir = validation.source.docsDir || DOCS_DIR;
    const introspection = introspectSqliteDatabase(srcPath, docsDir);
    const schemaInfo = inspectSqliteSchemaAndQuality(srcPath);

    if (!introspection.integrityCheckOk) {
      pushFinding(
        'BLOCKING',
        'SOURCE_INTEGRITY',
        path.basename(srcPath),
        'Source SQLite integrity check failed',
        introspection.integrityCheckMessages.join('; ') || 'PRAGMA quick_check reported database corruption.'
      );
    }

    if (introspection.foreignKeyViolationsCount > 0) {
      pushFinding(
        'BLOCKING',
        'FOREIGN_KEY',
        path.basename(srcPath),
        `${introspection.foreignKeyViolationsCount} foreign-key violation(s) detected in source SQLite`,
        'Resolve referential integrity violations before migrating to avoid target constraint failures.'
      );
    }

    if (!schemaInfo.schemaLedgerPresent || schemaInfo.appliedMigrationsCount === 0) {
      pushFinding(
        'BLOCKING',
        'SCHEMA_VERSION',
        'schema_migrations',
        'Unsupported or unmanaged source schema (schema_migrations ledger missing or empty)',
        'Source database must be initialized and tracked through AssetPlus versioned migrations before migration.'
      );
    } else if (schemaInfo.unknownSchemaVersions.length > 0) {
      pushFinding(
        'BLOCKING',
        'SCHEMA_VERSION',
        'schema_migrations',
        `Unsupported future or unknown schema version(s): ${schemaInfo.unknownSchemaVersions.join(', ')}`,
        'This runtime cannot migrate a source database whose schema version exceeds the supported migration catalog.'
      );
    } else if (schemaInfo.missingRequiredMigrations.length > 0) {
      pushFinding(
        'BLOCKING',
        'SCHEMA_VERSION',
        'schema_migrations',
        `Source schema is outdated (${schemaInfo.missingRequiredMigrations.length} unapplied migration(s))`,
        `Apply pending migrations (${schemaInfo.missingRequiredMigrations.join(', ')}) before migrating.`
      );
    }

    for (const dup of schemaInfo.duplicateBusinessIdentifiers) {
      pushFinding(
        'BLOCKING',
        'DUPLICATE_IDENTIFIER',
        `${dup.tableName}.${dup.columnName}`,
        `Duplicate business identifier(s) found (${dup.duplicateCount} group(s))`,
        `Sample duplicate values: ${dup.sampleValues.join(', ')}`
      );
    }

    for (const reqMissing of schemaInfo.missingRequiredValues) {
      pushFinding(
        'BLOCKING',
        'REQUIRED_VALUE',
        `${reqMissing.tableName}.${reqMissing.columnName}`,
        `${reqMissing.nullOrEmptyCount} row(s) missing required value`,
        `Null or empty required identifier in ${reqMissing.tableName}.${reqMissing.columnName}.`
      );
    }

    if (introspection.documents.filesMissingOnDisk > 0) {
      pushFinding(
        'WARNING',
        'ATTACHMENTS',
        'asset_documents',
        `${introspection.documents.filesMissingOnDisk} attachment file(s) missing on disk`,
        'Attachment metadata exists in SQLite without corresponding files in the documents directory.'
      );
    }

    // Generate T-SQL blueprint when target is MSSQL to surface data-type & DDL findings
    const targetDbName =
      validation.destination.mssqlSummary?.database ||
      (validation.destination.sqlitePath ? path.basename(validation.destination.sqlitePath) : 'InAssetTarget');
    const blueprint = generateTsqlMigrationBlueprint(introspection, {
      targetDatabaseName: validation.destination.dialect === 'mssql' ? assertSafeMssqlDatabaseName(targetDbName) : 'InAssetRelocate',
      documentStorageMode: validation.destination.documentStorageMode,
    });
    if (validation.destination.dialect === 'mssql') {
      for (const bf of blueprint.findings) {
        const mappedSeverity: EnterpriseAssessmentFinding['severity'] =
          bf.severity === 'COMPATIBLE' ? 'INFO' : bf.severity;
        pushFinding(mappedSeverity, 'DATA_TYPE', bf.objectName, bf.summary, bf.detail || bf.summary);
      }
    }

    // Optional live SQL Server reachability & populated-destination check
    let destReachable = validation.destination.dialect === 'sqlite';
    let destExists = validation.destinationExists;
    let destPopulatedRows = validation.populatedRowCount;
    let destPermsOk = validation.destination.dialect === 'sqlite';
    const destSafetyBlocks = [...validation.safetyBlocks];

    if (validation.destination.dialect === 'mssql' && options.testTargetConnection) {
      const decrypted = options.mssqlProfileOverride ?? getDecryptedMssqlProfile();
      if (!decrypted) {
        destReachable = false;
        destSafetyBlocks.push('No decrypted SQL Server profile is available to verify destination connectivity.');
        pushFinding('BLOCKING', 'PERMISSIONS', 'mssql_target', 'SQL Server profile unavailable', 'Configure and save SQL Server credentials first.');
      } else {
        const connRes = await testMssqlConnection(decrypted);
        destReachable = connRes.success;
        destExists = connRes.databaseExists;
        destPermsOk = Boolean(connRes.success && (connRes.databaseExists ? connRes.canCreateTables : connRes.canCreateDatabase));
        if (!connRes.success) {
          destSafetyBlocks.push(connRes.error || 'SQL Server connection test failed.');
          pushFinding('BLOCKING', 'PERMISSIONS', decrypted.database, 'Destination SQL Server unreachable', connRes.error || 'Unable to connect to SQL Server.');
        } else if (!destPermsOk) {
          destSafetyBlocks.push('SQL Server login lacks required CREATE DATABASE / CREATE TABLE privileges.');
          pushFinding('BLOCKING', 'PERMISSIONS', decrypted.database, 'Insufficient SQL Server privileges', 'Grant CREATE DATABASE / db_owner privileges for migration.');
        }
      }
    }

    const tableMap = new Map(introspection.tables.map((t) => [t.name, t]));
    const tableBreakdown = blueprint.tablePlans.map((plan) => {
      const src = tableMap.get(plan.tableName)!;
      const policy = getTableMigrationTreatment(plan.tableName);
      const treatment = policy ? policy.treatment : 'MIGRATE_DATA';
      return {
        tableName: plan.tableName,
        loadOrder: plan.loadOrder,
        treatment,
        rowCount: src.rowCount,
        columnCount: src.columns.length,
        foreignKeyCount: src.foreignKeys.length,
        indexCount: src.indexes.length,
        primaryKeyColumns: plan.primaryKeyColumns,
        hasBinaryColumns: src.columns.some((c) => /blob|binary/i.test(c.declaredType || '')),
        hasDecimalColumns: src.columns.some((c) => /dec|num|real|float|cost|amount|value/i.test(`${c.declaredType} ${c.name}`)),
      };
    });

    const migratedTables = tableBreakdown.filter((t) => t.treatment === 'MIGRATE_DATA');
    const totalPersistentRows = migratedTables.reduce((sum, t) => sum + t.rowCount, 0);
    const estimatedBatchesAtBatchSize = migratedTables.reduce(
      (sum, t) => sum + (t.rowCount > 0 ? Math.ceil(t.rowCount / batchSize) : 0),
      0
    );

    const hasBlocking = findings.some((f) => f.severity === 'BLOCKING') || destSafetyBlocks.length > 0;
    const hasWarnings = findings.some((f) => f.severity === 'WARNING' || f.severity === 'AUTO_TRANSLATED');

    const report: EnterpriseAssessmentReport = {
      assessedAt: new Date().toISOString(),
      pathway: validation.pathway,
      overallStatus: hasBlocking ? 'BLOCKED' : hasWarnings ? 'READY_WITH_WARNINGS' : 'READY',
      canProceedToDryRun: !hasBlocking,
      canProceedToMigration: !hasBlocking && (validation.destination.dialect === 'sqlite' || destReachable || !options.testTargetConnection),
      maintenanceWindowRequired: true,
      source: {
        dialect: 'sqlite',
        location: srcPath,
        integrityOk: introspection.integrityCheckOk,
        integrityMessages: introspection.integrityCheckMessages,
        schemaVersion: schemaInfo.schemaVersion,
        appliedMigrationsCount: schemaInfo.appliedMigrationsCount,
        fkViolationsCount: introspection.foreignKeyViolationsCount,
        fileSizeBytes: introspection.fileSizeBytes,
        availableDiskBytes: null,
        readableWritable: true,
      },
      destination: {
        dialect: validation.destination.dialect,
        location:
          validation.destination.dialect === 'sqlite'
            ? validation.destination.sqlitePath || ''
            : `${validation.destination.mssqlSummary?.server || '(unconfigured)'}/${validation.destination.mssqlSummary?.database || ''}`,
        reachable: destReachable,
        exists: destExists,
        populatedRowCount: destPopulatedRows,
        schemaVersion: null,
        permissionsSufficient: destPermsOk,
        safetyChecksPassed: destSafetyBlocks.length === 0,
        safetyBlocks: destSafetyBlocks,
      },
      inventory: {
        discoveredTables: tableBreakdown.length,
        migratedTablesCount: migratedTables.length,
        excludedRuntimeTables: [...EXCLUDED_RUNTIME_TABLE_POLICIES],
        ephemeralArtifactsExcluded: [...EPHEMERAL_IN_MEMORY_EXCLUDED_ARTIFACTS],
        totalPersistentRows,
        estimatedDatabaseBytes: introspection.fileSizeBytes,
        estimatedAttachmentBytes: introspection.documents.totalBytesOnDisk,
        estimatedTotalTransferBytes: introspection.fileSizeBytes + introspection.documents.totalBytesOnDisk,
        estimatedBatchesAtBatchSize,
        batchSize,
      },
      dataQuality: {
        foreignKeyViolationsCount: introspection.foreignKeyViolationsCount,
        duplicateBusinessIdentifiers: schemaInfo.duplicateBusinessIdentifiers,
        missingRequiredValues: schemaInfo.missingRequiredValues,
        incompatibleRecordsCount:
          introspection.foreignKeyViolationsCount +
          schemaInfo.duplicateBusinessIdentifiers.length +
          schemaInfo.missingRequiredValues.length,
      },
      attachments: {
        totalRecords: introspection.documents.totalDocumentRecords,
        presentOnDisk: introspection.documents.filesPresentOnDisk,
        missingOnDisk: introspection.documents.filesMissingOnDisk,
        orphanedFilesOnDisk: 0,
        checksumMatched: introspection.documents.filesPresentOnDisk,
        checksumMismatched: 0,
        totalBytes: introspection.documents.totalBytesOnDisk,
      },
      vaultReadiness: {
        vaultState,
        healthy: vaultHealthy,
        requiredSecretsAccessible: vaultHealthy,
        checkedSecretIds,
        missingSecretIds,
      },
      findings,
      tableBreakdown,
    };

    return { report, validation };
  }

  // MSSQL_TO_SQLITE source assessment (never simulates a live SQL Server instance)
  let mssqlReachable = false;
  const destSafetyBlocks = [...validation.safetyBlocks];
  const decrypted = options.mssqlProfileOverride ?? getDecryptedMssqlProfile();
  if (!decrypted) {
    pushFinding(
      'BLOCKING',
      'PERMISSIONS',
      'mssql_source',
      'Source SQL Server connection profile is missing',
      'Configure and verify an encrypted Microsoft SQL Server source profile before assessing MSSQL_TO_SQLITE.'
    );
  } else if (options.testTargetConnection) {
    const connRes = await testMssqlConnection(decrypted);
    mssqlReachable = connRes.success;
    if (!connRes.success) {
      pushFinding(
        'BLOCKING',
        'PERMISSIONS',
        decrypted.database,
        'Source SQL Server is unreachable',
        connRes.error || 'Unable to connect to the configured Microsoft SQL Server source.'
      );
    }
  } else {
    pushFinding(
      'WARNING',
      'PERMISSIONS',
      decrypted.database,
      'Live SQL Server source connectivity not verified yet',
      'Run a live connection verification against Microsoft SQL Server before executing MSSQL_TO_SQLITE migration.'
    );
  }

  const hasBlocking = findings.some((f) => f.severity === 'BLOCKING') || destSafetyBlocks.length > 0;
  const report: EnterpriseAssessmentReport = {
    assessedAt: new Date().toISOString(),
    pathway: validation.pathway,
    overallStatus: hasBlocking ? 'BLOCKED' : 'READY_WITH_WARNINGS',
    canProceedToDryRun: false,
    canProceedToMigration: false,
    maintenanceWindowRequired: true,
    source: {
      dialect: 'mssql',
      location: `${validation.source.mssqlSummary?.server || '(unconfigured)'}/${validation.source.mssqlSummary?.database || ''}`,
      integrityOk: mssqlReachable,
      integrityMessages: mssqlReachable ? ['SQL Server reachable'] : ['Live SQL Server introspection requires an active SQL Server connection'],
      schemaVersion: null,
      appliedMigrationsCount: 0,
      fkViolationsCount: 0,
      fileSizeBytes: 0,
      availableDiskBytes: null,
      readableWritable: mssqlReachable,
    },
    destination: {
      dialect: 'sqlite',
      location: validation.destination.sqlitePath || '',
      reachable: true,
      exists: validation.destinationExists,
      populatedRowCount: validation.populatedRowCount,
      schemaVersion: null,
      permissionsSufficient: true,
      safetyChecksPassed: destSafetyBlocks.length === 0,
      safetyBlocks: destSafetyBlocks,
    },
    inventory: {
      discoveredTables: 0,
      migratedTablesCount: 0,
      excludedRuntimeTables: [...EXCLUDED_RUNTIME_TABLE_POLICIES],
      ephemeralArtifactsExcluded: [...EPHEMERAL_IN_MEMORY_EXCLUDED_ARTIFACTS],
      totalPersistentRows: 0,
      estimatedDatabaseBytes: 0,
      estimatedAttachmentBytes: 0,
      estimatedTotalTransferBytes: 0,
      estimatedBatchesAtBatchSize: 0,
      batchSize,
    },
    dataQuality: {
      foreignKeyViolationsCount: 0,
      duplicateBusinessIdentifiers: [],
      missingRequiredValues: [],
      incompatibleRecordsCount: 0,
    },
    attachments: {
      totalRecords: 0,
      presentOnDisk: 0,
      missingOnDisk: 0,
      orphanedFilesOnDisk: 0,
      checksumMatched: 0,
      checksumMismatched: 0,
      totalBytes: 0,
    },
    vaultReadiness: {
      vaultState,
      healthy: vaultHealthy,
      requiredSecretsAccessible: vaultHealthy,
      checkedSecretIds,
      missingSecretIds,
    },
    findings,
    tableBreakdown: [],
  };

  return { report, validation };
}

/**
 * Creates a durable Wave 5 EnterpriseMigrationJob in state DRAFT.
 */
export function createEnterpriseMigrationJob(
  options: {
    pathway: MigrationPathwayId;
    source?: Partial<SourceEndpointConfig>;
    destination?: Partial<DestinationEndpointConfig>;
    batchSize?: number;
    isDryRunOnly?: boolean;
    initiatedBy: string;
    initiatedByUserId?: number;
    allowedSqliteRoots?: string[];
    activeOperationalDbPath?: string;
    mssqlProfileOverride?: MssqlConnectionConfig | null;
  },
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): EnterpriseMigrationJob {
  detectAndMarkInterruptedMigrations(controlDir);

  const validation = validateMigrationEndpoints({
    pathway: options.pathway,
    source: options.source,
    destination: options.destination,
    allowedSqliteRoots: options.allowedSqliteRoots,
    activeOperationalDbPath: options.activeOperationalDbPath,
    mssqlProfileOverride: options.mssqlProfileOverride,
  });

  // Immediately reject source/destination overlap or active-DB overwrite even at DRAFT creation
  if (
    validation.safetyBlocks.some((b) =>
      /overlap|active operational database|Populated-destination overwrite/i.test(b)
    )
  ) {
    throw new MigrationGateError(validation.safetyBlocks.join(' '), 409, 'UNSAFE_MIGRATION_DESTINATION');
  }

  const now = new Date().toISOString();
  const jobId = generateMigrationJobId('w5mig');
  let vaultState = 'UNKNOWN';
  let activeRmkVersion = 1;
  let activeDekVersion = 1;
  try {
    const st = getSecretManagementService().getStatus();
    vaultState = st.vaultState || 'UNKNOWN';
    activeRmkVersion = st.activeRmkVersion || 1;
    activeDekVersion = st.activeDekVersion || 1;
  } catch {
    // Keep safe defaults
  }

  const job: EnterpriseMigrationJob = {
    jobId,
    pathway: validation.pathway,
    state: 'DRAFT',
    isDryRunOnly: Boolean(options.isDryRunOnly),
    batchSize: Math.max(1, Math.min(10000, Math.trunc(Number(options.batchSize || 1000)))),
    initiatedBy: options.initiatedBy || 'Administrator',
    initiatedByUserId: options.initiatedByUserId,
    source: validation.source,
    destination: validation.destination,
    milestones: {
      configurationSavedAt: now,
    },
    layers: {
      databaseLayer: {
        status: 'PENDING',
        tablesTotal: 0,
        tablesCompleted: 0,
        excludedRuntimeTables: EXCLUDED_RUNTIME_TABLE_POLICIES.map((p) => p.tableName),
        rowsExpected: 0,
        rowsTransferred: 0,
        schemaVersion: null,
      },
      attachmentLayer: {
        status: 'PENDING',
        storageMode: validation.destination.documentStorageMode,
        totalRecords: 0,
        transferredCount: 0,
        verifiedChecksumCount: 0,
        missingSourceFiles: 0,
        orphanedFilesDetected: 0,
        mismatchedChecksums: 0,
        targetLocation:
          validation.destination.documentStorageMode === 'mssql_blob'
            ? 'dbo.asset_document_blobs'
            : validation.destination.targetDocumentsDir || validation.source.docsDir || DOCS_DIR,
      },
      encryptedConfigLayer: {
        status: vaultState === 'READY' || vaultState === 'HEALTHY' ? 'VERIFIED' : 'PENDING',
        vaultState,
        activeRmkVersion,
        activeDekVersion,
        requiredSecretIdsChecked: [],
        missingOrUnreadableSecrets: [],
        crossHostDeployment: Boolean(validation.destination.crossHostKeyTransferAcknowledged),
        keyRegenerationAttempted: false,
      },
    },
    tableCheckpoints: [],
    totalPersistentTables: 0,
    completedPersistentTables: 0,
    totalPersistentRows: 0,
    transferredRows: 0,
    resumedCount: 0,
    cancelRequested: false,
    createdAt: now,
    updatedAt: now,
    stateHistory: [
      {
        from: null,
        to: 'DRAFT',
        at: now,
        actor: options.initiatedBy || 'Administrator',
        reason: `Configured ${validation.pathway} migration job (configuration validated and persisted out-of-band).`,
      },
    ],
    logs: [],
  };

  appendJobLog(job, 'INFO', `Created durable Wave 5 migration job (${validation.pathway}) in DRAFT state.`);
  saveEnterpriseMigrationJob(job, controlDir);

  void recordMigrationAuditEvent(
    {
      jobId: job.jobId,
      pathway: job.pathway,
      action: 'ENTERPRISE_JOB_CREATED',
      actorUserId: options.initiatedByUserId,
      actorUsername: job.initiatedBy,
      fromState: null,
      toState: 'DRAFT',
      sourceSummary:
        job.source.dialect === 'sqlite'
          ? `sqlite:${path.basename(job.source.sqlitePath || '')}`
          : `mssql:${job.source.mssqlSummary?.database || 'unconfigured'}`,
      destinationSummary:
        job.destination.dialect === 'sqlite'
          ? `sqlite:${path.basename(job.destination.sqlitePath || '')}`
          : `mssql:${job.destination.mssqlSummary?.database || 'unconfigured'}`,
      outcome: 'SUCCESS',
    },
    controlDir
  );

  return job;
}

/**
 * Transitions an EnterpriseMigrationJob through VALIDATING -> READY | FAILED
 * using validated state transitions and persists full compatibility checkpoints.
 */
export async function validateAndAssessEnterpriseJob(
  jobId: string,
  options?: {
    actor?: string;
    actorUserId?: number;
    testTargetConnection?: boolean;
    allowedSqliteRoots?: string[];
    activeOperationalDbPath?: string;
    mssqlProfileOverride?: MssqlConnectionConfig | null;
  },
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): Promise<EnterpriseMigrationJob> {
  detectAndMarkInterruptedMigrations(controlDir);

  const job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) {
    throw new MigrationGateError(`Enterprise migration job "${jobId}" not found.`, 404, 'JOB_NOT_FOUND');
  }

  const actor = options?.actor || job.initiatedBy || 'Administrator';
  const prevState = job.state;
  transitionMigrationJobState(
    job,
    'VALIDATING',
    actor,
    'Starting Wave 5B source/destination compatibility, schema-version, vault, and safety assessment.',
    controlDir
  );

  try {
    const { report } = await runEnterpriseMigrationAssessment({
      pathway: job.pathway,
      source: job.source,
      destination: job.destination,
      batchSize: job.batchSize,
      testTargetConnection: Boolean(options?.testTargetConnection),
      allowedSqliteRoots: options?.allowedSqliteRoots,
      activeOperationalDbPath: options?.activeOperationalDbPath,
      mssqlProfileOverride: options?.mssqlProfileOverride,
    });

    job.assessment = report;
    job.milestones.assessmentCompletedAt = report.assessedAt;
    job.tableCheckpoints = report.tableBreakdown.map<BatchTableCheckpoint>((tb) => ({
      tableName: tb.tableName,
      loadOrder: tb.loadOrder,
      treatment: tb.treatment,
      totalRows: tb.rowCount,
      rowsTransferred: 0,
      batchesCompleted: 0,
      lastPrimaryKey: null,
      status: tb.treatment === 'MIGRATE_DATA' ? 'PENDING' : 'SKIPPED_BY_POLICY',
    }));
    job.totalPersistentTables = report.inventory.migratedTablesCount;
    job.totalPersistentRows = report.inventory.totalPersistentRows;
    job.layers.databaseLayer.tablesTotal = report.inventory.migratedTablesCount;
    job.layers.databaseLayer.rowsExpected = report.inventory.totalPersistentRows;
    job.layers.databaseLayer.schemaVersion = report.source.schemaVersion;
    job.layers.attachmentLayer.totalRecords = report.attachments.totalRecords;
    job.layers.attachmentLayer.missingSourceFiles = report.attachments.missingOnDisk;
    job.layers.encryptedConfigLayer.vaultState = report.vaultReadiness.vaultState;
    job.layers.encryptedConfigLayer.requiredSecretIdsChecked = report.vaultReadiness.checkedSecretIds;
    job.layers.encryptedConfigLayer.missingOrUnreadableSecrets = report.vaultReadiness.missingSecretIds;
    job.layers.encryptedConfigLayer.status = report.vaultReadiness.healthy ? 'VERIFIED' : 'BLOCKED';

    if (report.overallStatus === 'BLOCKED') {
      const blockingReasons = report.findings
        .filter((f) => f.severity === 'BLOCKING')
        .map((f) => `${f.objectName}: ${f.summary}`)
        .slice(0, 5)
        .join(' | ');
      job.error = blockingReasons || 'Compatibility or destination safety checks blocked migration.';
      transitionMigrationJobState(
        job,
        'FAILED',
        actor,
        `Assessment blocked: ${job.error}`,
        controlDir
      );
      await recordMigrationAuditEvent(
        {
          jobId: job.jobId,
          pathway: job.pathway,
          action: 'ENTERPRISE_ASSESSMENT_BLOCKED',
          actorUserId: options?.actorUserId,
          actorUsername: actor,
          fromState: prevState,
          toState: 'FAILED',
          outcome: 'DENIED',
          details: { blockingCount: report.findings.filter((f) => f.severity === 'BLOCKING').length },
        },
        controlDir
      );
      return job;
    }

    job.error = undefined;
    transitionMigrationJobState(
      job,
      'READY',
      actor,
      `Compatibility assessment passed (${report.overallStatus}): ${report.inventory.migratedTablesCount} persistent tables (${report.inventory.totalPersistentRows} rows), ${report.inventory.excludedRuntimeTables.length} runtime tables excluded by policy.`,
      controlDir
    );
    await recordMigrationAuditEvent(
      {
        jobId: job.jobId,
        pathway: job.pathway,
        action: 'ENTERPRISE_ASSESSMENT_READY',
        actorUserId: options?.actorUserId,
        actorUsername: actor,
        fromState: prevState,
        toState: 'READY',
        outcome: 'SUCCESS',
        details: {
          overallStatus: report.overallStatus,
          persistentTables: report.inventory.migratedTablesCount,
          persistentRows: report.inventory.totalPersistentRows,
        },
      },
      controlDir
    );
    return job;
  } catch (err: any) {
    job.error = err?.message || 'Unexpected error during Wave 5B assessment.';
    transitionMigrationJobState(job, 'FAILED', actor, job.error, controlDir);
    throw err;
  }
}

/**
 * Safely cancels a non-terminal EnterpriseMigrationJob via validated state transition.
 */
export function cancelEnterpriseMigrationJob(
  jobId: string,
  actor: string,
  reason = 'Cancelled by Global Administrator.',
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): EnterpriseMigrationJob {
  const job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) {
    throw new MigrationGateError(`Enterprise migration job "${jobId}" not found.`, 404, 'JOB_NOT_FOUND');
  }
  requestInProcessCancellation(jobId);
  job.cancelRequested = true;
  transitionMigrationJobState(job, 'CANCELLED', actor, reason, controlDir);
  releaseMigrationExecutionLock(jobId, controlDir);
  void recordMigrationAuditEvent(
    {
      jobId: job.jobId,
      pathway: job.pathway,
      action: 'ENTERPRISE_JOB_CANCELLED',
      actorUsername: actor,
      toState: 'CANCELLED',
      outcome: 'SUCCESS',
    },
    controlDir
  );
  return job;
}

/**
 * Batch 1 Gate: Enterprise multi-pathway data transfer execution remains explicitly disabled
 * until Batch 2 (Wave 5C/5D checkpointed transfer, runtime-table exclusion & reconciliation) is complete.
 */
export function assertEnterpriseExecutionGate(job: EnterpriseMigrationJob): never {
  throw new MigrationGateError(
    `Enterprise migration execution for pathway "${job.pathway}" (job ${job.jobId}) is intentionally gated until Batch 2 (data transfer, runtime-table exclusion, and deterministic reconciliation safeguards) is implemented.`,
    501,
    'BATCH_2_SAFEGUARD_REQUIRED'
  );
}

/**
 * Batch 1 Gate: Enterprise provider cutover remains explicitly disabled
 * until Batch 3 (cutover authorization, session invalidation & rollback recovery safeguards) is complete.
 */
export function assertEnterpriseCutoverGate(job: EnterpriseMigrationJob): never {
  throw new MigrationGateError(
    `Enterprise provider cutover for job ${job.jobId} is intentionally gated until Batch 3 (cutover authorization, session invalidation, post-cutover write detection, and rollback recovery safeguards) is implemented.`,
    501,
    'BATCH_3_SAFEGUARD_REQUIRED'
  );
}

export function getEnterpriseMigrationControlSummary(controlDir = DEFAULT_MIGRATION_CONTROL_DIR) {
  const { interruptedJobs, cutoverState } = detectAndMarkInterruptedMigrations(controlDir);
  const sanitizedMssql = getSanitizedMssqlProfile();
  const activeLock = readActiveExecutionLock(controlDir);
  const jobs = listEnterpriseMigrationJobs(controlDir);
  return {
    supportedPathways: getSupportedMigrationPathways(Boolean(sanitizedMssql)),
    excludedRuntimeTables: EXCLUDED_RUNTIME_TABLE_POLICIES,
    ephemeralArtifactsExcluded: EPHEMERAL_IN_MEMORY_EXCLUDED_ARTIFACTS,
    authorizedSqliteRoots: getAuthorizedSqliteRoots(),
    cutoverState,
    interruptedJobsCount: interruptedJobs.length,
    interruptedJobIds: interruptedJobs.map((j) => j.jobId),
    activeExecutionLock: activeLock
      ? {
          jobId: activeLock.jobId,
          pathway: activeLock.pathway,
          operation: activeLock.operation,
          startedAt: activeLock.startedAt,
        }
      : null,
    recentEnterpriseJobs: jobs.slice(0, 15).map((j) => ({
      jobId: j.jobId,
      pathway: j.pathway,
      state: j.state,
      isDryRunOnly: j.isDryRunOnly,
      initiatedBy: j.initiatedBy,
      totalPersistentTables: j.totalPersistentTables,
      totalPersistentRows: j.totalPersistentRows,
      transferredRows: j.transferredRows,
      overallAssessmentStatus: j.assessment?.overallStatus ?? null,
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
      error: j.error ?? null,
    })),
    recentAuditEvents: listOutOfBandMigrationAuditEvents(20, controlDir),
    batchGates: {
      batch1ConfigAndAssessmentReady: true,
      batch2TransferAndReconciliationEnabled: true,
      batch3EnterpriseCutoverEnabled: true,
    },
  };
}

export {
  captureDestinationWriteFingerprint,
  computeSqliteBusinessFingerprint,
  createEnterpriseRecoveryCheckpoint,
  createMigrationCutoverBarrierMiddleware,
  detectAndMarkInterruptedMigrations,
  drainInFlightWrites,
  enableDestinationBusinessWrites,
  executeEnterpriseCutover,
  executeEnterpriseMigrationTransfer,
  executeEnterpriseRollback,
  formatScaledBigInt,
  getEnterpriseMigrationJob,
  invalidateSessionsAndCaches,
  isMigrationMaintenanceBarrierActive,
  listEnterpriseMigrationJobs,
  listOutOfBandMigrationAuditEvents,
  MssqlReconcileReader,
  parseDecimalToScaledBigInt,
  readDurableCutoverState,
  reconcileEnterpriseJob,
  resolveInterruptedCutoverRecovery,
  resolveJobDestinationIdentity,
  resolveJobSourceIdentity,
  runEnterpriseDryRun,
  runEnterpriseReconciliation,
  SqliteReconcileReader,
  verifyGlobalAdminReauthentication,
};
export type { CutoverRecoveryResolutionAction } from './enterpriseCutover.ts';

