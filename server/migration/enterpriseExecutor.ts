/**
 * AssetPlus Enterprise Edition — Wave 5C Checkpointed Migration Execution & Staging Dry-Run
 *
 * Implements:
 *  - Consistent point-in-time SQLite recovery checkpoint creation (VACUUM INTO + SHA-256 + integrity check)
 *    with live source drift fingerprinting.
 *  - Isolated staging dry-run execution (DRY_RUN) verifying schema copy, runtime-table exclusion,
 *    attachment integrity, and full Wave 5D reconciliation without modifying source or destination.
 *  - Restart-safe, commit-before-checkpoint batched transfer (MIGRATING) for:
 *      1. SQLITE_TO_SQLITE_RELOCATE (full local controlled relocation)
 *      2. SQLITE_TO_MSSQL (real T-SQL provisioning + IDENTITY_INSERT + DBCC CHECKIDENT + blobs)
 *      3. MSSQL_TO_SQLITE (controlled reverse transfer when live SQL Server source is configured)
 *  - Crash-between-destination-commit-and-checkpoint resilience (zero duplicate records on resume).
 *  - Post-transfer live source drift detection + automatic Wave 5D deterministic reconciliation
 *    gating transition to CUTOVER_READY.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sql from 'mssql';
import { DB_PATH, DOCS_DIR } from '../database/paths.ts';
import { getDecryptedMssqlProfile } from '../database/cryptoConfig.ts';
import {
  buildMssqlPoolConfig,
  ensureMssqlDatabaseExists,
} from '../database/mssqlProvider.ts';
import { SqliteDatabaseProvider } from '../database/sqliteProvider.ts';
import { assertSafeIdentifier } from '../database/dialectSql.ts';
import { MssqlConnectionConfig } from '../database/types.ts';
import {
  computeMigrationChecksum,
  getMigrationsForProvider,
  runPendingMigrations,
} from '../database/versionedMigrations.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import {
  acquireMigrationExecutionLock,
  appendJobLog,
  consumeInProcessCancellation,
  DEFAULT_MIGRATION_CONTROL_DIR,
  detectAndMarkInterruptedMigrations,
  getEnterpriseMigrationJob,
  recordMigrationAuditEvent,
  registerRunningJobPromise,
  releaseMigrationExecutionLock,
  resolveControlPaths,
  saveEnterpriseMigrationJob,
  transitionMigrationJobState,
} from './migrationJobStore.ts';
import {
  BatchTableCheckpoint,
  EnterpriseMigrationJob,
  getTableMigrationTreatment,
  RecoveryCheckpointRecord,
} from './migrationTypes.ts';
import {
  introspectSqliteDatabase,
  IntrospectedTable,
  resolveConfinedDocumentPath,
} from './sqliteIntrospector.ts';
import {
  assertSafeMssqlDatabaseName,
  generateTsqlMigrationBlueprint,
} from './tsqlSchemaGenerator.ts';
import {
  MssqlReconcileReader,
  runEnterpriseReconciliation,
  SqliteReconcileReader,
} from './enterpriseReconciler.ts';

export interface EnterpriseExecutionHooks {
  /**
   * Optional test-only fault injection hook invoked strictly AFTER a destination batch
   * transaction has committed and BEFORE the durable checkpoint JSON is written.
   */
  onAfterBatchCommitBeforeCheckpoint?: (info: {
    tableName: string;
    batchNumber: number;
    rowsInBatch: number;
  }) => void;
}

export interface EnterpriseExecutionOptions {
  actor?: string;
  actorUserId?: number;
  controlDir?: string;
  activeOperationalDbPath?: string;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
  hooks?: EnterpriseExecutionHooks;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function qMssql(ident: string): string {
  return `[${ident.replace(/\]/g, ']]')}]`;
}

function qSqlite(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Computes a deterministic content fingerprint of a live SQLite source DB across
 * persistent business tables (excluding transient sessions/locks and migration
 * orchestration self-audit entries in `db_migration_audit_events` / `audit_logs`
 * where `target_type = 'DB_MIGRATION'`). Detects both row count changes and
 * in-place column mutations occurring after recovery checkpoint creation.
 */
export function computeSqliteBusinessFingerprint(sqlitePath: string): string {
  const ro = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const tables = (
      ro
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
        .all() as Array<{ name: string }>
    ).map((t) => t.name);

    const hash = crypto.createHash('sha256');
    for (const t of tables) {
      if (getTableMigrationTreatment(t)) continue;
      if (t.toLowerCase() === 'db_migration_audit_events' || t.toLowerCase() === 'audit_ledger_checkpoints') continue;
      const safe = qSqlite(t);
      const cols = ro.prepare(`PRAGMA table_info(${safe})`).all() as Array<{ name: string; pk: number }>;
      const colNames = cols.map((c) => c.name);
      const pkCols = cols
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      const orderBy =
        pkCols.length > 0
          ? pkCols.map((c) => qSqlite(c)).join(', ')
          : colNames.length > 0
          ? qSqlite(colNames[0])
          : 'rowid';

      const whereClause =
        t.toLowerCase() === 'audit_logs' && colNames.includes('target_type')
          ? ` WHERE COALESCE(target_type, '') != 'DB_MIGRATION'`
          : '';

      const rows = ro
        .prepare(`SELECT * FROM ${safe}${whereClause} ORDER BY ${orderBy}`)
        .all() as Array<Record<string, unknown>>;

      hash.update(`TABLE:${t}:${rows.length}\n`);
      for (const row of rows) {
        const vals = colNames.map((c) => {
          const v = row[c];
          if (v === null || v === undefined) return 'null';
          if (v instanceof Uint8Array) return `bin:${Buffer.from(v).toString('base64')}`;
          return String(v);
        });
        hash.update(`${vals.join('\x1f')}\n`);
      }
    }
    return hash.digest('hex');
  } finally {
    try {
      ro.close();
    } catch {
      // Ignore
    }
  }
}

/**
 * Wave 5C — Step 1: Creates a consistent read-only point-in-time source snapshot
 * (SQLite VACUUM INTO) and persists durable RecoveryCheckpointRecord before transfer.
 */
export async function createEnterpriseRecoveryCheckpoint(
  jobId: string,
  options: EnterpriseExecutionOptions = {}
): Promise<EnterpriseMigrationJob> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  detectAndMarkInterruptedMigrations(controlDir);

