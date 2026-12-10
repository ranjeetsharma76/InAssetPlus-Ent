/**
 * AssetPlus Enterprise Edition — Wave 6A Enterprise Master Data Service
 *
 * Dual-dialect (SQLite + Microsoft SQL Server) governance layer for normalized:
 *  - Organizational masters: locations (Building/Floor/Room/Zone/Stockroom/Storage/Physical),
 *    departments & subdepartments, cost_centers, profit_centers
 *  - Asset & equipment masters: asset_classes, manufacturers, asset_brands, asset_models,
 *    units_of_measurement, asset_classifications (Criticality & Condition)
 *  - Financial & tax masters: gl_accounts, company_gl_mappings, asset_class_accounting_profiles,
 *    financial_calendars, financial_periods, income_tax_blocks, income_tax_rate_rules, tax_block_mappings
 *  - Non-destructive legacy text reference migration with durable exception reporting
 *  - Bulk CSV import/export with duplicate prevention & CSV-formula neutralization
 */

import crypto from 'crypto';
import { IDatabaseProvider, ITransactionContext, SqlParam } from '../database/types.ts';
import { HttpError } from '../authHelpers.ts';
import { appendAuditLog } from './auditLedgerService.ts';

export type EnterpriseMasterEntityKey =
  | 'locations'
  | 'departments'
  | 'cost_centers'
  | 'profit_centers'
  | 'asset_classes'
  | 'manufacturers'
  | 'asset_brands'
  | 'asset_models'
  | 'units_of_measurement'
  | 'asset_classifications'
  | 'gl_accounts'
  | 'company_gl_mappings'
  | 'asset_class_accounting_profiles'
  | 'financial_calendars'
  | 'financial_periods'
  | 'income_tax_blocks'
  | 'income_tax_rate_rules'
  | 'tax_block_mappings';

export interface DependencyBreakdown {
  canDeactivate: boolean;
  totalDependencies: number;
  dependencies: Array<{ entity: string; count: number; detail: string }>;
}

export interface LegacyMigrationExceptionRecord {
  id?: number;
  run_id: string;
  company_id: number | null;
  entity_type: string;
  source_table: string;
  source_record_id: number;
  source_field: string;
  raw_value: string;
  exception_type: 'UNMAPPED' | 'AMBIGUOUS' | 'INVALID_SCOPE';
  candidate_ids_json: string | null;
  status: 'OPEN' | 'RESOLVED' | 'IGNORED';
  notes: string | null;
  created_at: string;
}

export interface LegacyMigrationSummary {
  runId: string;
  dryRun: boolean;
  companyId: number | null;
  scannedAssets: number;
  mappedCount: number;
  skippedAlreadyLinked: number;
  unmappedCount: number;
  ambiguousCount: number;
  byField: Record<string, { mapped: number; unmapped: number; ambiguous: number }>;
  exceptions: LegacyMigrationExceptionRecord[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeCode(raw: unknown, fieldName = 'code'): string {
  const cleaned = String(raw ?? '').trim().toUpperCase();
  if (!cleaned) {
    throw new HttpError(400, `${fieldName} is required.`);
  }
  if (cleaned.length > 64) {
    throw new HttpError(400, `${fieldName} must not exceed 64 characters.`);
  }
  return cleaned;
}

export function normalizeRequiredText(raw: unknown, fieldName: string, maxLen = 200): string {
  const cleaned = String(raw ?? '').trim();
  if (!cleaned) {
    throw new HttpError(400, `${fieldName} is required.`);
  }
  if (cleaned.length > maxLen) {
    throw new HttpError(400, `${fieldName} must not exceed ${maxLen} characters.`);
  }
  return cleaned;
}

export function normalizeOptionalDate(raw: unknown, fieldName: string): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim().slice(0, 10);
  if (!ISO_DATE_RE.test(s)) {
    throw new HttpError(400, `${fieldName} must be in YYYY-MM-DD format.`);
  }
  return s;
}

export function assertEffectiveDateOrder(effectiveFrom: string | null, effectiveTo: string | null): void {
  if (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo) {
    throw new HttpError(400, 'effective_from must be on or before effective_to.');
  }
}

export function normalizeLookupKey(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function escapeCsvField(value: unknown): string {
  let str = value === null || value === undefined ? '' : String(value);
  // Neutralize formula injection in spreadsheet tools
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function parseCsvLines(csvText: string): Array<Record<string, string>> {
  const lines: string[] = [];
  let current = '';
  let inQuotes = false;
  const normalized = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '"') {
      if (inQuotes && normalized[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      current += ch;
    } else if (ch === '\n' && !inQuotes) {
      if (current.trim().length > 0) lines.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) lines.push(current);
  if (lines.length < 2) return [];

  const splitRow = (line: string): string[] => {
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = !quoted;
        }
      } else if (ch === ',' && !quoted) {
        cells.push(cell.trim());
        cell = '';
      } else {
        cell += ch;
      }
    }
    cells.push(cell.trim());
    return cells;
  };

  const headers = splitRow(lines[0]).map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = splitRow(lines[i]);
    const obj: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = vals[j] ?? '';
    }
    rows.push(obj);
  }
  return rows;
}

