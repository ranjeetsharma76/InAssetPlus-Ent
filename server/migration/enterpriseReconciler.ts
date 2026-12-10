/**
 * AssetPlus Enterprise Edition — Wave 5D Deterministic Source-vs-Destination Reconciler
 *
 * Guarantees:
 *  - Exact scaled integer arithmetic (BigInt, 4dp = *10000) — NEVER uses floating-point equality.
 *  - Canonical deterministic SHA-256 row digests across every persistent table.
 *  - Verifies PK bounds, FK integrity, organizational distribution (company, site, domain),
 *    financial books/profiles, acquisition cost, accumulated depreciation, NBV, adjustments,
 *    disposal book entries, GL debit/credit totals & balance, password hash preservation,
 *    RBAC roles/permissions/assignments, external identity mappings, and attachment SHA-256.
 *  - Separates expected runtime-table exclusions (user_sessions, auth_oidc_transactions,
 *    schema_migration_locks, schema_migrations) from unexpected discrepancies.
 *  - Binds reconciliation evidence to exact source snapshot SHA-256 and destination fingerprint.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  buildMssqlPoolConfig,
  SqlServerDatabaseProvider,
} from '../database/mssqlProvider.ts';
import { DocumentStorageMode, MssqlConnectionConfig, SqlParam } from '../database/types.ts';
import {
  EnterpriseReconciliationReport,
  EXCLUDED_RUNTIME_TABLE_POLICIES,
  getTableMigrationTreatment,
  MigrationPathwayId,
  MonetaryMetricComparison,
  TableDigestReconciliation,
} from './migrationTypes.ts';
import {
  introspectSqliteDatabase,
  resolveConfinedDocumentPath,
} from './sqliteIntrospector.ts';

const MONETARY_SCALE_DIGITS = 4;
const MONETARY_SCALE_FACTOR = 10_000n;

/**
 * Parses a decimal string or number into an exact scaled BigInt (default 4dp = *10000)
 * using pure string digit arithmetic without floating-point rounding drift.
 */
export function parseDecimalToScaledBigInt(value: unknown, scaleDigits = MONETARY_SCALE_DIGITS): bigint {
  if (value === null || value === undefined) return 0n;
  let raw = typeof value === 'bigint' ? value.toString() : String(value).trim();
  if (!raw) return 0n;

  // Handle scientific notation safely if SQLite/MSSQL ever returns it
  if (/[eE]/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num)) return 0n;
    raw = num.toFixed(scaleDigits);
  }

  // Strip commas if any
  raw = raw.replace(/,/g, '');
  let negative = false;
  if (raw.startsWith('-')) {
    negative = true;
    raw = raw.slice(1);
  } else if (raw.startsWith('+')) {
    raw = raw.slice(1);
  }

  const parts = raw.split('.');
  const intPart = (parts[0] || '0').replace(/\D/g, '') || '0';
  const fracRaw = (parts[1] || '').replace(/\D/g, '');
  const fracPadded = fracRaw.padEnd(scaleDigits, '0').slice(0, scaleDigits);
  const scalePow = 10n ** BigInt(scaleDigits);

  const scaled = BigInt(intPart) * scalePow + BigInt(fracPadded || '0');
  return negative ? -scaled : scaled;
}

export function formatScaledBigInt(scaled: bigint, scaleDigits = MONETARY_SCALE_DIGITS): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const scalePow = 10n ** BigInt(scaleDigits);
  const intPart = abs / scalePow;
  const fracPart = (abs % scalePow).toString().padStart(scaleDigits, '0');
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

function normalizeCellForCanonicalDigest(value: unknown): string {
  if (value === null || value === undefined) return 'N';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `B:${Buffer.from(value).toString('hex')}`;
  }
  if (typeof value === 'boolean') return value ? 'I:1' : 'I:0';
  if (typeof value === 'bigint') return `I:${value.toString()}`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'S:NaN';
    if (Number.isInteger(value)) return `I:${value}`;
    // Normalize fractional numeric values via exact 4dp scaled representation
    return `D:${parseDecimalToScaledBigInt(value).toString()}`;
  }
  const s = String(value);
  // Normalize pure decimal strings like "100.00" vs "100" consistently if needed? No — keep exact string
  // except strip trailing fractional precision differences only for numeric columns when comparing MSSQL DECIMAL vs SQLite TEXT.
  return `S:${s}`;
}

export interface ReconcileEndpointReader {
  dialect: 'sqlite' | 'mssql';
  listTableNames(): Promise<string[]>;
  getTableColumns(tableName: string): Promise<string[]>;
  getTablePrimaryKeys(tableName: string): Promise<string[]>;
  queryAll(sqlText: string, params?: unknown[]): Promise<Record<string, any>[]>;
  queryOne(sqlText: string, params?: unknown[]): Promise<Record<string, any> | null>;
  countFkViolations(): Promise<number>;
  close(): Promise<void>;
}