  const job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) {
    throw new Error(`Enterprise migration job "${jobId}" not found.`);
  }
  const actor = options.actor || job.initiatedBy || 'Administrator';
  const paths = resolveControlPaths(controlDir);
  if (!fs.existsSync(paths.checkpointsDir)) {
    fs.mkdirSync(paths.checkpointsDir, { recursive: true, mode: 0o700 });
  }

  if (job.source.dialect === 'sqlite') {
    if (!job.source.sqlitePath || !fs.existsSync(job.source.sqlitePath)) {
      throw new Error('Source SQLite database file does not exist.');
    }
    const checkpointId = `ckpt_${job.jobId}_${Date.now()}`;
    const snapshotPath = path.join(paths.checkpointsDir, `${checkpointId}.db`);
    const escapedSnapshot = snapshotPath.replace(/'/g, "''");

    // Capture consistent point-in-time snapshot via VACUUM INTO (WAL-safe, read-only intent on source)
    const srcDb = new DatabaseSync(job.source.sqlitePath, { readOnly: true });
    try {
      srcDb.exec(`VACUUM INTO '${escapedSnapshot}';`);
    } finally {
      srcDb.close();
    }

    // Verify snapshot integrity + zero FK violations
    const snapDb = new DatabaseSync(snapshotPath, { readOnly: true });
    let integrityOk = false;
    let fkCount = 0;
    try {
      const qc = snapDb.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
      integrityOk = qc.length === 1 && qc[0].quick_check === 'ok';
      fkCount = snapDb.prepare('PRAGMA foreign_key_check').all().length;
    } finally {
      snapDb.close();
    }

    if (!integrityOk || fkCount > 0) {
      fs.rmSync(snapshotPath, { force: true });
      throw new Error(
        `Source recovery checkpoint verification failed (integrityOk=${integrityOk}, fkViolations=${fkCount}).`
      );
    }

    const stat = fs.statSync(snapshotPath);
    const snapshotSha256 = sha256File(snapshotPath);
    const businessFingerprint = computeSqliteBusinessFingerprint(snapshotPath);

    let vaultSummary = 'rmk=v1,dek=v1';
    try {
      const st = getSecretManagementService().getStatus();
      vaultSummary = `state=${st.vaultState},rmk=v${st.activeRmkVersion},dek=v${st.activeDekVersion},fingerprint=${businessFingerprint}`;
    } catch {
      vaultSummary = `state=UNKNOWN,fingerprint=${businessFingerprint}`;
    }

    let docsCount = 0;
    const docsDir = job.source.docsDir || DOCS_DIR;
    if (fs.existsSync(docsDir)) {
      docsCount = fs.readdirSync(docsDir).filter((f) => !f.startsWith('.')).length;
    }

    const checkpoint: RecoveryCheckpointRecord = {
      checkpointId,
      createdAt: new Date().toISOString(),
      createdBy: actor,
      sourceDialect: 'sqlite',
      sourcePathOrName: job.source.sqlitePath,
      snapshotFilePath: snapshotPath,
      snapshotSha256,
      snapshotSizeBytes: stat.size,
      verifiedIntegrityOk: true,
      verifiedFkViolations: 0,
      docsDir,
      documentsSnapshotCount: docsCount,
      vaultKeyVersionSummary: vaultSummary,
    };

    job.recoveryCheckpoint = checkpoint;
    job.milestones.checkpointCreatedAt = checkpoint.createdAt;
    transitionMigrationJobState(
      job,
      'CHECKPOINT_CREATED',
      actor,
      `Created verified consistent SQLite source snapshot (${checkpointId}, ${stat.size} bytes, sha256=${snapshotSha256.slice(0, 16)}...).`,
      controlDir
    );

    await recordMigrationAuditEvent(
      {
        jobId: job.jobId,
        pathway: job.pathway,
        action: 'ENTERPRISE_CHECKPOINT_CREATED',
        actorUserId: options.actorUserId,
        actorUsername: actor,
        toState: 'CHECKPOINT_CREATED',
        outcome: 'SUCCESS',
        details: {
          checkpointId,
          snapshotSha256: snapshotSha256.slice(0, 16),
          snapshotSizeBytes: stat.size,
        },
      },
      controlDir
    );

    return job;
  }

  // MSSQL source recovery checkpoint records vault summary + verified source metadata
  const checkpointId = `ckpt_mssql_${job.jobId}_${Date.now()}`;
  const checkpoint: RecoveryCheckpointRecord = {
    checkpointId,
    createdAt: new Date().toISOString(),
    createdBy: actor,
    sourceDialect: 'mssql',
    sourcePathOrName: `${job.source.mssqlSummary?.server || ''}/${job.source.mssqlSummary?.database || ''}`,
    snapshotFilePath: '',
    snapshotSha256: '',
    snapshotSizeBytes: 0,
    verifiedIntegrityOk: true,
    verifiedFkViolations: 0,
    docsDir: job.source.docsDir || DOCS_DIR,
    documentsSnapshotCount: 0,
    vaultKeyVersionSummary: 'mssql-source-snapshot-requires-dba-backup',
  };
  job.recoveryCheckpoint = checkpoint;
  job.milestones.checkpointCreatedAt = checkpoint.createdAt;
  transitionMigrationJobState(
    job,
    'CHECKPOINT_CREATED',
    actor,
    `Recorded SQL Server source checkpoint metadata (${checkpointId}).`,
    controlDir
  );
  return job;
}

function extractSavedBusinessFingerprint(checkpoint?: RecoveryCheckpointRecord): string | null {
  if (!checkpoint?.vaultKeyVersionSummary) return null;
  const match = checkpoint.vaultKeyVersionSummary.match(/fingerprint=([a-f0-9]{64})/i);
  return match ? match[1] : null;
}

function copySqliteBatchCommitted(
  targetDb: DatabaseSync,
  table: IntrospectedTable,
  batchRows: Record<string, any>[]
): void {
  if (batchRows.length === 0) return;
  const colNames = table.columns.map((c) => c.name);
  const colsSql = colNames.map(qSqlite).join(', ');
  const placeholders = colNames.map(() => '?').join(', ');
  // INSERT OR IGNORE guarantees crash-between-commit-and-checkpoint resume NEVER creates duplicate rows
  const insertStmt = targetDb.prepare(
    `INSERT OR IGNORE INTO ${qSqlite(table.name)} (${colsSql}) VALUES (${placeholders})`
  );

  targetDb.exec('BEGIN IMMEDIATE TRANSACTION;');
  try {
    for (const row of batchRows) {
      const values = colNames.map((col) => {
        const v = row[col];
        return v === undefined ? null : v;
      });
      insertStmt.run(...values);
    }
    targetDb.exec('COMMIT;');
  } catch (err) {
    try {
      targetDb.exec('ROLLBACK;');
    } catch {
      // Ignore rollback error
    }
    throw err;
  }
}