/**
 * Ensures assigning `proposedParentId` to `recordId` will not create a self-reference or cycle.
 */
export async function assertNoHierarchyCycle(
  db: ITransactionContext,
  tableName: 'locations' | 'departments' | 'cost_centers' | 'profit_centers' | 'gl_accounts',
  parentColumn: string,
  recordId: number | null,
  proposedParentId: number | null
): Promise<void> {
  if (!proposedParentId) return;
  if (recordId !== null && proposedParentId === recordId) {
    throw new HttpError(400, `A record in ${tableName} cannot be its own parent.`);
  }
  const visited = new Set<number>();
  if (recordId !== null) visited.add(recordId);

  let currentId: number | null = proposedParentId;
  let depth = 0;
  while (currentId !== null && depth < 32) {
    if (visited.has(currentId)) {
      throw new HttpError(400, `Circular parent-child hierarchy detected in ${tableName}.`);
    }
    visited.add(currentId);
    const row: Record<string, any> | undefined = await db.queryOne<Record<string, any>>(
      `SELECT id, ${parentColumn} AS parent_id FROM ${tableName} WHERE id = ?`,
      [currentId]
    );
    if (!row) {
      throw new HttpError(400, `Referenced parent record #${currentId} not found in ${tableName}.`);
    }
    currentId = row.parent_id !== null && row.parent_id !== undefined ? Number(row.parent_id) : null;
    depth++;
  }
}

export async function recordMasterAudit(
  tx: ITransactionContext,
  params: {
    companyId: number | null;
    siteId?: number | null;
    targetType: string;
    targetId: number;
    eventType: string;
    actorUserId: number;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
  }
): Promise<void> {
  await appendAuditLog(tx, {
    companyId: params.companyId,
    siteId: params.siteId ?? null,
    targetType: params.targetType,
    targetId: params.targetId,
    eventType: params.eventType,
    actorUserId: params.actorUserId,
    before: params.before,
    after: params.after,
    reason: params.reason ?? null,
    correlationId: crypto.randomUUID(),
  });
}

/**
 * Dependency-aware deactivation inspection for normalized enterprise master records.
 * Returns exact reference counts across active child hierarchies, assets, and financial configurations.
 */