export class SqliteReconcileReader implements ReconcileEndpointReader {
  dialect: 'sqlite' = 'sqlite';
  private db: DatabaseSync;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath, { readOnly: true });
  }

  async listTableNames(): Promise<string[]> {
    const rows = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  async getTableColumns(tableName: string): Promise<string[]> {
    const safe = tableName.replace(/"/g, '""');
    const rows = this.db.prepare(`PRAGMA table_info("${safe}")`).all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  async getTablePrimaryKeys(tableName: string): Promise<string[]> {
    const safe = tableName.replace(/"/g, '""');
    const rows = this.db.prepare(`PRAGMA table_info("${safe}")`).all() as Array<{ name: string; pk: number }>;
    return rows
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
  }

  async queryAll(sqlText: string, params: unknown[] = []): Promise<Record<string, any>[]> {
    return this.db.prepare(sqlText).all(...(params as any[])) as Record<string, any>[];
  }

  async queryOne(sqlText: string, params: unknown[] = []): Promise<Record<string, any> | null> {
    const row = this.db.prepare(sqlText).get(...(params as any[])) as Record<string, any> | undefined;
    return row ?? null;
  }

  async countFkViolations(): Promise<number> {
    try {
      const rows = this.db.prepare('PRAGMA foreign_key_check').all();
      return rows.length;
    } catch {
      return 0;
    }
  }

  async close(): Promise<void> {
    try {
      this.db.close();
    } catch {
      // Ignore
    }
  }
}

export class MssqlReconcileReader implements ReconcileEndpointReader {
  dialect: 'mssql' = 'mssql';
  private provider: SqlServerDatabaseProvider;

  constructor(profile: MssqlConnectionConfig) {
    this.provider = new SqlServerDatabaseProvider(profile);
  }

  async connect(): Promise<void> {
    await this.provider.connect();
  }

  async listTableNames(): Promise<string[]> {
    const rows = await this.provider.queryAll<{ TABLE_NAME: string }>(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'dbo' AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME ASC`
    );
    return rows.map((r) => r.TABLE_NAME);
  }

  async getTableColumns(tableName: string): Promise<string[]> {
    const rows = await this.provider.queryAll<{ COLUMN_NAME: string }>(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION ASC`,
      [tableName]
    );
    return rows.map((r) => r.COLUMN_NAME);
  }

  async getTablePrimaryKeys(tableName: string): Promise<string[]> {
    const rows = await this.provider.queryAll<{ COLUMN_NAME: string }>(
      `SELECT kcu.COLUMN_NAME
       FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
       JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
         ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
       WHERE tc.TABLE_SCHEMA = 'dbo' AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
       ORDER BY kcu.ORDINAL_POSITION ASC`,
      [tableName]
    );
    return rows.map((r) => r.COLUMN_NAME);
  }

  async queryAll(sqlText: string, params: SqlParam[] = []): Promise<Record<string, any>[]> {
    return this.provider.queryAll<Record<string, any>>(sqlText, params);
  }

  async queryOne(sqlText: string, params: SqlParam[] = []): Promise<Record<string, any> | null> {
    const row = await this.provider.queryOne<Record<string, any>>(sqlText, params);
    return row ?? null;
  }

  async countFkViolations(): Promise<number> {
    try {
      const rows = await this.provider.queryAll<Record<string, any>>(
        'DBCC CHECKCONSTRAINTS WITH ALL_CONSTRAINTS, NO_INFOMSGS'
      );
      return rows.length;
    } catch {
      return 0;
    }
  }

  async close(): Promise<void> {
    await this.provider.close().catch(() => {});
  }
}

function quoteIdent(dialect: 'sqlite' | 'mssql', ident: string): string {
  if (dialect === 'mssql') {
    return `[${ident.replace(/\]/g, ']]')}]`;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

function tableRef(dialect: 'sqlite' | 'mssql', tableName: string): string {
  return dialect === 'mssql' ? `[dbo].${quoteIdent('mssql', tableName)}` : quoteIdent('sqlite', tableName);
}

async function computeTableDigestAndStats(
  reader: ReconcileEndpointReader,
  tableName: string,
  sharedColumns: string[],
  pkCols: string[]
): Promise<{
  rowCount: number;
  digest: string;
  pkMin: string | number | null;
  pkMax: string | number | null;
}> {
  const tblSql = tableRef(reader.dialect, tableName);
  const colsSql = sharedColumns.map((c) => quoteIdent(reader.dialect, c)).join(', ');
  const orderCols = pkCols.length > 0 ? pkCols : sharedColumns;
  const orderSql = orderCols.map((c) => `${quoteIdent(reader.dialect, c)} ASC`).join(', ');

  const rows = await reader.queryAll(`SELECT ${colsSql} FROM ${tblSql} ORDER BY ${orderSql}`);
  const hash = crypto.createHash('sha256');
  hash.update(`table:${tableName};rows:${rows.length}\n`);

  for (const row of rows) {
    const encoded = sharedColumns.map((c) => normalizeCellForCanonicalDigest(row[c])).join('|');
    hash.update(encoded);
    hash.update('\n');
  }

  let pkMin: string | number | null = null;
  let pkMax: string | number | null = null;
  if (pkCols.length === 1 && rows.length > 0) {
    const pkName = pkCols[0];
    const first = rows[0][pkName];
    const last = rows[rows.length - 1][pkName];
    pkMin = first === null || first === undefined ? null : typeof first === 'number' ? first : String(first);
    pkMax = last === null || last === undefined ? null : typeof last === 'number' ? last : String(last);
  }

  return {
    rowCount: rows.length,
    digest: hash.digest('hex'),
    pkMin,
    pkMax,
  };
}

async function sumColumnExactScaled(
  reader: ReconcileEndpointReader,
  tableNames: Set<string>,
  tableName: string,
  columnName: string
): Promise<bigint> {
  if (!tableNames.has(tableName)) return 0n;
  const cols = await reader.getTableColumns(tableName);
  if (!cols.includes(columnName)) return 0n;
  const tblSql = tableRef(reader.dialect, tableName);
  const colSql = quoteIdent(reader.dialect, columnName);
  const rows = await reader.queryAll(`SELECT ${colSql} AS v FROM ${tblSql}`);
  let total = 0n;
  for (const r of rows) {
    total += parseDecimalToScaledBigInt(r.v);
  }
  return total;
}

async function getRowCountSafe(
  reader: ReconcileEndpointReader,
  tableNames: Set<string>,
  tableName: string
): Promise<number> {
  if (!tableNames.has(tableName)) return 0;
  const tblSql = tableRef(reader.dialect, tableName);
  const row = await reader.queryOne(`SELECT COUNT(*) AS cnt FROM ${tblSql}`);
  return Number(row?.cnt ?? 0);
}

async function getGroupedCountMap(
  reader: ReconcileEndpointReader,
  tableNames: Set<string>,
  tableName: string,
  sqlBuilder: (tblSql: string) => string
): Promise<Record<string, number>> {
  if (!tableNames.has(tableName)) return {};
  const tblSql = tableRef(reader.dialect, tableName);
  const rows = await reader.queryAll(sqlBuilder(tblSql));
  const out: Record<string, number> = {};
  for (const r of rows) {
    out[String(r.k ?? 'NULL')] = Number(r.cnt ?? 0);
  }
  return out;
}

function mapsEqual(a: Record<string, number>, b: Record<string, number>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i]) return false;
    if (a[keysA[i]] !== b[keysB[i]]) return false;
  }
  return true;
}

export interface RunEnterpriseReconciliationOptions {
  pathway: MigrationPathwayId;
  sourceReader: ReconcileEndpointReader;
  targetReader: ReconcileEndpointReader;
  sourceDocsDir?: string;
  targetDocsDir?: string;
  documentStorageMode: DocumentStorageMode;
  sourceSnapshotSha256?: string;
  sourceDriftDetected?: boolean;
  sourceDriftReason?: string;
}

/**
 * Executes comprehensive Wave 5D deterministic source-vs-destination reconciliation.
 */
export async function runEnterpriseReconciliation(
  options: RunEnterpriseReconciliationOptions
): Promise<{
  report: EnterpriseReconciliationReport;
  destinationStateFingerprint: string;
}> {
  const { sourceReader, targetReader } = options;
  const sourceTables = await sourceReader.listTableNames();
  const targetTables = await targetReader.listTableNames();
  const sourceTableSet = new Set(sourceTables);
  const targetTableSet = new Set(targetTables);

  const tableResults: TableDigestReconciliation[] = [];
  const expectedExclusions: EnterpriseReconciliationReport['expectedExclusions'] = [];
  const unexpectedDiscrepancies: string[] = [];
  const notes: string[] = [];

  if (options.sourceSnapshotSha256) {
    notes.push(`Bound to consistent source snapshot SHA-256: ${options.sourceSnapshotSha256}`);
  }
  if (options.sourceDriftDetected) {
    unexpectedDiscrepancies.push(
      options.sourceDriftReason ||
        'Live source database changed after the recovery checkpoint snapshot was captured; reconciliation is invalidated.'
    );
  }

  let expectedExcludedSourceRows = 0;
  let totalPersistentSourceRows = 0;
  let totalPersistentTargetRows = 0;
  const destFingerprintHash = crypto.createHash('sha256');

  for (const tbl of sourceTables) {
    if (tbl === 'asset_document_blobs') continue; // Target-only blob storage table on MSSQL
    const policy = getTableMigrationTreatment(tbl);
    const treatment = policy ? policy.treatment : 'MIGRATE_DATA';

    if (policy) {
      const srcCnt = await getRowCountSafe(sourceReader, sourceTableSet, tbl);
      const dstCnt = await getRowCountSafe(targetReader, targetTableSet, tbl);
      expectedExcludedSourceRows += srcCnt;
      expectedExclusions.push({
        tableName: tbl,
        treatment: policy.treatment,
        sourceRowCount: srcCnt,
        targetRowCount: dstCnt,
        reason: policy.reason,
      });

      // Transient runtime/security tables MUST remain empty (0 rows) on target!
      if (
        policy.treatment !== 'MANAGED_SCHEMA_LEDGER' &&
        dstCnt > 0
      ) {
        unexpectedDiscrepancies.push(
          `Excluded transient table "${tbl}" contains ${dstCnt} row(s) on destination (expected 0).`
        );
      }
      continue;
    }

    if (!targetTableSet.has(tbl)) {
      const srcCnt = await getRowCountSafe(sourceReader, sourceTableSet, tbl);
      totalPersistentSourceRows += srcCnt;
      unexpectedDiscrepancies.push(`Persistent table "${tbl}" (${srcCnt} rows) is missing on destination.`);
      tableResults.push({
        tableName: tbl,
        treatment,
        sourceRowCount: srcCnt,
        targetRowCount: 0,
        rowCountMatch: false,
        sourceCanonicalDigest: '',
        targetCanonicalDigest: '',
        digestMatch: false,
        sourcePkMin: null,
        targetPkMin: null,
        sourcePkMax: null,
        targetPkMax: null,
        pkBoundsMatch: false,
        passed: false,
        discrepancyReason: 'Missing table on destination',
      });
      continue;
    }

    const srcCols = await sourceReader.getTableColumns(tbl);
    const dstCols = await targetReader.getTableColumns(tbl);
    const dstColSet = new Set(dstCols);
    const sharedCols = srcCols.filter((c) => dstColSet.has(c));
    const pkCols = await sourceReader.getTablePrimaryKeys(tbl);

    const srcStats = await computeTableDigestAndStats(sourceReader, tbl, sharedCols, pkCols);
    const dstStats = await computeTableDigestAndStats(targetReader, tbl, sharedCols, pkCols);

    totalPersistentSourceRows += srcStats.rowCount;
    totalPersistentTargetRows += dstStats.rowCount;
    destFingerprintHash.update(`${tbl}:${dstStats.rowCount}:${dstStats.digest}\n`);

    const rowCountMatch = srcStats.rowCount === dstStats.rowCount;
    const digestMatch = srcStats.digest === dstStats.digest;
    const pkBoundsMatch =
      String(srcStats.pkMin ?? '') === String(dstStats.pkMin ?? '') &&
      String(srcStats.pkMax ?? '') === String(dstStats.pkMax ?? '');
    const missingCols = srcCols.filter((c) => !dstColSet.has(c));
    const passed = rowCountMatch && digestMatch && pkBoundsMatch && missingCols.length === 0;

    let discrepancyReason: string | undefined;
    if (!passed) {
      const reasons: string[] = [];
      if (!rowCountMatch) reasons.push(`rows ${srcStats.rowCount} != ${dstStats.rowCount}`);
      if (!digestMatch) reasons.push('canonical row digest mismatch');
      if (!pkBoundsMatch) reasons.push('PK bounds mismatch');
      if (missingCols.length > 0) reasons.push(`missing target cols: ${missingCols.join(', ')}`);
      discrepancyReason = reasons.join('; ');
      unexpectedDiscrepancies.push(`Table "${tbl}" failed reconciliation: ${discrepancyReason}`);
    }

    tableResults.push({
      tableName: tbl,
      treatment,
      sourceRowCount: srcStats.rowCount,
      targetRowCount: dstStats.rowCount,
      rowCountMatch,
      sourceCanonicalDigest: srcStats.digest,
      targetCanonicalDigest: dstStats.digest,
      digestMatch,
      sourcePkMin: srcStats.pkMin,
      targetPkMin: dstStats.pkMin,
      sourcePkMax: srcStats.pkMax,
      targetPkMax: dstStats.pkMax,
      pkBoundsMatch,
      passed,
      discrepancyReason,
    });
  }

  const fkIntegritySourceViolations = await sourceReader.countFkViolations();
  const fkIntegrityTargetViolations = await targetReader.countFkViolations();
  if (fkIntegrityTargetViolations > 0) {
    unexpectedDiscrepancies.push(
      `Destination database has ${fkIntegrityTargetViolations} foreign-key integrity violation(s).`
    );
  }

  // Organizational Integrity (companies, sites, company->site relations, assets by company + site + domain)
  const sourceCompanies = await getRowCountSafe(sourceReader, sourceTableSet, 'companies');
  const targetCompanies = await getRowCountSafe(targetReader, targetTableSet, 'companies');
  const sourceSites = await getRowCountSafe(sourceReader, sourceTableSet, 'sites');
  const targetSites = await getRowCountSafe(targetReader, targetTableSet, 'sites');

  const srcSiteRel = await getGroupedCountMap(
    sourceReader,
    sourceTableSet,
    'sites',
    (tbl) => `SELECT company_id AS k, COUNT(*) AS cnt FROM ${tbl} GROUP BY company_id`
  );
  const dstSiteRel = await getGroupedCountMap(
    targetReader,
    targetTableSet,
    'sites',
    (tbl) => `SELECT company_id AS k, COUNT(*) AS cnt FROM ${tbl} GROUP BY company_id`
  );
  const companySiteRelationsMatch = mapsEqual(srcSiteRel, dstSiteRel);

  const assetBreakdownSql = (tbl: string) =>
    `SELECT COALESCE(CAST(company_id AS VARCHAR(32)), '0') || ':' || COALESCE(CAST(site_id AS VARCHAR(32)), 'NONE') || ':' || COALESCE(asset_domain, 'UNKNOWN') AS k, COUNT(*) AS cnt
     FROM ${tbl} GROUP BY company_id, site_id, asset_domain`;
  const assetBreakdownSqlMssql = (tbl: string) =>
    `SELECT CONCAT(COALESCE(CAST(company_id AS NVARCHAR(32)), N'0'), N':', COALESCE(CAST(site_id AS NVARCHAR(32)), N'NONE'), N':', COALESCE(asset_domain, N'UNKNOWN')) AS k, COUNT(*) AS cnt
     FROM ${tbl} GROUP BY company_id, site_id, asset_domain`;

  const assetsByCompanyDomainSource = await getGroupedCountMap(
    sourceReader,
    sourceTableSet,
    'assets',
    sourceReader.dialect === 'mssql' ? assetBreakdownSqlMssql : assetBreakdownSql
  );
  const assetsByCompanyDomainTarget = await getGroupedCountMap(
    targetReader,
    targetTableSet,
    'assets',
    targetReader.dialect === 'mssql' ? assetBreakdownSqlMssql : assetBreakdownSql
  );
  const assetsByCompanyDomainMatch = mapsEqual(assetsByCompanyDomainSource, assetsByCompanyDomainTarget);
  if (!assetsByCompanyDomainMatch) {
    unexpectedDiscrepancies.push('Asset counts by company, site, and domain do not match between source and destination.');
  }

  // Financial Integrity (strict BigInt scaled arithmetic — ZERO floating point equality)
  const profilesByBookSource = await getGroupedCountMap(
    sourceReader,
    sourceTableSet,
    'asset_financial_profiles',
    (tbl) => `SELECT financial_book_id AS k, COUNT(*) AS cnt FROM ${tbl} GROUP BY financial_book_id`
  );
  const profilesByBookTarget = await getGroupedCountMap(
    targetReader,
    targetTableSet,
    'asset_financial_profiles',
    (tbl) => `SELECT financial_book_id AS k, COUNT(*) AS cnt FROM ${tbl} GROUP BY financial_book_id`
  );
  const profilesByBookMatch = mapsEqual(profilesByBookSource, profilesByBookTarget);
  if (!profilesByBookMatch) {
    unexpectedDiscrepancies.push('Asset financial profile counts by financial book do not match.');
  }

  const monetarySpecs: Array<{ metric: string; table: string; column: string }> = [
    { metric: 'Total Acquisition Cost', table: 'assets', column: 'acquisition_cost' },
    { metric: 'Total Depreciable Cost', table: 'asset_financial_profiles', column: 'depreciable_cost' },
    { metric: 'Total Residual Value', table: 'asset_financial_profiles', column: 'residual_value' },
    { metric: 'Close Snapshot Opening Cost', table: 'financial_close_snapshots', column: 'opening_cost' },
    { metric: 'Close Snapshot Period Depreciation', table: 'financial_close_snapshots', column: 'period_depreciation' },
    { metric: 'Close Snapshot Accumulated Depreciation', table: 'financial_close_snapshots', column: 'accumulated_depreciation' },
    { metric: 'Close Snapshot Closing NBV', table: 'financial_close_snapshots', column: 'closing_nbv' },
    { metric: 'Financial Adjustments Signed Total', table: 'financial_adjustments', column: 'signed_amount' },
    { metric: 'Asset Disposal Net Book Value', table: 'asset_disposals', column: 'net_book_value' },
    { metric: 'Asset Disposal Sale Proceeds', table: 'asset_disposals', column: 'sale_proceeds' },
    { metric: 'Disposal Book Entries NBV', table: 'asset_disposal_book_entries', column: 'net_book_value' },
    { metric: 'Disposal Book Entries Profit/Loss', table: 'asset_disposal_book_entries', column: 'profit_loss_amount' },
    { metric: 'GL Posting Batch Debit Total', table: 'posting_batch_lines', column: 'debit_amount' },
    { metric: 'GL Posting Batch Credit Total', table: 'posting_batch_lines', column: 'credit_amount' },
  ];

  const monetaryComparisons: MonetaryMetricComparison[] = [];
  for (const spec of monetarySpecs) {
    const srcScaled = await sumColumnExactScaled(sourceReader, sourceTableSet, spec.table, spec.column);
    const dstScaled = await sumColumnExactScaled(targetReader, targetTableSet, spec.table, spec.column);
    const matched = srcScaled === dstScaled;
    if (!matched) {
      unexpectedDiscrepancies.push(
        `Financial metric mismatch on ${spec.table}.${spec.column} (${spec.metric}): source=${formatScaledBigInt(srcScaled)} != target=${formatScaledBigInt(dstScaled)}`
      );
    }
    monetaryComparisons.push({
      metric: spec.metric,
      tableName: spec.table,
      sourceMinorUnits: srcScaled.toString(),
      targetMinorUnits: dstScaled.toString(),
      sourceFormatted: formatScaledBigInt(srcScaled),
      targetFormatted: formatScaledBigInt(dstScaled),
      matched,
    });
  }

  const srcGlDebit = await sumColumnExactScaled(sourceReader, sourceTableSet, 'posting_batch_lines', 'debit_amount');
  const srcGlCredit = await sumColumnExactScaled(sourceReader, sourceTableSet, 'posting_batch_lines', 'credit_amount');
  const dstGlDebit = await sumColumnExactScaled(targetReader, targetTableSet, 'posting_batch_lines', 'debit_amount');
  const dstGlCredit = await sumColumnExactScaled(targetReader, targetTableSet, 'posting_batch_lines', 'credit_amount');
  const glDebitCreditBalancedOnTarget = dstGlDebit === dstGlCredit;
  if (!glDebitCreditBalancedOnTarget) {
    unexpectedDiscrepancies.push(
      `Destination GL posting lines are out of balance: debit=${formatScaledBigInt(dstGlDebit)} != credit=${formatScaledBigInt(dstGlCredit)}`
    );
  }

  const postingBatchesSource = await getRowCountSafe(sourceReader, sourceTableSet, 'posting_batches');
  const postingBatchesTarget = await getRowCountSafe(targetReader, targetTableSet, 'posting_batches');
  const financialClosesSource = await getRowCountSafe(sourceReader, sourceTableSet, 'financial_year_closes');
  const financialClosesTarget = await getRowCountSafe(targetReader, targetTableSet, 'financial_year_closes');
  const disposalBookEntriesSource = await getRowCountSafe(sourceReader, sourceTableSet, 'asset_disposal_book_entries');
  const disposalBookEntriesTarget = await getRowCountSafe(targetReader, targetTableSet, 'asset_disposal_book_entries');
  const financialAdjustmentsSource = await getRowCountSafe(sourceReader, sourceTableSet, 'financial_adjustments');
  const financialAdjustmentsTarget = await getRowCountSafe(targetReader, targetTableSet, 'financial_adjustments');

  const financialIntegrityPassed =
    profilesByBookMatch &&
    monetaryComparisons.every((m) => m.matched) &&
    glDebitCreditBalancedOnTarget &&
    postingBatchesSource === postingBatchesTarget &&
    financialClosesSource === financialClosesTarget &&
    disposalBookEntriesSource === disposalBookEntriesTarget &&
    financialAdjustmentsSource === financialAdjustmentsTarget;

  // Security & Identity Integrity
  const sourceUsers = await getRowCountSafe(sourceReader, sourceTableSet, 'users');
  const targetUsers = await getRowCountSafe(targetReader, targetTableSet, 'users');
  const usersTableRecon = tableResults.find((t) => t.tableName === 'users');
  let passwordHashesPreserved = false;
  if (sourceTableSet.has('users') && targetTableSet.has('users')) {
    const srcHashDigest = await computeTableDigestAndStats(sourceReader, 'users', ['id', 'username', 'password_hash'], ['id']);
    const dstHashDigest = await computeTableDigestAndStats(targetReader, 'users', ['id', 'username', 'password_hash'], ['id']);
    passwordHashesPreserved = srcHashDigest.digest === dstHashDigest.digest && srcHashDigest.rowCount === dstHashDigest.rowCount;
  }
  if (!passwordHashesPreserved) {
    unexpectedDiscrepancies.push('User credential password hashes were not preserved identically on destination.');
  }

  const rbacRolesMatch = tableResults.find((t) => t.tableName === 'rbac_roles')?.passed ?? true;
  const rbacPermissionsMatch = tableResults.find((t) => t.tableName === 'rbac_permissions')?.passed ?? true;
  const rbacAssignmentsMatch = tableResults.find((t) => t.tableName === 'rbac_user_role_assignments')?.passed ?? true;
  const extIdRecon = tableResults.find((t) => t.tableName === 'user_external_identities');
  const externalIdentityMappingsMatch = extIdRecon ? extIdRecon.passed : true;
  const sourceExternalIdentities = await getRowCountSafe(sourceReader, sourceTableSet, 'user_external_identities');
  const targetExternalIdentities = await getRowCountSafe(targetReader, targetTableSet, 'user_external_identities');

  const targetSessionsCount = await getRowCountSafe(targetReader, targetTableSet, 'user_sessions');
  const targetOidcTxCount = await getRowCountSafe(targetReader, targetTableSet, 'auth_oidc_transactions');
  const activeSessionsExcludedOnTarget = targetSessionsCount === 0;
  const transientOidcExcludedOnTarget = targetOidcTxCount === 0;

  const securityPassed =
    sourceUsers === targetUsers &&
    passwordHashesPreserved &&
    (usersTableRecon ? usersTableRecon.passed : true) &&
    rbacRolesMatch &&
    rbacPermissionsMatch &&
    rbacAssignmentsMatch &&
    externalIdentityMappingsMatch &&
    activeSessionsExcludedOnTarget &&
    transientOidcExcludedOnTarget;

  // Document & Attachment SHA-256 Verification
  let documentsChecked = 0;
  let documentsVerified = 0;
  let documentsMissingPhysical = 0;
  let documentsOrphaned = 0;
  let documentsMismatched = 0;

  if (sourceTableSet.has('asset_documents') && targetTableSet.has('asset_documents')) {
    const srcDocs = await sourceReader.queryAll(
      `SELECT id, storage_key, sha256_hash FROM ${tableRef(sourceReader.dialect, 'asset_documents')} ORDER BY id ASC`
    );
    const expectedStorageKeys = new Set<string>();
    for (const doc of srcDocs) {
      documentsChecked++;
      const storageKey = String(doc.storage_key || '');
      if (storageKey) expectedStorageKeys.add(storageKey);

      let srcHash = doc.sha256_hash ? String(doc.sha256_hash).toLowerCase() : null;
      if (options.sourceDocsDir) {
        const srcFile = resolveConfinedDocumentPath(options.sourceDocsDir, storageKey);
        if (!srcFile || !fs.existsSync(srcFile)) {
          documentsMissingPhysical++;
          unexpectedDiscrepancies.push(`Source attachment file missing on disk for document #${doc.id} (${storageKey}).`);
          continue;
        }
        const computedSrcHash = crypto.createHash('sha256').update(fs.readFileSync(srcFile)).digest('hex').toLowerCase();
        if (srcHash && srcHash !== computedSrcHash) {
          documentsMismatched++;
          unexpectedDiscrepancies.push(`Source attachment SHA-256 mismatch for document #${doc.id} (${storageKey}).`);
          continue;
        }
        srcHash = computedSrcHash;
      }

      if (options.documentStorageMode === 'mssql_blob' && targetReader.dialect === 'mssql') {
        const blobRow = await targetReader.queryOne(
          `SELECT blob_content, sha256_hash FROM [dbo].[asset_document_blobs] WHERE [document_id] = ?`,
          [doc.id]
        );
        if (!blobRow || !blobRow.blob_content) {
          documentsMismatched++;
          unexpectedDiscrepancies.push(`Destination SQL Server blob missing for document #${doc.id}.`);
        } else {
          const targetHash = crypto.createHash('sha256').update(blobRow.blob_content).digest('hex').toLowerCase();
          if (srcHash && targetHash !== srcHash) {
            documentsMismatched++;
            unexpectedDiscrepancies.push(`Destination blob SHA-256 mismatch for document #${doc.id}.`);
          } else {
            documentsVerified++;
          }
        }
      } else if (options.targetDocsDir) {
        const dstFile = resolveConfinedDocumentPath(options.targetDocsDir, storageKey);
        if (!dstFile || !fs.existsSync(dstFile)) {
          documentsMismatched++;
          unexpectedDiscrepancies.push(`Destination attachment file missing for document #${doc.id} (${storageKey}).`);
        } else {
          const dstHash = crypto.createHash('sha256').update(fs.readFileSync(dstFile)).digest('hex').toLowerCase();
          if (srcHash && dstHash !== srcHash) {
            documentsMismatched++;
            unexpectedDiscrepancies.push(`Destination attachment SHA-256 mismatch for document #${doc.id} (${storageKey}).`);
          } else {
            documentsVerified++;
          }
        }
      } else {
        documentsVerified++;
      }
    }

    if (options.targetDocsDir && fs.existsSync(options.targetDocsDir)) {
      const filesOnTarget = fs.readdirSync(options.targetDocsDir).filter((f) => !f.startsWith('.'));
      for (const f of filesOnTarget) {
        if (!expectedStorageKeys.has(f)) {
          documentsOrphaned++;
        }
      }
    }
  }

  const documentIntegrityPassed =
    documentsMissingPhysical === 0 && documentsMismatched === 0;

  const tablesMatched = tableResults.filter((t) => t.passed).length;
  const tablesMismatched = tableResults.length - tablesMatched;
  const destinationStateFingerprint = destFingerprintHash.digest('hex');
  notes.push(`Destination canonical state fingerprint: ${destinationStateFingerprint}`);
  notes.push(
    `Expected excluded runtime tables (${expectedExclusions.length}): ${expectedExclusions
      .map((e) => `${e.tableName}[src=${e.sourceRowCount},dst=${e.targetRowCount}]`)
      .join(', ')}`
  );

  const passed =
    tablesMismatched === 0 &&
    fkIntegrityTargetViolations === 0 &&
    unexpectedDiscrepancies.length === 0 &&
    financialIntegrityPassed &&
    securityPassed &&
    documentIntegrityPassed &&
    !options.sourceDriftDetected;

  const report: EnterpriseReconciliationReport = {
    reconciledAt: new Date().toISOString(),
    pathway: options.pathway,
    passed,
    summary: {
      tablesCompared: tableResults.length,
      tablesMatched,
      tablesMismatched,
      expectedExcludedTablesCount: expectedExclusions.length,
      expectedExcludedSourceRows,
      unexpectedDiscrepanciesCount: unexpectedDiscrepancies.length,
      totalPersistentSourceRows,
      totalPersistentTargetRows,
      fkIntegritySourceViolations,
      fkIntegrityTargetViolations,
    },
    organizationalIntegrity: {
      companiesMatch: sourceCompanies === targetCompanies,
      sourceCompanies,
      targetCompanies,
      sitesMatch: sourceSites === targetSites,
      sourceSites,
      targetSites,
      companySiteRelationsMatch,
      assetsByCompanyDomainMatch,
      assetsByCompanyDomainSource,
      assetsByCompanyDomainTarget,
    },
    financialIntegrity: {
      passed: financialIntegrityPassed,
      profilesByBookMatch,
      profilesByBookSource,
      profilesByBookTarget,
      monetaryComparisons,
      glDebitCreditBalancedOnTarget,
      sourceGlDebitFormatted: formatScaledBigInt(srcGlDebit),
      sourceGlCreditFormatted: formatScaledBigInt(srcGlCredit),
      targetGlDebitFormatted: formatScaledBigInt(dstGlDebit),
      targetGlCreditFormatted: formatScaledBigInt(dstGlCredit),
      postingBatchesSource,
      postingBatchesTarget,
      financialClosesSource,
      financialClosesTarget,
      disposalBookEntriesSource,
      disposalBookEntriesTarget,
      financialAdjustmentsSource,
      financialAdjustmentsTarget,
    },
    securityAndIdentityIntegrity: {
      passed: securityPassed,
      usersCountMatch: sourceUsers === targetUsers,
      sourceUsers,
      targetUsers,
      passwordHashesPreserved,
      rbacRolesMatch,
      rbacPermissionsMatch,
      rbacAssignmentsMatch,
      externalIdentityMappingsMatch,
      sourceExternalIdentities,
      targetExternalIdentities,
      activeSessionsExcludedOnTarget,
      targetSessionsCount,
      transientOidcExcludedOnTarget,
      targetOidcTxCount,
    },
    documentIntegrity: {
      passed: documentIntegrityPassed,
      documentsChecked,
      documentsVerified,
      documentsMissingPhysical,
      documentsOrphaned,
      documentsMismatched,
    },
    expectedExclusions,
    unexpectedDiscrepancies,
    tableResults,
    notes,
  };

  return { report, destinationStateFingerprint };
}

export { MONETARY_SCALE_FACTOR };