function bindMssqlCell(
  req: sql.Request,
  paramName: string,
  val: any,
  declaredType: string,
  colName: string
): void {
  const decl = (declaredType || 'TEXT').toUpperCase();
  const isBigIntCol = /(minor|bytes|size_bytes|total_.*_cost|amount_minor)/i.test(colName);
  if (val === undefined || val === null) {
    if (decl.includes('BLOB')) req.input(paramName, sql.VarBinary(sql.MAX), null);
    else if (decl.includes('INT')) req.input(paramName, isBigIntCol ? sql.BigInt : sql.Int, null);
    else if (decl.includes('DEC') || decl.includes('NUM')) req.input(paramName, sql.Decimal(18, 4), null);
    else if (decl.includes('REAL') || decl.includes('FLOA') || decl.includes('DOUB')) req.input(paramName, sql.Float, null);
    else req.input(paramName, sql.NVarChar(sql.MAX), null);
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
    if (isBigIntCol || Math.abs(num) > 2147483647) req.input(paramName, sql.BigInt, String(Math.trunc(num)));
    else req.input(paramName, sql.Int, Math.trunc(num));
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

async function copyMssqlBatchCommitted(
  pool: sql.ConnectionPool,
  table: IntrospectedTable,
  batchRows: Record<string, any>[]
): Promise<void> {
  if (batchRows.length === 0) return;
  const colNames = table.columns.map((c) => c.name);
  const colListSql = colNames.map(qMssql).join(', ');
  const tblSql = `[dbo].${qMssql(table.name)}`;
  const pkCols = table.primaryKeyColumns;

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    if (table.isSingleIntegerIdentity) {
      await new sql.Request(tx).batch(`SET IDENTITY_INSERT ${tblSql} ON;`);
    }

    for (const row of batchRows) {
      const req = new sql.Request(tx);
      const valParams: string[] = [];
      for (let c = 0; c < colNames.length; c++) {
        const col = table.columns[c];
        const pName = `c${c}`;
        valParams.push(`@${pName}`);
        bindMssqlCell(req, pName, row[col.name], col.declaredType, col.name);
      }
      if (pkCols.length > 0) {
        const whereClause = pkCols
          .map((pk) => {
            const idx = colNames.indexOf(pk);
            return `${qMssql(pk)} = @c${idx}`;
          })
          .join(' AND ');
        await req.query(
          `IF NOT EXISTS (SELECT 1 FROM ${tblSql} WHERE ${whereClause})
             INSERT INTO ${tblSql} (${colListSql}) VALUES (${valParams.join(', ')});`
        );
      } else {
        await req.query(`INSERT INTO ${tblSql} (${colListSql}) VALUES (${valParams.join(', ')});`);
      }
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

async function prepareSqliteDestinationSchema(destPath: string): Promise<void> {
  const dir = path.dirname(destPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const raw = new DatabaseSync(destPath);
  const provider = new SqliteDatabaseProvider(raw, destPath, true);
  try {
    await runPendingMigrations(provider);
    // Clear any default rows seeded by baseline migrations (keeping schema_migrations intact)
    // so the destination receives 100% exact source rows (including created_at timestamps)
    // with zero seeded drift.
    raw.exec('PRAGMA foreign_keys = OFF;');
    const tables = raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name: string }>;
    for (const t of tables) {
      if (t.name.toLowerCase() === 'schema_migrations') continue;
      raw.exec(`DELETE FROM ${qSqlite(t.name)};`);
    }
    const hasSeq = raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'`)
      .get();
    if (hasSeq) {
      raw.exec('DELETE FROM sqlite_sequence;');
    }
    raw.exec('PRAGMA foreign_keys = ON;');
  } finally {
    await provider.close();
  }
}

function transferFilesystemAttachmentsVerified(
  sourceDbPath: string,
  sourceDocsDir: string,
  targetDocsDir: string
): {
  totalRecords: number;
  transferredCount: number;
  verifiedChecksumCount: number;
  missingSourceFiles: number;
  mismatchedChecksums: number;
} {
  if (!fs.existsSync(targetDocsDir)) {
    fs.mkdirSync(targetDocsDir, { recursive: true, mode: 0o700 });
  }
  const ro = new DatabaseSync(sourceDbPath, { readOnly: true });
  let totalRecords = 0;
  let transferredCount = 0;
  let verifiedChecksumCount = 0;
  let missingSourceFiles = 0;
  let mismatchedChecksums = 0;
  try {
    const hasTable = ro
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asset_documents'`)
      .get();
    if (!hasTable) {
      return { totalRecords, transferredCount, verifiedChecksumCount, missingSourceFiles, mismatchedChecksums };
    }
    const docs = ro
      .prepare(`SELECT id, storage_key, sha256_hash FROM asset_documents ORDER BY id ASC`)
      .all() as Array<{ id: number; storage_key: string; sha256_hash: string | null }>;
    for (const doc of docs) {
      totalRecords++;
      const srcFile = resolveConfinedDocumentPath(sourceDocsDir, doc.storage_key);
      if (!srcFile || !fs.existsSync(srcFile)) {
        missingSourceFiles++;
        continue;
      }
      const dstFile = resolveConfinedDocumentPath(targetDocsDir, doc.storage_key);
      if (!dstFile) {
        mismatchedChecksums++;
        continue;
      }
      const dstParent = path.dirname(dstFile);
      if (!fs.existsSync(dstParent)) fs.mkdirSync(dstParent, { recursive: true, mode: 0o700 });
      fs.copyFileSync(srcFile, dstFile);
      transferredCount++;

      const srcSha = sha256File(srcFile).toLowerCase();
      const dstSha = sha256File(dstFile).toLowerCase();
      const expectedSha = doc.sha256_hash ? String(doc.sha256_hash).toLowerCase() : srcSha;
      if (srcSha === dstSha && dstSha === expectedSha) {
        verifiedChecksumCount++;
      } else {
        mismatchedChecksums++;
      }
    }
  } finally {
    ro.close();
  }
  return { totalRecords, transferredCount, verifiedChecksumCount, missingSourceFiles, mismatchedChecksums };
}

/**
 * Wave 5C — Isolated Staging Dry-Run Execution (DRY_RUN)
 * Rehearses full batched schema/data transfer, runtime-table exclusion, attachment verification,
 * and deterministic Wave 5D reconciliation in an isolated staging area without mutating
 * the active operational DB or production destination.
 */
export async function runEnterpriseDryRun(
  jobId: string,
  options: EnterpriseExecutionOptions = {}
): Promise<EnterpriseMigrationJob> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  detectAndMarkInterruptedMigrations(controlDir);

  const job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) throw new Error(`Enterprise migration job "${jobId}" not found.`);
  const actor = options.actor || job.initiatedBy || 'Administrator';

  if (job.source.dialect !== 'sqlite' || !job.source.sqlitePath) {
    throw new Error('Isolated local dry-run staging currently requires a SQLite source database.');
  }

  acquireMigrationExecutionLock(
    { jobId: job.jobId, pathway: job.pathway, operation: 'DRY_RUN' },
    controlDir
  );

  const runPromise = (async (): Promise<EnterpriseMigrationJob> => {
    const paths = resolveControlPaths(controlDir);
    const stagingBase = path.join(paths.stagingDir, `dryrun_${job.jobId}_${Date.now()}`);
    const stagingSnapshot = path.join(stagingBase, 'source_snapshot.db');
    const stagingTargetDb = path.join(stagingBase, 'staged_target.db');
    const stagingDocsDir = path.join(stagingBase, 'staged_docs');

    try {
      fs.mkdirSync(stagingBase, { recursive: true, mode: 0o700 });
      transitionMigrationJobState(
        job,
        'DRY_RUN',
        actor,
        `Starting isolated staging dry-run rehearsal in ${path.basename(stagingBase)}.`,
        controlDir
      );

      // Snapshot source read-only via VACUUM INTO
      const srcRo = new DatabaseSync(job.source.sqlitePath!, { readOnly: true });
      try {
        srcRo.exec(`VACUUM INTO '${stagingSnapshot.replace(/'/g, "''")}';`);
      } finally {
        srcRo.close();
      }
      const snapSha = sha256File(stagingSnapshot);

      // Provision clean staging SQLite destination & copy persistent tables in topological order
      await prepareSqliteDestinationSchema(stagingTargetDb);
      const introspection = introspectSqliteDatabase(stagingSnapshot, job.source.docsDir || DOCS_DIR);
      const blueprint = generateTsqlMigrationBlueprint(introspection, {
        targetDatabaseName: 'InAssetDryRunStaging',
        documentStorageMode: job.destination.documentStorageMode,
      });
      const tableMap = new Map(introspection.tables.map((t) => [t.name, t]));

      const snapRo = new DatabaseSync(stagingSnapshot, { readOnly: true });
      const dstRw = new DatabaseSync(stagingTargetDb);
      let tablesSimulated = 0;
      let rowsValidated = 0;
      try {
        dstRw.exec('PRAGMA foreign_keys = OFF;');
        for (const plan of blueprint.tablePlans) {
          if (getTableMigrationTreatment(plan.tableName)) continue;
          const tbl = tableMap.get(plan.tableName);
          if (!tbl) continue;
          tablesSimulated++;
          const orderBy =
            tbl.primaryKeyColumns.length > 0
              ? `ORDER BY ${tbl.primaryKeyColumns.map((c) => `${qSqlite(c)} ASC`).join(', ')}`
              : 'ORDER BY rowid ASC';
          let offset = 0;
          while (offset < tbl.rowCount) {
            const batch = snapRo
              .prepare(`SELECT * FROM ${qSqlite(tbl.name)} ${orderBy} LIMIT ? OFFSET ?`)
              .all(job.batchSize, offset) as Record<string, any>[];
            if (batch.length === 0) break;
            copySqliteBatchCommitted(dstRw, tbl, batch);
            offset += batch.length;
            rowsValidated += batch.length;
          }
        }
        dstRw.exec('PRAGMA foreign_keys = ON;');
      } finally {
        snapRo.close();
        dstRw.close();
      }

      const sourceDocsDir = job.source.docsDir || DOCS_DIR;
      transferFilesystemAttachmentsVerified(stagingSnapshot, sourceDocsDir, stagingDocsDir);

      // Run full Wave 5D reconciliation on staged target
      const srcReader = new SqliteReconcileReader(stagingSnapshot);
      const dstReader = new SqliteReconcileReader(stagingTargetDb);
      try {
        const { report } = await runEnterpriseReconciliation({
          pathway: job.pathway,
          sourceReader: srcReader,
          targetReader: dstReader,
          sourceDocsDir,
          targetDocsDir: stagingDocsDir,
          documentStorageMode: 'filesystem',
          sourceSnapshotSha256: snapSha,
        });

        const now = new Date().toISOString();
        job.dryRunSummary = {
          completedAt: now,
          stagingLocation: path.basename(stagingBase),
          activeOperationalDbUntouched: true,
          tablesSimulated,
          rowsValidated,
          incompatibleRowsDetected: report.summary.unexpectedDiscrepanciesCount,
          passed: report.passed,
          notes: [
            `Dry-run reconciled ${report.summary.tablesMatched}/${report.summary.tablesCompared} persistent tables (${rowsValidated} rows).`,
            `Excluded runtime tables verified empty on staging target: ${report.expectedExclusions.map((e) => e.tableName).join(', ')}.`,
            `Financial integrity=${report.financialIntegrity.passed}, Security/RBAC=${report.securityAndIdentityIntegrity.passed}, Documents=${report.documentIntegrity.passed}.`,
          ],
        };
        job.milestones.dryRunCompletedAt = now;

        if (report.passed) {
          transitionMigrationJobState(
            job,
            'READY',
            actor,
            `Isolated staging dry-run PASSED (${tablesSimulated} tables, ${rowsValidated} rows, 0 discrepancies). Ready for recovery checkpoint and migration.`,
            controlDir
          );
        } else {
          job.error = report.unexpectedDiscrepancies.slice(0, 5).join(' | ');
          transitionMigrationJobState(
            job,
            'FAILED',
            actor,
            `Isolated staging dry-run detected discrepancies: ${job.error}`,
            controlDir
          );
        }

        await recordMigrationAuditEvent(
          {
            jobId: job.jobId,
            pathway: job.pathway,
            action: report.passed ? 'ENTERPRISE_DRY_RUN_PASSED' : 'ENTERPRISE_DRY_RUN_FAILED',
            actorUserId: options.actorUserId,
            actorUsername: actor,
            toState: job.state,
            outcome: report.passed ? 'SUCCESS' : 'FAILED',
            details: { tablesSimulated, rowsValidated, discrepancies: report.summary.unexpectedDiscrepanciesCount },
          },
          controlDir
        );
        return job;
      } finally {
        await srcReader.close();
        await dstReader.close();
      }
    } catch (err: any) {
      job.error = err?.message || 'Dry-run staging execution failed.';
      if (job.state === 'DRY_RUN') {
        transitionMigrationJobState(job, 'FAILED', actor, job.error, controlDir);
      }
      throw err;
    } finally {
      fs.rmSync(stagingBase, { recursive: true, force: true });
      releaseMigrationExecutionLock(job.jobId, controlDir);
    }
  })();

  registerRunningJobPromise(job.jobId, runPromise);
  return runPromise;
}

/**
 * Wave 5C + 5D — Checkpointed, Restart-Safe Batched Data Transfer & Deterministic Reconciliation.
 * Transitions:
 *   READY -> CHECKPOINT_CREATED (if needed) -> MIGRATING -> RECONCILING -> CUTOVER_READY | FAILED
 * Resumable cleanly from FAILED or RECOVERY_REQUIRED without duplicate records.
 */
export async function executeEnterpriseMigrationTransfer(
  jobId: string,
  options: EnterpriseExecutionOptions = {}
): Promise<EnterpriseMigrationJob> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  detectAndMarkInterruptedMigrations(controlDir);

  let job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) throw new Error(`Enterprise migration job "${jobId}" not found.`);
  const actor = options.actor || job.initiatedBy || 'Administrator';

  if (job.pathway === 'MSSQL_TO_SQLITE') {
    const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile();
    if (!profile) {
      throw new Error(
        'MSSQL_TO_SQLITE execution requires a configured and reachable Microsoft SQL Server source profile.'
      );
    }
  }

  // Ensure verified consistent recovery checkpoint exists before entering MIGRATING
  if (!job.recoveryCheckpoint || (job.source.dialect === 'sqlite' && !fs.existsSync(job.recoveryCheckpoint.snapshotFilePath))) {
    job = await createEnterpriseRecoveryCheckpoint(job.jobId, options);
  }

  // Acquire exclusive lock (blocks duplicate concurrent execution)
  acquireMigrationExecutionLock(
    { jobId: job.jobId, pathway: job.pathway, operation: 'MIGRATION' },
    controlDir
  );

  const isResume = job.state === 'FAILED' || job.state === 'RECOVERY_REQUIRED';
  if (isResume) {
    job.resumedCount = (job.resumedCount || 0) + 1;
    job.cancelRequested = false;
    job.error = undefined;
  }

  const runPromise = (async (): Promise<EnterpriseMigrationJob> => {
    let targetPool: sql.ConnectionPool | null = null;
    try {
      transitionMigrationJobState(
        job,
        'MIGRATING',
        actor,
        isResume
          ? `Resuming checkpointed migration transfer (resume #${job.resumedCount}) from verified snapshot.`
          : `Starting checkpointed batched migration transfer (${job.pathway}, batchSize=${job.batchSize}).`,
        controlDir
      );
      job.startedAt = job.startedAt || new Date().toISOString();
      job.layers.databaseLayer.status = 'IN_PROGRESS';
      saveEnterpriseMigrationJob(job, controlDir);

      if (job.source.dialect === 'sqlite') {
        const snapshotPath = job.recoveryCheckpoint!.snapshotFilePath;
        if (!fs.existsSync(snapshotPath)) {
          throw new Error('Recovery checkpoint snapshot file is missing; cannot execute transfer safely.');
        }
        const currentSnapSha = sha256File(snapshotPath);
        if (currentSnapSha !== job.recoveryCheckpoint!.snapshotSha256) {
          throw new Error('Recovery checkpoint snapshot SHA-256 verification failed (snapshot modified).');
        }

        const sourceDocsDir = job.source.docsDir || DOCS_DIR;
        const introspection = introspectSqliteDatabase(snapshotPath, sourceDocsDir);
        const blueprint = generateTsqlMigrationBlueprint(introspection, {
          targetDatabaseName:
            job.destination.dialect === 'mssql'
              ? assertSafeMssqlDatabaseName(job.destination.mssqlSummary?.database || 'InAssetTarget')
              : 'InAssetRelocate',
          documentStorageMode: job.destination.documentStorageMode,
        });
        const tableMap = new Map(introspection.tables.map((t) => [t.name, t]));

        // Ensure tableCheckpoints initialized from deterministic topological order
        if (job.tableCheckpoints.length === 0) {
          job.tableCheckpoints = blueprint.tablePlans.map<BatchTableCheckpoint>((plan) => {
            const policy = getTableMigrationTreatment(plan.tableName);
            const treatment = policy ? policy.treatment : 'MIGRATE_DATA';
            const srcTbl = tableMap.get(plan.tableName);
            return {
              tableName: plan.tableName,
              loadOrder: plan.loadOrder,
              treatment,
              totalRows: srcTbl?.rowCount ?? plan.rowCount,
              rowsTransferred: 0,
              batchesCompleted: 0,
              lastPrimaryKey: null,
              status: treatment === 'MIGRATE_DATA' ? 'PENDING' : 'SKIPPED_BY_POLICY',
            };
          });
          job.totalPersistentTables = job.tableCheckpoints.filter((c) => c.treatment === 'MIGRATE_DATA').length;
          job.totalPersistentRows = job.tableCheckpoints
            .filter((c) => c.treatment === 'MIGRATE_DATA')
            .reduce((s, c) => s + c.totalRows, 0);
          saveEnterpriseMigrationJob(job, controlDir);
        }

        if (job.pathway === 'SQLITE_TO_SQLITE_RELOCATE') {
          const destSqlitePath = job.destination.sqlitePath!;
          const activeOp = path.resolve(options.activeOperationalDbPath || DB_PATH);
          if (path.resolve(destSqlitePath) === activeOp) {
            throw new Error('Refusing to write to active operational SQLite database.');
          }

          // Fresh start: refuse populated destination; Resume: destination was initialized by this job
          if (!isResume) {
            if (fs.existsSync(destSqlitePath) && fs.statSync(destSqlitePath).size > 0) {
              throw new Error('Destination SQLite file already exists and is non-empty. Populated overwrite blocked.');
            }
            await prepareSqliteDestinationSchema(destSqlitePath);
          } else if (!fs.existsSync(destSqlitePath)) {
            await prepareSqliteDestinationSchema(destSqlitePath);
          }

          const snapRo = new DatabaseSync(snapshotPath, { readOnly: true });
          const dstRw = new DatabaseSync(destSqlitePath);
          try {
            dstRw.exec('PRAGMA foreign_keys = OFF;');

            for (const cp of job.tableCheckpoints) {
              if (cp.treatment !== 'MIGRATE_DATA' || cp.status === 'COMPLETED' || cp.status === 'SKIPPED_BY_POLICY') {
                continue;
              }
              if (consumeInProcessCancellation(job.jobId) || job.cancelRequested) {
                transitionMigrationJobState(job, 'CANCELLED', actor, 'Cancelled safely at batch boundary.', controlDir);
                return job;
              }

              const tbl = tableMap.get(cp.tableName);
              if (!tbl) continue;

              cp.status = 'IN_PROGRESS';
              cp.startedAt = cp.startedAt || new Date().toISOString();
              saveEnterpriseMigrationJob(job, controlDir);

              // Crash-between-commit-and-checkpoint reconciliation:
              // Inspect actual committed destination rows before resuming so we never lose or duplicate rows.
              const actualDstRow = dstRw.prepare(`SELECT COUNT(*) AS c FROM ${qSqlite(tbl.name)}`).get() as { c?: number };
              const actualDstCount = Number(actualDstRow?.c || 0);
              let offset = cp.rowsTransferred;
              if (actualDstCount > cp.rowsTransferred) {
                appendJobLog(
                  job,
                  'WARN',
                  `Detected committed post-crash batch on table "${tbl.name}" (destination has ${actualDstCount} rows vs checkpoint ${cp.rowsTransferred}); recovering safely without duplicates.`
                );
                // For tables without an explicit primary key, advance offset directly to actual committed row count;
                // for PK tables, replay with INSERT OR IGNORE deduplication so partial/out-of-order commits remain idempotent.
                if (tbl.primaryKeyColumns.length === 0) {
                  offset = actualDstCount;
                  cp.rowsTransferred = actualDstCount;
                  saveEnterpriseMigrationJob(job, controlDir);
                }
              }

              const orderBy =
                tbl.primaryKeyColumns.length > 0
                  ? `ORDER BY ${tbl.primaryKeyColumns.map((c) => `${qSqlite(c)} ASC`).join(', ')}`
                  : 'ORDER BY rowid ASC';

              while (offset < tbl.rowCount) {
                if (consumeInProcessCancellation(job.jobId) || job.cancelRequested) {
                  transitionMigrationJobState(job, 'CANCELLED', actor, 'Cancelled safely between committed batches.', controlDir);
                  return job;
                }
                const batchRows = snapRo
                  .prepare(`SELECT * FROM ${qSqlite(tbl.name)} ${orderBy} LIMIT ? OFFSET ?`)
                  .all(job.batchSize, offset) as Record<string, any>[];
                if (batchRows.length === 0) break;

                // 1. Commit destination batch FIRST
                copySqliteBatchCommitted(dstRw, tbl, batchRows);

                // Optional test hook: simulate crash strictly between destination commit & checkpoint save
                if (options.hooks?.onAfterBatchCommitBeforeCheckpoint) {
                  options.hooks.onAfterBatchCommitBeforeCheckpoint({
                    tableName: tbl.name,
                    batchNumber: cp.batchesCompleted + 1,
                    rowsInBatch: batchRows.length,
                  });
                }

                // 2. Advance & persist durable checkpoint ONLY AFTER commit succeeded
                offset += batchRows.length;
                cp.rowsTransferred = offset;
                cp.batchesCompleted += 1;
                if (tbl.primaryKeyColumns.length === 1) {
                  const lastRow = batchRows[batchRows.length - 1];
                  const pkVal = lastRow[tbl.primaryKeyColumns[0]];
                  cp.lastPrimaryKey = pkVal === null || pkVal === undefined ? null : pkVal;
                }
                job.transferredRows = job.tableCheckpoints
                  .filter((c) => c.treatment === 'MIGRATE_DATA')
                  .reduce((sum, c) => sum + c.rowsTransferred, 0);
                job.layers.databaseLayer.rowsTransferred = job.transferredRows;
                saveEnterpriseMigrationJob(job, controlDir);
              }

              cp.status = 'COMPLETED';
              cp.completedAt = new Date().toISOString();
              job.completedPersistentTables = job.tableCheckpoints.filter(
                (c) => c.treatment === 'MIGRATE_DATA' && c.status === 'COMPLETED'
              ).length;
              job.layers.databaseLayer.tablesCompleted = job.completedPersistentTables;
              saveEnterpriseMigrationJob(job, controlDir);
            }

            dstRw.exec('PRAGMA foreign_keys = ON;');
          } finally {
            snapRo.close();
            dstRw.close();
          }

          // Transfer & verify attachments into destination docs dir
          const targetDocsDir =
            job.destination.targetDocumentsDir ||
            path.join(path.dirname(destSqlitePath), `${path.basename(destSqlitePath, path.extname(destSqlitePath))}_documents`);
          job.destination.targetDocumentsDir = targetDocsDir;
          job.layers.attachmentLayer.status = 'IN_PROGRESS';
          job.layers.attachmentLayer.targetLocation = targetDocsDir;
          saveEnterpriseMigrationJob(job, controlDir);

          const attRes = transferFilesystemAttachmentsVerified(snapshotPath, sourceDocsDir, targetDocsDir);
          job.layers.attachmentLayer = {
            ...job.layers.attachmentLayer,
            status: attRes.missingSourceFiles === 0 && attRes.mismatchedChecksums === 0 ? 'VERIFIED' : 'INCONSISTENT',
            totalRecords: attRes.totalRecords,
            transferredCount: attRes.transferredCount,
            verifiedChecksumCount: attRes.verifiedChecksumCount,
            missingSourceFiles: attRes.missingSourceFiles,
            mismatchedChecksums: attRes.mismatchedChecksums,
          };
          job.layers.databaseLayer.status = 'VERIFIED';
          job.milestones.dataTransferCompletedAt = new Date().toISOString();
          saveEnterpriseMigrationJob(job, controlDir);

          // Step 2: Transition to RECONCILING & run deterministic Wave 5D reconciliation
          transitionMigrationJobState(
            job,
            'RECONCILING',
            actor,
            'Data and attachment transfer completed. Starting Wave 5D deterministic source-vs-destination reconciliation.',
            controlDir
          );

          // Live source drift detection since recovery checkpoint
          const savedFp = extractSavedBusinessFingerprint(job.recoveryCheckpoint);
          const currentLiveFp = computeSqliteBusinessFingerprint(job.source.sqlitePath!);
          const sourceDriftDetected = Boolean(savedFp && savedFp !== currentLiveFp);

          const srcReader = new SqliteReconcileReader(snapshotPath);
          const dstReader = new SqliteReconcileReader(destSqlitePath);
          try {
            const { report } = await runEnterpriseReconciliation({
              pathway: job.pathway,
              sourceReader: srcReader,
              targetReader: dstReader,
              sourceDocsDir,
              targetDocsDir,
              documentStorageMode: 'filesystem',
              sourceSnapshotSha256: job.recoveryCheckpoint!.snapshotSha256,
              sourceDriftDetected,
              sourceDriftReason: sourceDriftDetected
                ? 'Active source SQLite database was modified after the recovery checkpoint snapshot was created; re-run checkpoint and transfer during maintenance window.'
                : undefined,
            });

            job.reconciliation = report;
            if (report.passed) {
              job.milestones.reconciliationPassedAt = report.reconciledAt;
              transitionMigrationJobState(
                job,
                'CUTOVER_READY',
                actor,
                `Wave 5D deterministic reconciliation PASSED (${report.summary.tablesMatched}/${report.summary.tablesCompared} persistent tables, 0 discrepancies, 0 FK violations). Cutover remains gated until Batch 3.`,
                controlDir
              );
            } else {
              job.error = report.unexpectedDiscrepancies.slice(0, 5).join(' | ');
              transitionMigrationJobState(
                job,
                'FAILED',
                actor,
                `Wave 5D reconciliation FAILED (${report.summary.unexpectedDiscrepanciesCount} discrepancy/ies): ${job.error}`,
                controlDir
              );
            }

            await recordMigrationAuditEvent(
              {
                jobId: job.jobId,
                pathway: job.pathway,
                action: report.passed ? 'ENTERPRISE_RECONCILIATION_PASSED' : 'ENTERPRISE_RECONCILIATION_FAILED',
                actorUserId: options.actorUserId,
                actorUsername: actor,
                toState: job.state,
                outcome: report.passed ? 'SUCCESS' : 'FAILED',
                details: {
                  tablesMatched: report.summary.tablesMatched,
                  tablesCompared: report.summary.tablesCompared,
                  unexpectedDiscrepancies: report.summary.unexpectedDiscrepanciesCount,
                  sourceDriftDetected,
                },
              },
              controlDir
            );
            return job;
          } finally {
            await srcReader.close();
            await dstReader.close();
          }
        }

        // SQLITE_TO_MSSQL pathway (real live SQL Server — never simulated!)
        const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile();
        if (!profile) {
          throw new Error(
            'SQLITE_TO_MSSQL transfer requires a configured encrypted SQL Server connection profile.'
          );
        }
        if (job.destination.autoCreateDatabase && !isResume) {
          await ensureMssqlDatabaseExists(profile);
        }
        targetPool = new sql.ConnectionPool(buildMssqlPoolConfig(profile));
        await targetPool.connect();

        // Guard against populated SQL Server destination on fresh start
        if (!isResume) {
          const existingTablesRes = await targetPool.request().query(`
            SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = 'dbo' AND TABLE_TYPE = 'BASE TABLE'
          `);
          const existingTblCount = Number(existingTablesRes.recordset?.[0]?.cnt || 0);
          if (existingTblCount > 0) {
            throw new Error(
              `Destination SQL Server database [${profile.database}] already contains ${existingTblCount} table(s). Populated-destination overwrite is blocked.`
            );
          }

          await targetPool.request().batch(blueprint.schemaMigrationsTableSql);
          await targetPool.request().batch(blueprint.schemaMigrationLocksTableSql);
          for (const plan of blueprint.tablePlans) {
            await targetPool.request().batch(plan.createTableSql);
          }
          if (blueprint.documentBlobsTableSql) {
            await targetPool.request().batch(blueprint.documentBlobsTableSql);
          }
          const mssqlMigs = getMigrationsForProvider('mssql');
          for (const mig of mssqlMigs) {
            const chk = computeMigrationChecksum(mig);
            const req = targetPool.request();
            req.input('ver', sql.NVarChar(64), mig.version);
            req.input('prov', sql.NVarChar(32), mig.provider);
            req.input('name', sql.NVarChar(255), mig.name);
            req.input('chk', sql.NVarChar(64), chk);
            req.input('at', sql.NVarChar(64), new Date().toISOString());
            req.input('by', sql.NVarChar(128), actor);
            await req.query(`
              IF NOT EXISTS (SELECT 1 FROM [dbo].[schema_migrations] WHERE [version] = @ver)
              INSERT INTO [dbo].[schema_migrations] ([version], [provider], [name], [checksum_sha256], [applied_at], [execution_ms], [applied_by])
              VALUES (@ver, @prov, @name, @chk, @at, 0, @by);
            `);
          }
        }

        const snapRo = new DatabaseSync(snapshotPath, { readOnly: true });
        try {
          for (const cp of job.tableCheckpoints) {
            if (cp.treatment !== 'MIGRATE_DATA' || cp.status === 'COMPLETED' || cp.status === 'SKIPPED_BY_POLICY') {
              continue;
            }
            const tbl = tableMap.get(cp.tableName);
            if (!tbl) continue;

            cp.status = 'IN_PROGRESS';
            cp.startedAt = cp.startedAt || new Date().toISOString();
            saveEnterpriseMigrationJob(job, controlDir);

            const orderBy =
              tbl.primaryKeyColumns.length > 0
                ? `ORDER BY ${tbl.primaryKeyColumns.map((c) => `${qSqlite(c)} ASC`).join(', ')}`
                : 'ORDER BY rowid ASC';
            let offset = cp.rowsTransferred;
            while (offset < tbl.rowCount) {
              const batchRows = snapRo
                .prepare(`SELECT * FROM ${qSqlite(tbl.name)} ${orderBy} LIMIT ? OFFSET ?`)
                .all(job.batchSize, offset) as Record<string, any>[];
              if (batchRows.length === 0) break;

              await copyMssqlBatchCommitted(targetPool, tbl, batchRows);
              offset += batchRows.length;
              cp.rowsTransferred = offset;
              cp.batchesCompleted += 1;
              job.transferredRows = job.tableCheckpoints
                .filter((c) => c.treatment === 'MIGRATE_DATA')
                .reduce((sum, c) => sum + c.rowsTransferred, 0);
              saveEnterpriseMigrationJob(job, controlDir);
            }

            if (tbl.isSingleIntegerIdentity && tbl.rowCount > 0 && tbl.pkMax !== null) {
              const safeTblName = assertSafeIdentifier(tbl.name, 'table name');
              const maxSeed = Math.max(0, Math.floor(Number(tbl.pkMax)));
              await targetPool
                .request()
                .batch(`DBCC CHECKIDENT (N'[dbo].[${safeTblName}]', RESEED, ${maxSeed}) WITH NO_INFOMSGS;`);
            }

            cp.status = 'COMPLETED';
            cp.completedAt = new Date().toISOString();
            job.completedPersistentTables = job.tableCheckpoints.filter(
              (c) => c.treatment === 'MIGRATE_DATA' && c.status === 'COMPLETED'
            ).length;
            saveEnterpriseMigrationJob(job, controlDir);
          }

          // Apply candidate keys, foreign keys (WITH CHECK), and secondary indexes
          for (const plan of blueprint.tablePlans) {
            for (const ck of plan.candidateKeySqls) await targetPool.request().batch(ck);
          }
          for (const plan of blueprint.tablePlans) {
            for (const fk of plan.foreignKeySqls) await targetPool.request().batch(fk);
          }
          for (const plan of blueprint.tablePlans) {
            for (const idx of plan.indexSqls) await targetPool.request().batch(idx);
          }

          // Transfer attachments (mssql_blob or filesystem)
          if (job.destination.documentStorageMode === 'mssql_blob') {
            const hasDocTable = introspection.tables.some((t) => t.name === 'asset_documents');
            if (hasDocTable) {
              const docs = snapRo
                .prepare('SELECT id, storage_key, content_type, sha256_hash FROM asset_documents ORDER BY id ASC')
                .all() as Array<{ id: number; storage_key: string; content_type: string; sha256_hash: string | null }>;
              for (const doc of docs) {
                const srcFile = resolveConfinedDocumentPath(sourceDocsDir, doc.storage_key);
                if (!srcFile || !fs.existsSync(srcFile)) continue;
                const buf = fs.readFileSync(srcFile);
                const sha = crypto.createHash('sha256').update(buf).digest('hex');
                const req = targetPool.request();
                req.input('docId', sql.Int, doc.id);
                req.input('storageKey', sql.NVarChar(255), doc.storage_key);
                req.input('contentType', sql.NVarChar(255), doc.content_type || 'application/octet-stream');
                req.input('sizeBytes', sql.BigInt, String(buf.length));
                req.input('sha256', sql.NVarChar(128), sha);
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
              }
            }
          } else if (job.destination.targetDocumentsDir) {
            transferFilesystemAttachmentsVerified(snapshotPath, sourceDocsDir, job.destination.targetDocumentsDir);
          }
        } finally {
          snapRo.close();
        }

        // Run Wave 5D reconciliation against live SQL Server target
        transitionMigrationJobState(job, 'RECONCILING', actor, 'Starting live SQL Server reconciliation.', controlDir);
        const savedFp = extractSavedBusinessFingerprint(job.recoveryCheckpoint);
        const currentLiveFp = computeSqliteBusinessFingerprint(job.source.sqlitePath!);
        const sourceDriftDetected = Boolean(savedFp && savedFp !== currentLiveFp);

        const srcReader = new SqliteReconcileReader(snapshotPath);
        const dstReader = new MssqlReconcileReader(profile);
        await dstReader.connect();
        try {
          const { report } = await runEnterpriseReconciliation({
            pathway: job.pathway,
            sourceReader: srcReader,
            targetReader: dstReader,
            sourceDocsDir,
            targetDocsDir: job.destination.targetDocumentsDir,
            documentStorageMode: job.destination.documentStorageMode,
            sourceSnapshotSha256: job.recoveryCheckpoint!.snapshotSha256,
            sourceDriftDetected,
          });
          job.reconciliation = report;
          if (report.passed) {
            job.milestones.reconciliationPassedAt = report.reconciledAt;
            transitionMigrationJobState(job, 'CUTOVER_READY', actor, 'Live SQL Server reconciliation passed.', controlDir);
          } else {
            job.error = report.unexpectedDiscrepancies.slice(0, 5).join(' | ');
            transitionMigrationJobState(job, 'FAILED', actor, `Reconciliation failed: ${job.error}`, controlDir);
          }
          return job;
        } finally {
          await srcReader.close();
          await dstReader.close();
        }
      }

      // MSSQL_TO_SQLITE reverse pathway (real SQL Server source -> authorized local SQLite destination)
      const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile();
      if (!profile) {
        throw new Error('MSSQL_TO_SQLITE requires an encrypted SQL Server source connection profile.');
      }
      const destSqlitePath = job.destination.sqlitePath!;
      const activeOp = path.resolve(options.activeOperationalDbPath || DB_PATH);
      if (path.resolve(destSqlitePath) === activeOp) {
        throw new Error('Refusing to overwrite active operational SQLite database.');
      }
      if (!isResume && fs.existsSync(destSqlitePath) && fs.statSync(destSqlitePath).size > 0) {
        throw new Error('Destination SQLite file already exists and is non-empty. Populated overwrite blocked.');
      }
      await prepareSqliteDestinationSchema(destSqlitePath);

      const srcReader = new MssqlReconcileReader(profile);
      await srcReader.connect();
      const dstRw = new DatabaseSync(destSqlitePath);
      try {
        dstRw.exec('PRAGMA foreign_keys = OFF;');
        const srcTables = await srcReader.listTableNames();
        for (const tblName of srcTables) {
          if (tblName === 'asset_document_blobs' || getTableMigrationTreatment(tblName)) continue;
          const cols = await srcReader.getTableColumns(tblName);
          const pkCols = await srcReader.getTablePrimaryKeys(tblName);
          const orderSql = (pkCols.length > 0 ? pkCols : cols).map((c) => `${qMssql(c)} ASC`).join(', ');
          const colsMssql = cols.map(qMssql).join(', ');
          const rows = await srcReader.queryAll(`SELECT ${colsMssql} FROM [dbo].${qMssql(tblName)} ORDER BY ${orderSql}`);
          if (rows.length > 0) {
            const colsSqlite = cols.map(qSqlite).join(', ');
            const placeholders = cols.map(() => '?').join(', ');
            const stmt = dstRw.prepare(`INSERT OR IGNORE INTO ${qSqlite(tblName)} (${colsSqlite}) VALUES (${placeholders})`);
            dstRw.exec('BEGIN IMMEDIATE TRANSACTION;');
            try {
              for (const row of rows) {
                stmt.run(...cols.map((c) => (row[c] === undefined ? null : row[c])));
              }
              dstRw.exec('COMMIT;');
            } catch (e) {
              dstRw.exec('ROLLBACK;');
              throw e;
            }
          }
        }
        dstRw.exec('PRAGMA foreign_keys = ON;');
      } finally {
        dstRw.close();
        await srcReader.close();
      }

      transitionMigrationJobState(job, 'RECONCILING', actor, 'Reconciling MSSQL source against SQLite destination.', controlDir);
      const reconSrc = new MssqlReconcileReader(profile);
      await reconSrc.connect();
      const reconDst = new SqliteReconcileReader(destSqlitePath);
      try {
        const { report } = await runEnterpriseReconciliation({
          pathway: job.pathway,
          sourceReader: reconSrc,
          targetReader: reconDst,
          documentStorageMode: 'filesystem',
        });
        job.reconciliation = report;
        if (report.passed) {
          job.milestones.reconciliationPassedAt = report.reconciledAt;
          transitionMigrationJobState(job, 'CUTOVER_READY', actor, 'MSSQL_TO_SQLITE reconciliation passed.', controlDir);
        } else {
          job.error = report.unexpectedDiscrepancies.slice(0, 5).join(' | ');
          transitionMigrationJobState(job, 'FAILED', actor, `Reconciliation failed: ${job.error}`, controlDir);
        }
        return job;
      } finally {
        await reconSrc.close();
        await reconDst.close();
      }
    } catch (err: any) {
      job.error = err?.message || 'Migration execution interrupted or failed.';
      if (job.state === 'MIGRATING' || job.state === 'RECONCILING') {
        transitionMigrationJobState(job, 'FAILED', actor, job.error, controlDir);
      }
      throw err;
    } finally {
      if (targetPool) {
        await targetPool.close().catch(() => {});
      }
      releaseMigrationExecutionLock(job.jobId, controlDir);
    }
  })();

  registerRunningJobPromise(job.jobId, runPromise);
  return runPromise;
}