export async function checkMasterDependencies(
  db: IDatabaseProvider | ITransactionContext,
  entity: EnterpriseMasterEntityKey,
  id: number
): Promise<DependencyBreakdown> {
  const deps: Array<{ entity: string; count: number; detail: string }> = [];

  const pushIfPositive = async (label: string, detail: string, sql: string, params: SqlParam[]) => {
    const row = await db.queryOne<{ cnt: number }>(sql, params);
    const cnt = Number(row?.cnt ?? 0);
    if (cnt > 0) {
      deps.push({ entity: label, count: cnt, detail });
    }
  };

  switch (entity) {
    case 'locations':
      await pushIfPositive('Child Locations', 'Active sub-locations under this location', 'SELECT COUNT(*) AS cnt FROM locations WHERE parent_location_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Assets', 'Assets currently referencing this physical location', "SELECT COUNT(*) AS cnt FROM assets WHERE location_id = ? AND COALESCE(status, 'ACTIVE') != 'DISPOSED'", [id]);
      break;
    case 'departments':
      await pushIfPositive('Subdepartments', 'Active child departments under this department', 'SELECT COUNT(*) AS cnt FROM departments WHERE parent_department_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Employees', 'Active employees assigned to this department', "SELECT COUNT(*) AS cnt FROM employees WHERE department_id = ? AND COALESCE(employment_status, 'ACTIVE') = 'ACTIVE'", [id]);
      await pushIfPositive('Assets', 'Assets assigned to this department', "SELECT COUNT(*) AS cnt FROM assets WHERE department_id = ? AND COALESCE(status, 'ACTIVE') != 'DISPOSED'", [id]);
      break;
    case 'cost_centers':
      await pushIfPositive('Child Cost Centres', 'Active child cost centres', 'SELECT COUNT(*) AS cnt FROM cost_centers WHERE parent_cost_center_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Departments', 'Active departments linked to this cost centre', 'SELECT COUNT(*) AS cnt FROM departments WHERE cost_center_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Assets', 'Active assets assigned to this cost centre', "SELECT COUNT(*) AS cnt FROM assets WHERE cost_center_id = ? AND COALESCE(status, 'ACTIVE') != 'DISPOSED'", [id]);
      await pushIfPositive('CWIP Projects', 'Open CWIP projects linked to this cost centre', "SELECT COUNT(*) AS cnt FROM asset_cwip_projects WHERE cost_center_id = ? AND status IN ('OPEN','PARTIALLY_CAPITALIZED')", [id]);
      break;
    case 'profit_centers':
      await pushIfPositive('Child Profit Centres', 'Active child profit centres', 'SELECT COUNT(*) AS cnt FROM profit_centers WHERE parent_profit_center_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Assets', 'Active assets assigned to this profit centre', "SELECT COUNT(*) AS cnt FROM assets WHERE profit_center_id = ? AND COALESCE(status, 'ACTIVE') != 'DISPOSED'", [id]);
      break;
    case 'asset_classes':
      await pushIfPositive('Assets', 'Assets linked to this asset class', 'SELECT COUNT(*) AS cnt FROM assets WHERE asset_class_id = ?', [id]);
      await pushIfPositive('Accounting Profiles', 'Active book accounting profiles for this asset class', 'SELECT COUNT(*) AS cnt FROM asset_class_accounting_profiles WHERE asset_class_id = ? AND is_active = 1', [id]);
      await pushIfPositive('GL Mappings', 'Active GL mappings referencing this asset class', 'SELECT COUNT(*) AS cnt FROM company_gl_mappings WHERE asset_class_id = ? AND is_active = 1', [id]);
      break;
    case 'manufacturers':
      await pushIfPositive('Brands', 'Active brands linked to this manufacturer', 'SELECT COUNT(*) AS cnt FROM asset_brands WHERE manufacturer_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Models', 'Active models linked to this manufacturer', 'SELECT COUNT(*) AS cnt FROM asset_models WHERE manufacturer_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Assets', 'Assets linked to this manufacturer', 'SELECT COUNT(*) AS cnt FROM assets WHERE manufacturer_id = ?', [id]);
      break;
    case 'asset_brands':
      await pushIfPositive('Models', 'Active models linked to this brand', 'SELECT COUNT(*) AS cnt FROM asset_models WHERE brand_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Assets', 'Assets linked to this brand', 'SELECT COUNT(*) AS cnt FROM assets WHERE brand_id = ?', [id]);
      break;
    case 'asset_models':
      await pushIfPositive('Assets', 'Assets linked to this model', 'SELECT COUNT(*) AS cnt FROM assets WHERE model_id = ?', [id]);
      break;
    case 'units_of_measurement':
      await pushIfPositive('Assets', 'Assets referencing this unit of measurement', 'SELECT COUNT(*) AS cnt FROM assets WHERE uom_id = ?', [id]);
      break;
    case 'asset_classifications':
      await pushIfPositive('Assets (Criticality)', 'Assets referencing this criticality classification', 'SELECT COUNT(*) AS cnt FROM assets WHERE criticality_classification_id = ?', [id]);
      await pushIfPositive('Assets (Condition)', 'Assets referencing this condition classification', 'SELECT COUNT(*) AS cnt FROM assets WHERE condition_classification_id = ?', [id]);
      break;
    case 'gl_accounts':
      await pushIfPositive('Child GL Accounts', 'Active child GL accounts in chart of accounts', 'SELECT COUNT(*) AS cnt FROM gl_accounts WHERE parent_account_id = ? AND is_active = 1', [id]);
      await pushIfPositive('GL Mappings', 'Active company GL mappings using this account', 'SELECT COUNT(*) AS cnt FROM company_gl_mappings WHERE (debit_gl_account_id = ? OR credit_gl_account_id = ?) AND is_active = 1', [id, id]);
      await pushIfPositive('Assets', 'Assets directly linked to this GL account', 'SELECT COUNT(*) AS cnt FROM assets WHERE gl_account_id = ?', [id]);
      await pushIfPositive('GL Entries', 'Posted GL entries referencing this account', 'SELECT COUNT(*) AS cnt FROM asset_financial_gl_entries WHERE gl_account_id = ?', [id]);
      break;
    case 'income_tax_blocks':
      await pushIfPositive('Categories', 'Asset categories mapped to this tax block', 'SELECT COUNT(*) AS cnt FROM asset_categories WHERE tax_block_id = ? AND is_active = 1', [id]);
      await pushIfPositive('Tax Mappings', 'Company tax block mappings using this block', 'SELECT COUNT(*) AS cnt FROM tax_block_mappings WHERE tax_block_id = ?', [id]);
      await pushIfPositive('WDV Ledger Entries', 'Tax block WDV ledger rows referencing this block', 'SELECT COUNT(*) AS cnt FROM income_tax_block_wdv_ledger WHERE tax_block_id = ?', [id]);
      break;
    default:
      break;
  }

  const totalDependencies = deps.reduce((acc, d) => acc + d.count, 0);
  return {
    canDeactivate: totalDependencies === 0,
    totalDependencies,
    dependencies: deps,
  };
}

/**
 * Generates standard monthly or quarterly financial periods for a fiscal year
 * under a financial calendar + financial book idempotently.
 */
export async function generateFinancialPeriodsForFy(
  db: IDatabaseProvider,
  params: {
    companyId: number;
    calendarId: number;
    financialBookId: number;
    fiscalYearStartYear: number;
    actorUserId: number;
  }
): Promise<{ createdCount: number; skippedExistingCount: number; fiscalYear: string }> {
  const cal = await db.queryOne<any>(
    'SELECT * FROM financial_calendars WHERE id = ? AND company_id = ?',
    [params.calendarId, params.companyId]
  );
  if (!cal) {
    throw new HttpError(404, 'Financial calendar not found for this company.');
  }
  const book = await db.queryOne<any>(
    'SELECT id, company_id FROM financial_books WHERE id = ? AND company_id = ?',
    [params.financialBookId, params.companyId]
  );
  if (!book) {
    throw new HttpError(404, 'Financial book not found for this company.');
  }

  const startMonth = Math.max(1, Math.min(12, Number(cal.fy_start_month) || 4));
  const startYear = params.fiscalYearStartYear;
  const fiscalYear =
    startMonth === 1
      ? `${startYear}`
      : `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;

  const freq = String(cal.period_frequency || 'MONTHLY').toUpperCase();
  const monthsPerPeriod = freq === 'ANNUAL' ? 12 : freq === 'QUARTERLY' ? 3 : 1;
  const numPeriods = 12 / monthsPerPeriod;
  const now = new Date().toISOString();

  let createdCount = 0;
  let skippedExistingCount = 0;

  await db.withTransaction(async (tx) => {
    for (let idx = 0; idx < numPeriods; idx++) {
      const mStartDate = new Date(Date.UTC(startYear, startMonth - 1 + idx * monthsPerPeriod, 1));
      const mEndDate = new Date(Date.UTC(startYear, startMonth - 1 + (idx + 1) * monthsPerPeriod, 0));
      const pStart = mStartDate.toISOString().slice(0, 10);
      const pEnd = mEndDate.toISOString().slice(0, 10);
      const periodNumber = idx + 1;
      const periodCode = `${fiscalYear}-P${String(periodNumber).padStart(2, '0')}`;
      const periodName =
        freq === 'ANNUAL'
          ? `FY ${fiscalYear}`
          : freq === 'QUARTERLY'
          ? `Q${periodNumber} FY ${fiscalYear}`
          : `${mStartDate.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${mStartDate.getUTCFullYear()}`;

      const existing = await tx.queryOne<{ id: number }>(
        'SELECT id FROM financial_periods WHERE company_id = ? AND financial_book_id = ? AND period_code = ?',
        [params.companyId, params.financialBookId, periodCode]
      );
      if (existing) {
        skippedExistingCount++;
        continue;
      }

      await tx.execute(
        `INSERT INTO financial_periods (
           company_id, calendar_id, financial_book_id, fiscal_year, period_number,
           period_code, period_name, period_start, period_end, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        [
          params.companyId,
          params.calendarId,
          params.financialBookId,
          fiscalYear,
          periodNumber,
          periodCode,
          periodName,
          pStart,
          pEnd,
          now,
          now,
        ]
      );
      createdCount++;
    }

    await recordMasterAudit(tx, {
      companyId: params.companyId,
      targetType: 'FINANCIAL_CALENDAR',
      targetId: params.calendarId,
      eventType: 'FINANCIAL_PERIODS_GENERATED',
      actorUserId: params.actorUserId,
      after: { fiscalYear, financialBookId: params.financialBookId, createdCount, skippedExistingCount },
    });
  });

  return { createdCount, skippedExistingCount, fiscalYear };
}