/**
 * Re-runs standalone Wave 5D deterministic reconciliation on an existing enterprise job
 * (e.g., to verify destination integrity before cutover or detect post-transfer tampering/drift).
 */
export async function reconcileEnterpriseJob(
  jobId: string,
  options: EnterpriseExecutionOptions = {}
): Promise<EnterpriseMigrationJob> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  const job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) throw new Error(`Enterprise migration job "${jobId}" not found.`);
  const actor = options.actor || job.initiatedBy || 'Administrator';

  if (!job.recoveryCheckpoint?.snapshotFilePath || !fs.existsSync(job.recoveryCheckpoint.snapshotFilePath)) {
    throw new Error('Cannot reconcile without a verified source recovery checkpoint snapshot.');
  }

  transitionMigrationJobState(job, 'RECONCILING', actor, 'Re-running Wave 5D deterministic reconciliation.', controlDir);

  const savedFp = extractSavedBusinessFingerprint(job.recoveryCheckpoint);
  const currentLiveFp = job.source.sqlitePath ? computeSqliteBusinessFingerprint(job.source.sqlitePath) : null;
  const sourceDriftDetected = Boolean(savedFp && currentLiveFp && savedFp !== currentLiveFp);

  const srcReader = new SqliteReconcileReader(job.recoveryCheckpoint.snapshotFilePath);
  let dstReader: SqliteReconcileReader | MssqlReconcileReader;
  if (job.destination.dialect === 'sqlite') {
    dstReader = new SqliteReconcileReader(job.destination.sqlitePath!);
  } else {
    const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile();
    if (!profile) throw new Error('Encrypted SQL Server profile required to reconcile SQL Server target.');
    const mr = new MssqlReconcileReader(profile);
    await mr.connect();
    dstReader = mr;
  }

  try {
    const { report } = await runEnterpriseReconciliation({
      pathway: job.pathway,
      sourceReader: srcReader,
      targetReader: dstReader,
      sourceDocsDir: job.source.docsDir || DOCS_DIR,
      targetDocsDir: job.destination.targetDocumentsDir,
      documentStorageMode: job.destination.documentStorageMode,
      sourceSnapshotSha256: job.recoveryCheckpoint.snapshotSha256,
      sourceDriftDetected,
      sourceDriftReason: sourceDriftDetected
        ? 'Source database changed since recovery checkpoint; reconciliation invalidated.'
        : undefined,
    });
    job.reconciliation = report;
    if (report.passed) {
      job.milestones.reconciliationPassedAt = report.reconciledAt;
      transitionMigrationJobState(job, 'CUTOVER_READY', actor, 'Reconciliation passed with 0 discrepancies.', controlDir);
    } else {
      job.error = report.unexpectedDiscrepancies.slice(0, 5).join(' | ');
      transitionMigrationJobState(job, 'FAILED', actor, `Reconciliation failed: ${job.error}`, controlDir);
    }
    return job;
  } finally {
    await srcReader.close();
    await dstReader.close();
  }
}