/**
 * Safely migrates legacy text values on `assets` into normalized FK references.
 *
 * Non-negotiable safety rules:
 *  1. NEVER deletes or overwrites legacy text columns (`current_location_text`, `manufacturer`, `model`,
 *     `legacy_cost_center_text`, `legacy_gl_account_text`).
 *  2. NEVER silently guesses: maps ONLY when there is EXACTLY ONE unambiguous case-insensitive
 *     normalized match within the asset's company/site scope.
 *  3. Records every unmapped or ambiguous record into `master_data_migration_exceptions` (when !dryRun)
 *     and returns the complete exception report to the caller.
 */
export async function runLegacyMasterReferenceMigration(
  db: IDatabaseProvider,
  options: {
    companyId?: number | null;
    dryRun?: boolean;
    actorUserId: number;
  }
): Promise<LegacyMigrationSummary> {
  const runId = `LMM-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const dryRun = options.dryRun !== false; // default safe dry-run unless explicitly false
  const companyId = options.companyId ?? null;
  const now = new Date().toISOString();

  const whereCompany = companyId !== null ? 'WHERE company_id = ?' : '';
  const companyParams = companyId !== null ? [companyId] : [];

  const assets = await db.queryAll<any>(
    `SELECT id, company_id, site_id,
            current_location_text, location_id,
            legacy_cost_center_text, cost_center_id,
            legacy_gl_account_text, gl_account_id,
            manufacturer, manufacturer_id,
            model, model_id
     FROM assets ${whereCompany} ORDER BY id ASC`,
    companyParams
  );

  // Load candidate normalized masters once (strictly active records)
  const locations = await db.queryAll<any>(
    `SELECT id, company_id, site_id, code, name FROM locations WHERE is_active = 1 ${companyId !== null ? 'AND company_id = ?' : ''}`,
    companyParams
  );
  const costCenters = await db.queryAll<any>(
    `SELECT id, company_id, code, name FROM cost_centers WHERE is_active = 1 ${companyId !== null ? 'AND company_id = ?' : ''}`,
    companyParams
  );
  const glAccounts = await db.queryAll<any>(
    `SELECT id, company_id, account_code, account_name FROM gl_accounts WHERE is_active = 1 ${companyId !== null ? 'AND company_id = ?' : ''}`,
    companyParams
  );
  const manufacturers = await db.queryAll<any>(
    `SELECT id, scope_company_id, code, name FROM manufacturers WHERE is_active = 1 ${companyId !== null ? 'AND (scope_company_id IS NULL OR scope_company_id = ?)' : ''}`,
    companyParams
  );
  const models = await db.queryAll<any>(
    `SELECT id, scope_company_id, manufacturer_id, model_code, model_name FROM asset_models WHERE is_active = 1 ${companyId !== null ? 'AND (scope_company_id IS NULL OR scope_company_id = ?)' : ''}`,
    companyParams
  );

  // Build deterministic lookup maps returning arrays of matching IDs (so >1 is caught as AMBIGUOUS)
  const addKey = (map: Map<string, Set<number>>, key: string, id: number) => {
    let set = map.get(key);
    if (!set) {
      set = new Set<number>();
      map.set(key, set);
    }
    set.add(id);
  };

  const locMap = new Map<string, Set<number>>();
  for (const l of locations) {
    addKey(locMap, `${l.company_id}|${l.site_id}|${normalizeLookupKey(l.code)}`, Number(l.id));
    addKey(locMap, `${l.company_id}|${l.site_id}|${normalizeLookupKey(l.name)}`, Number(l.id));
  }

  const ccMap = new Map<string, Set<number>>();
  for (const cc of costCenters) {
    addKey(ccMap, `${cc.company_id}|${normalizeLookupKey(cc.code)}`, Number(cc.id));
    addKey(ccMap, `${cc.company_id}|${normalizeLookupKey(cc.name)}`, Number(cc.id));
  }

  const glMap = new Map<string, Set<number>>();
  for (const g of glAccounts) {
    addKey(glMap, `${g.company_id}|${normalizeLookupKey(g.account_code)}`, Number(g.id));
    addKey(glMap, `${g.company_id}|${normalizeLookupKey(g.account_name)}`, Number(g.id));
  }

  const mfgCompanyMap = new Map<string, Set<number>>();
  const mfgGlobalMap = new Map<string, Set<number>>();
  for (const m of manufacturers) {
    const targetMap = m.scope_company_id ? mfgCompanyMap : mfgGlobalMap;
    const prefix = m.scope_company_id ? `${m.scope_company_id}|` : '';
    addKey(targetMap, `${prefix}${normalizeLookupKey(m.code)}`, Number(m.id));
    addKey(targetMap, `${prefix}${normalizeLookupKey(m.name)}`, Number(m.id));
  }

  const modelCompanyMap = new Map<string, Set<number>>();
  const modelGlobalMap = new Map<string, Set<number>>();
  for (const mo of models) {
    const targetMap = mo.scope_company_id ? modelCompanyMap : modelGlobalMap;
    const prefix = mo.scope_company_id ? `${mo.scope_company_id}|` : '';
    addKey(targetMap, `${prefix}${normalizeLookupKey(mo.model_code)}`, Number(mo.id));
    addKey(targetMap, `${prefix}${normalizeLookupKey(mo.model_name)}`, Number(mo.id));
  }

  const byField: Record<string, { mapped: number; unmapped: number; ambiguous: number }> = {
    location_id: { mapped: 0, unmapped: 0, ambiguous: 0 },
    cost_center_id: { mapped: 0, unmapped: 0, ambiguous: 0 },
    gl_account_id: { mapped: 0, unmapped: 0, ambiguous: 0 },
    manufacturer_id: { mapped: 0, unmapped: 0, ambiguous: 0 },
    model_id: { mapped: 0, unmapped: 0, ambiguous: 0 },
  };

  let mappedCount = 0;
  let skippedAlreadyLinked = 0;
  let unmappedCount = 0;
  let ambiguousCount = 0;

  const exceptions: LegacyMigrationExceptionRecord[] = [];
  const pendingUpdates: Array<{ assetId: number; updates: Record<string, number> }> = [];

  const evaluateMatch = (
    asset: any,
    entityType: string,
    sourceField: string,
    targetFkCol: string,
    rawText: string | null | undefined,
    existingFk: number | null | undefined,
    lookupFn: (normVal: string) => number[]
  ): number | null => {
    if (existingFk !== null && existingFk !== undefined && Number(existingFk) > 0) {
      skippedAlreadyLinked++;
      return null;
    }
    const raw = String(rawText ?? '').trim();
    if (!raw) return null;

    const norm = normalizeLookupKey(raw);
    const candidateIds = lookupFn(norm);
    if (candidateIds.length === 1) {
      byField[targetFkCol].mapped++;
      mappedCount++;
      return candidateIds[0];
    }

    if (candidateIds.length === 0) {
      byField[targetFkCol].unmapped++;
      unmappedCount++;
      exceptions.push({
        run_id: runId,
        company_id: Number(asset.company_id),
        entity_type: entityType,
        source_table: 'assets',
        source_record_id: Number(asset.id),
        source_field: sourceField,
        raw_value: raw,
        exception_type: 'UNMAPPED',
        candidate_ids_json: null,
        status: 'OPEN',
        notes: `No exact active ${entityType} match found in company/site scope.`,
        created_at: now,
      });
      return null;
    }

    byField[targetFkCol].ambiguous++;
    ambiguousCount++;
    exceptions.push({
      run_id: runId,
      company_id: Number(asset.company_id),
      entity_type: entityType,
      source_table: 'assets',
      source_record_id: Number(asset.id),
      source_field: sourceField,
      raw_value: raw,
      exception_type: 'AMBIGUOUS',
      candidate_ids_json: JSON.stringify(candidateIds),
      status: 'OPEN',
      notes: `Multiple (${candidateIds.length}) candidate ${entityType} records matched "${raw}"; manual review required.`,
      created_at: now,
    });
    return null;
  };

  for (const a of assets) {
    const assetUpdates: Record<string, number> = {};

    const locId = evaluateMatch(
      a,
      'LOCATION',
      'current_location_text',
      'location_id',
      a.current_location_text,
      a.location_id,
      (norm) => Array.from(locMap.get(`${a.company_id}|${a.site_id}|${norm}`) ?? [])
    );
    if (locId !== null) assetUpdates.location_id = locId;

    const ccId = evaluateMatch(
      a,
      'COST_CENTER',
      'legacy_cost_center_text',
      'cost_center_id',
      a.legacy_cost_center_text,
      a.cost_center_id,
      (norm) => Array.from(ccMap.get(`${a.company_id}|${norm}`) ?? [])
    );
    if (ccId !== null) assetUpdates.cost_center_id = ccId;

    const glId = evaluateMatch(
      a,
      'GL_ACCOUNT',
      'legacy_gl_account_text',
      'gl_account_id',
      a.legacy_gl_account_text,
      a.gl_account_id,
      (norm) => Array.from(glMap.get(`${a.company_id}|${norm}`) ?? [])
    );
    if (glId !== null) assetUpdates.gl_account_id = glId;

    const mfgId = evaluateMatch(
      a,
      'MANUFACTURER',
      'manufacturer',
      'manufacturer_id',
      a.manufacturer,
      a.manufacturer_id,
      (norm) => {
        const compHits = Array.from(mfgCompanyMap.get(`${a.company_id}|${norm}`) ?? []);
        if (compHits.length > 0) return compHits;
        return Array.from(mfgGlobalMap.get(norm) ?? []);
      }
    );
    if (mfgId !== null) assetUpdates.manufacturer_id = mfgId;

    const modId = evaluateMatch(
      a,
      'ASSET_MODEL',
      'model',
      'model_id',
      a.model,
      a.model_id,
      (norm) => {
        const compHits = Array.from(modelCompanyMap.get(`${a.company_id}|${norm}`) ?? []);
        if (compHits.length > 0) return compHits;
        return Array.from(modelGlobalMap.get(norm) ?? []);
      }
    );
    if (modId !== null) assetUpdates.model_id = modId;

    if (Object.keys(assetUpdates).length > 0) {
      pendingUpdates.push({ assetId: Number(a.id), updates: assetUpdates });
    }
  }

  if (!dryRun) {
    await db.withTransaction(async (tx) => {
      for (const item of pendingUpdates) {
        const setClauses: string[] = [];
        const params: SqlParam[] = [];
        for (const [col, val] of Object.entries(item.updates)) {
          // Strict whitelist of allowed additive FK columns
          if (
            col === 'location_id' ||
            col === 'cost_center_id' ||
            col === 'gl_account_id' ||
            col === 'manufacturer_id' ||
            col === 'model_id'
          ) {
            setClauses.push(`${col} = ?`);
            params.push(val);
          }
        }
        if (setClauses.length > 0) {
          setClauses.push('updated_at = ?');
          params.push(now);
          params.push(item.assetId);
          await tx.execute(`UPDATE assets SET ${setClauses.join(', ')} WHERE id = ?`, params);
        }
      }

      // Persist exception rows idempotently (avoid duplicating open exceptions for the same asset/field/value)
      for (const exc of exceptions) {
        const existingOpen = await tx.queryOne<{ id: number }>(
          `SELECT id FROM master_data_migration_exceptions
           WHERE source_table = ? AND source_record_id = ? AND source_field = ? AND raw_value = ? AND status = 'OPEN'`,
          [exc.source_table, exc.source_record_id, exc.source_field, exc.raw_value]
        );
        if (!existingOpen) {
          await tx.execute(
            `INSERT INTO master_data_migration_exceptions (
               run_id, company_id, entity_type, source_table, source_record_id, source_field,
               raw_value, exception_type, candidate_ids_json, status, notes, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
            [
              exc.run_id,
              exc.company_id,
              exc.entity_type,
              exc.source_table,
              exc.source_record_id,
              exc.source_field,
              exc.raw_value,
              exc.exception_type,
              exc.candidate_ids_json,
              exc.notes,
              exc.created_at,
            ]
          );
        }
      }

      await recordMasterAudit(tx, {
        companyId,
        targetType: 'MASTER_DATA_LEGACY_MIGRATION',
        targetId: companyId ?? 0,
        eventType: 'LEGACY_REFERENCES_MIGRATED',
        actorUserId: options.actorUserId,
        after: {
          runId,
          scannedAssets: assets.length,
          mappedCount,
          unmappedCount,
          ambiguousCount,
        },
      });
    });
  }

  return {
    runId,
    dryRun,
    companyId,
    scannedAssets: assets.length,
    mappedCount,
    skippedAlreadyLinked,
    unmappedCount,
    ambiguousCount,
    byField,
    exceptions,
  };
}
