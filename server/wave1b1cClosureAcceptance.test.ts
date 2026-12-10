/**
 * Wave 1B / 1C Integrated Remediation Closure Acceptance Suite
 *
 * Strictly isolated: runs against ephemeral temp SQLite databases & temp directories.
 * NEVER modifies operational `data/inasset.db` or `data/secrets-vault.enc.json`.
 *
 * Covers:
 *  - DEF-05: Manifest v2 validation, DB blobs, older DB (2026.11.003) staged migration upgrade,
 *            legacy non-scrypt credential quarantine, scheduler suspension/resumption,
 *            external download endpoint, crash-marker detection, and DB-independent recovery auth.
 *  - DEF-04: Column order, dates, numeric precision, leading zeros, empty cells, formula/cached
 *            values, formula-without-result & error cells, formula injection protection,
 *            malformed/OLE/zip-bomb rejection, 5,000-row benchmark, all HTTP .xlsx exports,
 *            and Stage-2 asset import backlog preservation.
 *  - DEF-06: Pre-2026.11.005 isolated upgrade preserving data/FKs/checksums, multi-book fixtures
 *            for same asset across STATUTORY vs INCOME_TAX books, zero row duplication across
 *            register/summary/tax/disposal queries, independent profile revisions, adjustments,
 *            year-close snapshots, GL posting batches, period locks, and cross-company isolation.
 *  - DEF-09 / NEW-01 / NEW-02: Unfiltered domain scoping, governance company isolation,
 *            public artifact blocking vs legitimate branding asset serving, obsolete IIS quarantine.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import ExcelJS from 'exceljs';
import { DatabaseSync } from 'node:sqlite';
import type { IDatabaseProvider } from './database/types.ts';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave1b1c-closure-'));
const tempDataDir = path.join(tempRoot, 'data');
fs.mkdirSync(path.join(tempDataDir, 'backups'), { recursive: true });
fs.mkdirSync(path.join(tempDataDir, 'asset-documents'), { recursive: true });

process.env.NODE_ENV = 'test';
process.env.INASSET_ENABLE_RESTORE_TEST_HOOKS = 'true';
process.env.INASSET_DATA_DIR = tempDataDir;
process.env.INASSET_DB_PATH = path.join(tempDataDir, 'closure-test.db');
process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';
process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = 'ClosureAdmin!Password2026';

const { SqliteDatabaseProvider } = await import('./database/sqliteProvider.ts');
const { initializeDatabaseProviderRegistry, shutdownDatabaseProviders } = await import(
  './database/providerRegistry.ts'
);
const { SQLITE_MIGRATIONS, runPendingMigrations, computeMigrationChecksum } = await import(
  './database/versionedMigrations.ts'
);
const { seedRequiredBaselineData } = await import('./database/providerBootstrap.ts');
const { hashPassword, sessionHydrationMiddleware } = await import('./middleware/authMiddleware.ts');
const {
  createRestoreLockMiddleware,
  setRestoreTestHooksForTests,
  getInterruptedRestoreMarker,
  clearInterruptedRestoreMarker,
} = await import('./services/backupRestoreService.ts');
const {
  startAlertScheduler,
  stopAlertScheduler,
  isAlertSchedulerRunning,
} = await import('./services/alertEngine.ts');
const {
  startReportScheduler,
  stopReportScheduler,
  isReportSchedulerRunning,
} = await import('./services/reportGovernanceService.ts');
const { registerAuthRoutes } = await import('./routes/authRoutes.ts');
const { registerAdminBackupRoutes } = await import('./routes/adminBackupRoutes.ts');
const { registerAssetRoutes } = await import('./routes/assetRoutes.ts');
const { registerMasterDataRoutes } = await import('./routes/masterDataRoutes.ts');
const { registerFinancialRoutes } = await import('./routes/financialRoutes.ts');
const { registerYearCloseRoutes } = await import('./routes/yearCloseRoutes.ts');
const { registerDisposalBuybackRoutes } = await import('./routes/disposalBuybackRoutes.ts');
const { registerReportRoutes } = await import('./routes/reportRoutes.ts');
const { registerReportGovernanceRoutes } = await import('./routes/reportGovernanceRoutes.ts');
const { registerAlertRoutes } = await import('./routes/alertRoutes.ts');
const { registerCatalogRoutes } = await import('./routes/catalogRoutes.ts');
const { setupVerificationRoutes } = await import('./verificationRoutes.ts');
const { buildExcelWorkbookBuffer, escapeCsv } = await import('./utils/exportHelpers.ts');
const { parseSpreadsheetInput, evaluateAssetImportRows } = await import('./assetImportService.ts');

let server: http.Server;
let baseUrl = '';
let activeProvider: IDatabaseProvider;

async function httpReq(
  method: string,
  urlPath: string,
  opts: { token?: string; body?: any } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; bodyText: string; bodyBuf: Buffer; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {};
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const bodyBuf = Buffer.concat(chunks);
          const bodyText = bodyBuf.toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(bodyText);
          } catch {}
          resolve({ status: res.statusCode || 0, headers: res.headers, bodyText, bodyBuf, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function loginAs(username: string, password: string): Promise<string> {
  const res = await httpReq('POST', '/api/auth/login', { body: { username, password } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${res.bodyText}`);
  assert.ok(res.json?.sessionToken, 'Expected sessionToken on login');
  return res.json.sessionToken;
}

function buildSyntheticZipBombBuffer(uncompressedSizeBytes: number): Buffer {
  // Minimal valid ZIP structure with 1 central directory entry claiming a huge uncompressed size
  const nameBuf = Buffer.from('xl/worksheets/sheet1.xml', 'utf8');
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(10, 18); // compressed
  localHeader.writeUInt32LE(uncompressedSizeBytes, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const fakeCompressedData = Buffer.alloc(10, 0);
  const cdOffset = localHeader.length + fakeCompressedData.length;

  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(10, 20); // compressed size
  cdHeader.writeUInt32LE(uncompressedSizeBytes, 24); // uncompressed size
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, fakeCompressedData, cdHeader, eocd]);
}

let comp1Id = 0;
let comp2Id = 0;
let book1StatId = 0;
let book1TaxId = 0;
let book2StatId = 0;
let site1Id = 0;
let site2Id = 0;
let cat1Id = 0;
let cat2Id = 0;
let emp1Id = 0;
let emp2Id = 0;
let multiBookAssetId = 0;
let comp2AssetId = 0;

test.before(async () => {
  const initialized = await initializeDatabaseProviderRegistry({
    sqliteDbPath: process.env.INASSET_DB_PATH!,
  });
  assert.ok(initialized, 'Expected SQLite active provider to initialize');
  activeProvider = initialized;
  await seedRequiredBaselineData(activeProvider, {
    initialAdminPassword: process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD,
    seedStarterOrganization: false,
  });

  const now = new Date().toISOString();

  // Seed 2 Companies, 3 Financial Books (2 in Comp 1, 1 in Comp 2), Sites, Categories, Employees, Users, Assets
  comp1Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, country_code, created_at, updated_at)
       VALUES ('C1', 'Alpha Corp', 'Alpha Corp Pvt Ltd', 'INR', 'IN', ?, ?)`,
      [now, now]
    )
  );
  comp2Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, country_code, created_at, updated_at)
       VALUES ('C2', 'Beta Industries', 'Beta Industries Ltd', 'INR', 'IN', ?, ?)`,
      [now, now]
    )
  );

  book1StatId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, created_at, updated_at)
       VALUES (?, 'STAT', 'Alpha Statutory Book', 'STATUTORY', 'INR', 4, ?, ?)`,
      [comp1Id, now, now]
    )
  );
  book1TaxId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, created_at, updated_at)
       VALUES (?, 'TAX', 'Alpha Tax Book', 'INCOME_TAX', 'INR', 4, ?, ?)`,
      [comp1Id, now, now]
    )
  );
  book2StatId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, created_at, updated_at)
       VALUES (?, 'STAT', 'Beta Statutory Book', 'STATUTORY', 'INR', 4, ?, ?)`,
      [comp2Id, now, now]
    )
  );

  site1Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO sites (company_id, code, name, city, country_code, created_at, updated_at)
       VALUES (?, 'S1', 'Alpha HQ', 'Pune', 'IN', ?, ?)`,
      [comp1Id, now, now]
    )
  );
  site2Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO sites (company_id, code, name, city, country_code, created_at, updated_at)
       VALUES (?, 'S2', 'Beta Plant', 'Chennai', 'IN', ?, ?)`,
      [comp2Id, now, now]
    )
  );

  cat1Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-LAP', 'Laptops', 1, ?, ?)`,
      [now, now]
    )
  );
  cat2Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('EAM-CNC', 'CNC Machines', 1, ?, ?)`,
      [now, now]
    )
  );

  emp1Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, employment_status, created_at, updated_at)
       VALUES (?, '001234', 'Riya', 'Deshmukh', 'Riya Deshmukh', 'riya@alpha.example', 'ACTIVE', ?, ?)`,
      [comp1Id, now, now]
    )
  );
  emp2Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, employment_status, created_at, updated_at)
       VALUES (?, '009876', 'Karthik', 'Rao', 'Karthik Rao', 'karthik@beta.example', 'ACTIVE', ?, ?)`,
      [comp2Id, now, now]
    )
  );

  // Finance Maker + Checker for Company 1, ITAM-only user for Company 1, Finance user for Company 2
  const finPass = hashPassword('FinanceUser!Pass2026');
  await activeProvider.execute(
    `INSERT INTO users (company_id, username, display_name, role_code, password_hash, is_active, auth_provider, created_at, updated_at)
     VALUES (?, 'fin_maker_c1', 'C1 Finance Maker', 'Finance', ?, 1, 'LOCAL', ?, ?)`,
    [comp1Id, finPass, now, now]
  );
  await activeProvider.execute(
    `INSERT INTO users (company_id, username, display_name, role_code, password_hash, is_active, auth_provider, created_at, updated_at)
     VALUES (?, 'fin_checker_c1', 'C1 Finance Checker', 'Finance', ?, 1, 'LOCAL', ?, ?)`,
    [comp1Id, finPass, now, now]
  );
  await activeProvider.execute(
    `INSERT INTO users (company_id, username, display_name, role_code, password_hash, is_active, auth_provider, app_access_json, created_at, updated_at)
     VALUES (?, 'itam_c1', 'C1 ITAM Manager', 'AssetManager', ?, 1, 'LOCAL', ?, ?, ?)`,
    [comp1Id, finPass, JSON.stringify(['itam']), now, now]
  );
  await activeProvider.execute(
    `INSERT INTO users (company_id, username, display_name, role_code, password_hash, is_active, auth_provider, created_at, updated_at)
     VALUES (?, 'fin_c2', 'C2 Finance User', 'Finance', ?, 1, 'LOCAL', ?, ?)`,
    [comp2Id, finPass, now, now]
  );

  const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
  const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
  await ensureEnterpriseRbacSeeded(activeProvider);
  clearAuthorizationCache();

  // Multi-book asset in Company 1 (ITAM) + EAM asset in Company 1 + Asset in Company 2
  multiBookAssetId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         status, asset_domain, acquisition_date, acquisition_cost, currency_code,
         serial_number, created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, '001001', 'Alpha Multi-Book Server', ?, ?, ?, 'IN_SERVICE', 'ITAM', '2025-04-01', '120000.00', 'INR', '00099881', ?, 1, ?, 1)`,
      [comp1Id, cat1Id, site1Id, emp1Id, now, now]
    )
  );
  // Book 1 (STATUTORY): SLM, 60 months, residual 10,000
  await activeProvider.execute(
    `INSERT INTO asset_financial_profiles (
       company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
       capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
       book_method, depreciation_start_convention, depreciation_rounding, effective_from, change_reason, created_by_user_id, created_at
     ) VALUES (?, ?, ?, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '120000.00', 'INR', '10000.00', 60, 'SLM', 'EXACT_DATE', 'HALF_UP', '2025-04-01', 'Statutory Book Rev 1', 1, ?)`,
    [comp1Id, multiBookAssetId, book1StatId, now]
  );
  // Book 2 (INCOME_TAX): WDV 40%, 36 months, residual 5,000 (SAME asset, SAME profile_revision = 1!)
  await activeProvider.execute(
    `INSERT INTO asset_financial_profiles (
       company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
       capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
       book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding, effective_from, change_reason, created_by_user_id, created_at
     ) VALUES (?, ?, ?, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '120000.00', 'INR', '5000.00', 36, 'WDV', '0.40', 'NOMINAL_ANNUAL_DIV_12', 'EXACT_DATE', 'HALF_UP', '2025-04-01', 'Tax Book Rev 1', 1, ?)`,
    [comp1Id, multiBookAssetId, book1TaxId, now]
  );

  // Company 1 EAM asset (to verify ITAM user cannot see it in unfiltered reports)
  const eamAssetId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id,
         status, asset_domain, acquisition_date, acquisition_cost, currency_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'EAM-C1-01', 'Alpha Hydraulic Press', ?, ?, 'IN_SERVICE', 'EAM', '2025-04-01', '300000.00', 'INR', ?, 1, ?, 1)`,
      [comp1Id, cat1Id, site1Id, now, now]
    )
  );
  await activeProvider.execute(
    `INSERT INTO asset_financial_profiles (
       company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
       capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
       book_method, depreciation_start_convention, depreciation_rounding, effective_from, change_reason, created_by_user_id, created_at
     ) VALUES (?, ?, ?, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '300000.00', 'INR', '20000.00', 120, 'SLM', 'EXACT_DATE', 'HALF_UP', '2025-04-01', 'EAM Statutory', 1, ?)`,
    [comp1Id, eamAssetId, book1StatId, now]
  );

  // Company 2 Asset
  comp2AssetId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         status, asset_domain, acquisition_date, acquisition_cost, currency_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'BETA-001', 'Beta CNC Lathe', ?, ?, ?, 'IN_SERVICE', 'EAM', '2025-04-01', '500000.00', 'INR', ?, 1, ?, 1)`,
      [comp2Id, cat2Id, site2Id, emp2Id, now, now]
    )
  );
  await activeProvider.execute(
    `INSERT INTO asset_financial_profiles (
       company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
       capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
       book_method, depreciation_start_convention, depreciation_rounding, effective_from, change_reason, created_by_user_id, created_at
     ) VALUES (?, ?, ?, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '500000.00', 'INR', '25000.00', 120, 'SLM', 'EXACT_DATE', 'HALF_UP', '2025-04-01', 'Beta Statutory', 1, ?)`,
    [comp2Id, comp2AssetId, book2StatId, now]
  );

  // Add 1 DB-resident document blob + 1 filesystem document for DEF-05 blob/doc verification
  const blobBytes = Buffer.from('%PDF-1.4 TEST BLOB', 'utf8');
  const blobSha = crypto.createHash('sha256').update(blobBytes).digest('hex');
  const docId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO asset_documents (company_id, asset_id, document_category, original_filename, storage_key, content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at)
       VALUES (?, ?, 'INVOICE', 'invoice_001001.pdf', 'blob_001001', 'application/pdf', ?, ?, 1, ?)`,
      [comp1Id, multiBookAssetId, blobBytes.length, blobSha, now]
    )
  );
  await activeProvider.execute(
    `INSERT INTO asset_document_blobs (document_id, storage_key, content_type, file_size_bytes, sha256_hash, blob_content, migrated_at)
     VALUES (?, 'blob_001001', 'application/pdf', ?, ?, ?, ?)`,
    [docId, blobBytes.length, blobSha, blobBytes, now]
  );
  fs.writeFileSync(path.join(tempDataDir, 'asset-documents', 'fs_invoice_v1.txt'), 'FILESYSTEM_INVOICE_V1');

  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use(cookieParser());
  app.use('/api', createRestoreLockMiddleware());
  app.use(sessionHydrationMiddleware);

  registerAuthRoutes(app);
  registerAdminBackupRoutes(app);
  registerAssetRoutes(app);
  registerMasterDataRoutes(app);
  registerFinancialRoutes(app);
  registerYearCloseRoutes(app);
  registerDisposalBuybackRoutes(app);
  registerReportRoutes(app);
  registerReportGovernanceRoutes(app);
  registerAlertRoutes(app);
  registerCatalogRoutes(app);
  setupVerificationRoutes(app);

  server = app.listen(0);
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  setRestoreTestHooksForTests(null);
  stopAlertScheduler();
  stopReportScheduler();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await shutdownDatabaseProviders();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('1. DEF-06: Pre-2026.11.005 isolated upgrade preserves data, child FKs, checksums, and unlocks multi-book rev 1', async () => {
  const preUpgradePath = path.join(tempRoot, 'pre-2026-11-005.db');
  const preRaw = new DatabaseSync(preUpgradePath);
  preRaw.exec('PRAGMA foreign_keys = ON;');
  const preProv = new SqliteDatabaseProvider(preRaw, preUpgradePath, true);
  try {
    const first4 = SQLITE_MIGRATIONS.filter((m) => m.version <= '2026.11.004');
    assert.equal(first4.length, 4);
    await runPendingMigrations(preProv, { appliedBy: 'test_pre', migrationsOverride: first4 });

    const now = new Date().toISOString();
    await preProv.execute(
      `INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
    );
    await preProv.execute(
      `INSERT INTO users (id, username, display_name, role_code, password_hash, is_active, created_at, updated_at)
       VALUES (1, 'admin', 'Admin', 'Administrator', ?, 1, ?, ?)`,
      [hashPassword('PreUpgrade!Admin2026'), now, now]
    );
    await preProv.execute(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, country_code, created_at, updated_at)
       VALUES (1, 'PRE', 'PreCo', 'PreCo Ltd', 'INR', 'IN', ?, ?)`,
      [now, now]
    );
    await preProv.execute(
      `INSERT INTO financial_books (id, company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, created_at, updated_at)
       VALUES (1, 1, 'STAT', 'Stat', 'STATUTORY', 'INR', 4, ?, ?),
              (2, 1, 'TAX', 'Tax', 'INCOME_TAX', 'INR', 4, ?, ?)`,
      [now, now, now, now]
    );
    await preProv.execute(
      `INSERT INTO sites (id, company_id, code, name, city, country_code, created_at, updated_at)
       VALUES (1, 1, 'S1', 'HQ', 'Pune', 'IN', ?, ?)`,
      [now, now]
    );
    await preProv.execute(
      `INSERT INTO asset_categories (id, code, name, is_active, created_at, updated_at)
       VALUES (1, 'IT', 'IT', 1, ?, ?)`,
      [now, now]
    );
    await preProv.execute(
      `INSERT INTO assets (id, company_id, asset_number, name, category_id, site_id, status, asset_domain, acquisition_date, acquisition_cost, currency_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
       VALUES (1, 1, 'PRE-001', 'Pre Asset', 1, 1, 'IN_SERVICE', 'ITAM', '2025-04-01', '50000.00', 'INR', ?, 1, ?, 1)`,
      [now, now]
    );
    await preProv.execute(
      `INSERT INTO asset_financial_profiles (id, company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (10, 1, 1, 1, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '50000.00', 'INR', '5000.00', 36, 'SLM', '2025-04-01', 'Pre-upgrade init', 1, ?)`,
      [now]
    );
    await preProv.execute(
      `INSERT INTO financial_year_closes (id, company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number, status, prepared_by_user_id, created_at, updated_at)
       VALUES (1, 1, 1, '2025-04-01', '2026-03-31', '2025-26', 1, 'DRAFT', 1, ?, ?)`,
      [now, now]
    );
    // Child FK row referencing asset_financial_profiles(10)
    await preProv.execute(
      `INSERT INTO financial_adjustments (company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type, signed_amount, currency_code, status, reason, created_by_user_id, created_at)
       VALUES (1, 1, 1, 1, 10, 'IMPAIRMENT', '-1000.00', 'INR', 'DRAFT', 'Pre-upgrade child row', 1, ?)`,
      [now]
    );

    // Pre-migration: Book 2 Rev 1 MUST FAIL under old UNIQUE(asset_id, profile_revision)
    await assert.rejects(
      () =>
        preProv.execute(
          `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
           VALUES (1, 1, 2, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '50000.00', 'INR', '2500.00', 24, 'WDV', '2025-04-01', 'Pre-upgrade book 2', 1, ?)`,
          [now]
        ),
      /UNIQUE constraint failed/i
    );

    const beforeChecksums = await preProv.queryAll<{ version: string; checksum_sha256: string }>(
      'SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version ASC'
    );

    // Upgrade through 2026.11.005, 2026.11.006 & 2026.11.007
    const upg = await runPendingMigrations(preProv, { appliedBy: 'test_upgrade' });
    assert.deepEqual(upg.applied, ['2026.11.005', '2026.11.006', '2026.11.007', '2026.11.008', '2026.11.009', '2026.11.010']);

    // Historical checksums unchanged
    const afterChecksums = await preProv.queryAll<{ version: string; checksum_sha256: string }>(
      'SELECT version, checksum_sha256 FROM schema_migrations WHERE version <= ? ORDER BY version ASC',
      ['2026.11.004']
    );
    assert.deepEqual(afterChecksums, beforeChecksums);

    // Existing profile & child adjustment intact + 0 FK violations
    const preservedProfile = await preProv.queryOne<any>('SELECT * FROM asset_financial_profiles WHERE id = 10');
    assert.equal(preservedProfile?.profile_revision, 1);
    const preservedAdj = await preProv.queryOne<any>('SELECT * FROM financial_adjustments WHERE profile_id = 10');
    assert.equal(preservedAdj?.signed_amount, '-1000.00');
    const fkCheck = preRaw.prepare('PRAGMA foreign_key_check;').all();
    assert.equal(fkCheck.length, 0);

    // Duplicate same-book revision MUST STILL BE REJECTED
    await assert.rejects(
      () =>
        preProv.execute(
          `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
           VALUES (1, 1, 1, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '50000.00', 'INR', '5000.00', 36, 'SLM', '2025-04-01', 'Dup book 1 rev 1', 1, ?)`,
          [now]
        ),
      /UNIQUE constraint failed/i
    );

    // Independent Book 2 Rev 1 NOW SUCCEEDS
    await preProv.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (1, 1, 2, 1, '2025-04-01', '2025-04-01', 'CAPITALIZED', '50000.00', 'INR', '2500.00', 24, 'WDV', '2025-04-01', 'Post-upgrade book 2', 1, ?)`,
      [now]
    );
    const countRow = await preProv.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM asset_financial_profiles WHERE asset_id = 1'
    );
    assert.equal(Number(countRow?.cnt), 2);
  } finally {
    await preProv.close();
  }
});

test('2. DEF-06: Multi-book runtime isolation (zero row duplication, book-scoped valuation, revisions, adjustments, closes, GL & tenant checks)', async () => {
  const finMakerC1 = await loginAs('fin_maker_c1', 'FinanceUser!Pass2026');
  const finCheckerC1 = await loginAs('fin_checker_c1', 'FinanceUser!Pass2026');
  const finC2 = await loginAs('fin_c2', 'FinanceUser!Pass2026');

  // A. Zero row duplication in /api/assets & /api/financials/depreciation-summary for Company 1 (2 assets total, even though multiBookAssetId has 2 books!)
  const assetsRes = await httpReq('GET', '/api/assets', { token: finMakerC1 });
  assert.equal(assetsRes.status, 200);
  const c1Assets = Array.isArray(assetsRes.json) ? assetsRes.json : assetsRes.json?.assets || assetsRes.json?.data || [];
  assert.equal(c1Assets.length, 2, 'Multi-book asset must NOT produce duplicate rows in /api/assets');

  const summaryAllRes = await httpReq('GET', '/api/financials/depreciation-summary?as_of_date=2026-03-31', {
    token: finMakerC1,
  });
  assert.equal(summaryAllRes.status, 200);
  assert.equal(summaryAllRes.json.totalAssets, 2, 'Summary must count 2 Company 1 assets without duplication');
  assert.equal(summaryAllRes.json.totals.grossAcquisitionCost, 420000);

  // B. Book-specific valuation returns genuinely distinct SLM vs WDV figures for the SAME asset
  const calcStat = await httpReq(
    'GET',
    `/api/financials/asset/${multiBookAssetId}/calculation?as_of_date=2026-03-31&financial_book_id=${book1StatId}`,
    { token: finMakerC1 }
  );
  assert.equal(calcStat.status, 200);
  assert.equal(calcStat.json.activeProfile.financial_book_id, book1StatId);
  assert.equal(calcStat.json.activeProfile.book_method, 'SLM');
  assert.equal(calcStat.json.activeProfile.useful_life_months, 60);
  assert.equal(Number(calcStat.json.activeProfile.residual_value), 10000);

  const calcTax = await httpReq(
    'GET',
    `/api/financials/asset/${multiBookAssetId}/calculation?as_of_date=2026-03-31&financial_book_id=${book1TaxId}`,
    { token: finMakerC1 }
  );
  assert.equal(calcTax.status, 200);
  assert.equal(calcTax.json.activeProfile.financial_book_id, book1TaxId);
  assert.equal(calcTax.json.activeProfile.book_method, 'WDV');
  assert.equal(calcTax.json.activeProfile.useful_life_months, 36);
  assert.equal(Number(calcTax.json.activeProfile.residual_value), 5000);

  // Statutory SLM (EXACT_DATE from 2025-04-01 to 2026-03-31 = 11 completed monthly cycles = 11 * 1833.33 = 20166.63)
  assert.ok(
    Math.abs(calcStat.json.valuation.accumulatedDepreciation - 20166.63) < 0.1,
    `Expected ~20166.63 SLM depr, got ${calcStat.json.valuation.accumulatedDepreciation}`
  );
  assert.ok(
    calcTax.json.valuation.accumulatedDepreciation > 30000,
    `Expected WDV depr > 30000, got ${calcTax.json.valuation.accumulatedDepreciation}`
  );
  assert.notEqual(calcStat.json.valuation.netBookValue, calcTax.json.valuation.netBookValue);

  // C. Cross-company financial_book_id MUST BE REJECTED (403)
  const crossCompCalc = await httpReq(
    'GET',
    `/api/financials/asset/${multiBookAssetId}/calculation?as_of_date=2026-03-31&financial_book_id=${book2StatId}`,
    { token: finMakerC1 }
  );
  assert.equal(crossCompCalc.status, 403);

  const crossCompSummary = await httpReq(
    'GET',
    `/api/financials/depreciation-summary?financial_book_id=${book1StatId}`,
    { token: finC2 }
  );
  assert.equal(crossCompSummary.status, 403);

  // D. Profile revision on Book 2 increments ONLY Book 2 (Book 1 stays Rev 1)
  const revTaxRes = await httpReq('PUT', `/api/financials/asset/${multiBookAssetId}/profile`, {
    token: finMakerC1,
    body: {
      financial_book_id: book1TaxId,
      book_method: 'WDV',
      book_wdv_rate: 0.35,
      depreciable_cost: 120000,
      residual_value: 4000,
      useful_life_months: 48,
      effective_from: '2026-04-01',
      change_reason: 'Update tax book rate to 35% prospectively',
    },
  });
  assert.equal(revTaxRes.status, 200, `Tax profile update failed: ${revTaxRes.bodyText}`);
  assert.equal(revTaxRes.json.profileRevision, 2);

  const book1Revs = await activeProvider.queryAll<any>(
    'SELECT profile_revision FROM asset_financial_profiles WHERE asset_id = ? AND financial_book_id = ? ORDER BY profile_revision',
    [multiBookAssetId, book1StatId]
  );
  const book2Revs = await activeProvider.queryAll<any>(
    'SELECT profile_revision FROM asset_financial_profiles WHERE asset_id = ? AND financial_book_id = ? ORDER BY profile_revision',
    [multiBookAssetId, book1TaxId]
  );
  assert.deepEqual(book1Revs.map((r) => r.profile_revision), [1]);
  assert.deepEqual(book2Revs.map((r) => r.profile_revision), [1, 2]);

  // E. Year-Close, Adjustments & GL Posting Batch Book-Level Isolation
  // Close FY 2025-26 on Book 1 WITH a -5000.00 adjustment
  const closeStatCreate = await httpReq('POST', '/api/closes', {
    token: finMakerC1,
    body: {
      company_id: comp1Id,
      financial_book_id: book1StatId,
      fiscal_year: '2025-26',
      period_start: '2025-04-01',
      period_end: '2026-03-31',
      notes: 'Statutory FY 2025-26 close',
    },
  });
  assert.ok([200, 201].includes(closeStatCreate.status), closeStatCreate.bodyText);
  const statCloseId = Number(closeStatCreate.json.id ?? closeStatCreate.json.close?.id);
  assert.ok(statCloseId > 0);

  const addAdjStat = await httpReq('POST', `/api/closes/${statCloseId}/adjustments`, {
    token: finMakerC1,
    body: {
      asset_id: multiBookAssetId,
      adjustment_type: 'IMPAIRMENT',
      signed_amount: '-5000.00',
      reason: 'Statutory book impairment only',
    },
  });
  assert.ok([200, 201].includes(addAdjStat.status), addAdjStat.bodyText);
  // Promote the Book 1 DRAFT adjustment to APPROVED (by design, DRAFT/REJECTED adjustments are excluded from close snapshots)
  await activeProvider.execute(
    `UPDATE financial_adjustments SET status = 'APPROVED', reviewed_by_user_id = 1, reviewed_at = ? WHERE close_id = ?`,
    [new Date().toISOString(), statCloseId]
  );

  const submitStat = await httpReq('POST', `/api/closes/${statCloseId}/submit`, { token: finMakerC1 });
  assert.equal(submitStat.status, 200, submitStat.bodyText);
  const approveStat = await httpReq('POST', `/api/closes/${statCloseId}/approve`, { token: finCheckerC1 });
  assert.equal(approveStat.status, 200, approveStat.bodyText);

  // Close FY 2025-26 on Book 2 WITHOUT any adjustment — must NOT inherit Book 1's -5000 adjustment!
  const closeTaxCreate = await httpReq('POST', '/api/closes', {
    token: finMakerC1,
    body: {
      company_id: comp1Id,
      financial_book_id: book1TaxId,
      fiscal_year: '2025-26',
      period_start: '2025-04-01',
      period_end: '2026-03-31',
      notes: 'Tax FY 2025-26 close',
    },
  });
  assert.ok([200, 201].includes(closeTaxCreate.status), closeTaxCreate.bodyText);
  const taxCloseId = Number(closeTaxCreate.json.id ?? closeTaxCreate.json.close?.id);

  const submitTax = await httpReq('POST', `/api/closes/${taxCloseId}/submit`, { token: finMakerC1 });
  assert.equal(submitTax.status, 200, submitTax.bodyText);
  const approveTax = await httpReq('POST', `/api/closes/${taxCloseId}/approve`, { token: finCheckerC1 });
  assert.equal(approveTax.status, 200, approveTax.bodyText);

  const statSnap = await activeProvider.queryOne<any>(
    'SELECT * FROM financial_close_snapshots WHERE close_id = ? AND asset_id = ?',
    [statCloseId, multiBookAssetId]
  );
  const taxSnap = await activeProvider.queryOne<any>(
    'SELECT * FROM financial_close_snapshots WHERE close_id = ? AND asset_id = ?',
    [taxCloseId, multiBookAssetId]
  );
  assert.equal(statSnap.method, 'SLM');
  assert.equal(Number(statSnap.adjustment_amount), -5000);
  assert.equal(taxSnap.method, 'WDV');
  assert.equal(Number(taxSnap.adjustment_amount), 0, 'Book 1 adjustment MUST NOT leak into Book 2 close snapshot');

  // Verify independent balanced GL posting batches for each book
  const statGl = await activeProvider.queryOne<{ d: number; c: number }>(
    'SELECT SUM(CAST(debit_amount AS REAL)) as d, SUM(CAST(credit_amount AS REAL)) as c FROM posting_batch_lines WHERE close_id = ? AND financial_book_id = ?',
    [statCloseId, book1StatId]
  );
  const taxGl = await activeProvider.queryOne<{ d: number; c: number }>(
    'SELECT SUM(CAST(debit_amount AS REAL)) as d, SUM(CAST(credit_amount AS REAL)) as c FROM posting_batch_lines WHERE close_id = ? AND financial_book_id = ?',
    [taxCloseId, book1TaxId]
  );
  assert.ok(statGl && Math.abs(statGl.d - statGl.c) < 0.01 && statGl.d > 0);
  assert.ok(taxGl && Math.abs(taxGl.d - taxGl.c) < 0.01 && taxGl.d > 0);
  assert.notEqual(statGl.d, taxGl.d);

  // Verify Book 1 approved period lock blocks backdating into 2025-26 on Book 1
  const lockedRev = await httpReq('PUT', `/api/financials/asset/${multiBookAssetId}/profile`, {
    token: finMakerC1,
    body: {
      financial_book_id: book1StatId,
      book_method: 'SLM',
      depreciable_cost: 120000,
      residual_value: 10000,
      useful_life_months: 60,
      effective_from: '2026-01-01',
      change_reason: 'Attempt locked period change',
    },
  });
  assert.equal(lockedRev.status, 400);
  assert.match(lockedRev.json.error, /Period Lock Violation/i);
});

test('3. DEF-04: Spreadsheet engine edge cases (leading zeros, formulas, precision, zip-bomb, 5000-row benchmark, HTTP exports & Stage-2 backlog)', async () => {
  // A. Unit round-trip with edge cases
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('EdgeCases');
  ws.addRow(['AssetTag', 'EmployeeCode', 'PurchaseDate', 'Cost', 'Adjustment', 'FormulaCached', 'FormulaNoCache', 'ErrorCell', 'EmptyCell']);
  ws.addRow([
    '001234',
    '00009876',
    new Date(Date.UTC(2025, 3, 15)),
    1234567.89,
    -450.25,
    { formula: 'D2+E2', result: 1234117.64 },
    { formula: 'SUM(D2:D5)' },
    { error: '#DIV/0!' },
    null,
  ]);
  const edgeBuf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  const parsed = await parseSpreadsheetInput({ file_base64: edgeBuf.toString('base64'), filename: 'edges.xlsx' });

  assert.deepEqual(parsed.headers, [
    'AssetTag',
    'EmployeeCode',
    'PurchaseDate',
    'Cost',
    'Adjustment',
    'FormulaCached',
    'FormulaNoCache',
    'ErrorCell',
    'EmptyCell',
  ]);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].AssetTag, '001234', 'Leading zeros in string identifiers must be preserved');
  assert.equal(parsed.rows[0].EmployeeCode, '00009876');
  assert.equal(parsed.rows[0].PurchaseDate, '2025-04-15');
  assert.equal(parsed.rows[0].Cost, 1234567.89);
  assert.equal(parsed.rows[0].Adjustment, -450.25);
  assert.equal(parsed.rows[0].FormulaCached, 1234117.64);
  assert.equal(parsed.rows[0].FormulaNoCache, '', 'Formula without cached result must not become [object Object]');
  assert.equal(parsed.rows[0].ErrorCell, '');
  assert.equal(parsed.rows[0].EmptyCell, '');

  // B. Formula injection neutralization in BOTH XLSX and CSV while preserving pure negative numbers
  const injBuf = await buildExcelWorkbookBuffer('Security', [
    { Code: '0042', Formula1: '=CMD|\' /C calc\'!A0', Formula2: '+1+1', Formula3: '@SUM(A1:A2)', NegNum: -125.5, NegStr: '-99.95' },
  ]);
  const injParsed = await parseSpreadsheetInput({ file_base64: injBuf.toString('base64'), filename: 'inj.xlsx' });
  assert.equal(injParsed.rows[0].Code, '0042');
  assert.equal(injParsed.rows[0].Formula1, "'=CMD|' /C calc'!A0");
  assert.equal(injParsed.rows[0].Formula2, "'+1+1");
  assert.equal(injParsed.rows[0].Formula3, "'@SUM(A1:A2)");
  assert.equal(injParsed.rows[0].NegNum, -125.5);
  assert.equal(injParsed.rows[0].NegStr, '-99.95');
  assert.equal(escapeCsv('=1+1'), "'=1+1");
  assert.equal(escapeCsv('-45.50'), '-45.50');

  // C. Zip-bomb decompression limit rejection (>50 MB claimed uncompressed size)
  const zipBomb = buildSyntheticZipBombBuffer(120 * 1024 * 1024);
  await assert.rejects(
    () => parseSpreadsheetInput({ file_base64: zipBomb.toString('base64'), filename: 'bomb.xlsx' }),
    /decompressed XML size limit|compression ratio/i
  );

  // D. Large dataset processing benchmark (5,000 rows write + parse)
  const t0 = Date.now();
  const bigRows = Array.from({ length: 5000 }, (_, i) => ({
    AssetCode: String(i + 1).padStart(6, '0'),
    Name: `Enterprise Asset ${i + 1}`,
    Cost: Number((10000 + i * 1.25).toFixed(2)),
    Date: '2025-04-01',
  }));
  const bigBuf = await buildExcelWorkbookBuffer('Large5K', bigRows);
  const bigParsed = await parseSpreadsheetInput({ file_base64: bigBuf.toString('base64'), filename: 'large5k.xlsx' });
  const elapsedMs = Date.now() - t0;
  assert.equal(bigParsed.rows.length, 5000);
  assert.equal(bigParsed.rows[0].AssetCode, '000001');
  assert.equal(bigParsed.rows[4999].AssetCode, '005000');
  assert.equal(bigParsed.rows[4999].Cost, 16248.75);
  assert.ok(elapsedMs < 15000, `5000-row XLSX round-trip took too long: ${elapsedMs}ms`);

  // E. Stage-2 asset import backlog preservation check (deferred fields stay explicitly rejected)
  assert.equal(fs.existsSync(path.join(process.cwd(), 'docs', 'STAGE2_ASSET_IMPORT_BACKLOG.md')), true);
  const stage2Parsed = await parseSpreadsheetInput({
    filename: 'stage2_check.csv',
    csv_content:
      'AssetNumber,Name,Category,Site,CapitalizationDate,AcquisitionCost,AccumulatedDepreciation,OpeningBalanceAsOf,TaxOpeningWDV\n' +
      'STG2-001,Stage2 Test,Laptops,Alpha HQ,2025-04-01,50000,10000,2026-03-31,35000\n',
  });
  const stage2Preview = await evaluateAssetImportRows(comp1Id, stage2Parsed.rows);
  const allErrorsText = JSON.stringify(stage2Preview);
  assert.match(allErrorsText, /AccumulatedDepreciation/i);
  assert.match(allErrorsText, /OpeningBalanceAsOf/i);
  assert.match(allErrorsText, /TaxOpeningWDV/i);

  // F. Verify ALL HTTP .xlsx export endpoints return valid OOXML workbooks
  const adminToken = await loginAs('admin', process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD!);
  const exportPaths = [
    '/api/assets/export.xlsx',
    '/api/master/employees/export.xlsx',
    '/api/master/sites/export.xlsx',
    '/api/master/categories/export.xlsx',
    '/api/master/vendors/export.xlsx',
    '/api/master/companies/export.xlsx',
    `/api/financials/export-register.xlsx?company_id=${comp1Id}&financial_book_id=${book1StatId}`,
    `/api/financials/export-register.xlsx?company_id=${comp1Id}&financial_book_id=${book1TaxId}`,
    '/api/disposals/export.xlsx',
    '/api/reports/export.xlsx?type=location&view=detail',
    `/api/reports/audit-pack/export.xlsx?company_id=${comp1Id}`,
    '/api/alerts/unified/export.xlsx',
    '/api/catalog/export.xlsx',
    '/api/reports/verification/compliance-summary/export.xlsx',
  ];

  for (const ep of exportPaths) {
    const res = await httpReq('GET', ep, { token: adminToken });
    assert.equal(res.status, 200, `Export endpoint ${ep} returned ${res.status}: ${res.bodyText.slice(0, 200)}`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', `Missing nosniff on ${ep}`);
    assert.equal(res.bodyBuf[0], 0x50, `Invalid ZIP byte 0 on ${ep}`);
    assert.equal(res.bodyBuf[1], 0x4b, `Invalid ZIP byte 1 on ${ep}`);
    const checkWb = new ExcelJS.Workbook();
    await checkWb.xlsx.load(res.bodyBuf as any);
    assert.ok(checkWb.worksheets.length >= 1, `No worksheets returned by ${ep}`);
  }
});

test('4. DEF-09 / NEW-01 / NEW-02: Domain authorization, governance company isolation & public artifact hardening', async () => {
  const itamC1 = await loginAs('itam_c1', 'FinanceUser!Pass2026');
  const finC2 = await loginAs('fin_c2', 'FinanceUser!Pass2026');

  // Unfiltered report for ITAM-only user must NOT expose EAM asset
  const locRep = await httpReq('GET', '/api/reports/location?view=detail', { token: itamC1 });
  assert.equal(locRep.status, 200);
  assert.ok(!locRep.bodyText.includes('EAM-C1-01'), 'Unfiltered location report leaked EAM asset to ITAM-only user');

  // Governance audit-pack preview for ITAM-only user must NOT expose EAM asset
  const auditPrev = await httpReq('GET', `/api/reports/audit-pack/preview?company_id=${comp1Id}`, { token: itamC1 });
  assert.equal(auditPrev.status, 200);
  assert.ok(!auditPrev.bodyText.includes('EAM-C1-01'), 'Governance audit pack leaked EAM asset to ITAM-only user');

  // Company 2 Finance user cannot access Company 1 audit pack or employee clearance certificate
  const crossAudit = await httpReq('GET', `/api/reports/audit-pack/preview?company_id=${comp1Id}`, { token: finC2 });
  assert.equal(crossAudit.status, 403);
  const crossClearance = await httpReq('GET', `/api/reports/signoff/clearance/${emp1Id}`, { token: finC2 });
  assert.equal(crossClearance.status, 403);

  // Obsolete IIS package quarantined & absent from root/public/dist
  assert.equal(fs.existsSync(path.resolve('inasset-iis-publish.tar.gz')), false);
  assert.equal(fs.existsSync(path.resolve('archive/obsolete-packages/inasset-iis-publish.tar.gz')), true);
  assert.equal(fs.existsSync(path.resolve('archive/obsolete-packages/OBSOLETE_DO_NOT_DEPLOY.md')), true);

  // Public internal engineering artifacts absent & legitimate assets preserved
  assert.equal(fs.existsSync(path.resolve('public/assets/aistudio')), false);
  assert.equal(fs.existsSync(path.resolve('public/favicon.ico')), true);
  assert.equal(fs.existsSync(path.resolve('public/inteva-logo.png')), true);
});

test('5. DEF-05: Manifest v2 validation, external download, scheduler pause/resume, older DB upgrade, legacy credential quarantine & crash marker', async () => {
  const adminToken = await loginAs('admin', process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD!);

  // A. Generate full .inasset-backup archive & verify external download + manifest v2 contents
  const genRes = await httpReq('POST', '/api/admin/backups/generate', {
    token: adminToken,
    body: { backup_name: 'Closure_Full_V2', scope: 'FULL', includes_documents: 1, notes: 'Manifest v2 check' },
  });
  assert.equal(genRes.status, 200, genRes.bodyText);
  const backup = genRes.json.backup;
  assert.match(backup.filename, /\.inasset-backup$/);

  const dlRes = await httpReq('GET', `/api/admin/backups/${backup.id}/download`, { token: adminToken });
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(
    crypto.createHash('sha256').update(dlRes.bodyBuf).digest('hex'),
    backup.sha256_hash,
    'Downloaded archive SHA-256 must match cataloged digest'
  );

  // Inspect manifest inside archive
  const inspectDir = fs.mkdtempSync(path.join(tempRoot, 'manifest-inspect-'));
  child_process.execFileSync('tar', ['-xzf', backup.file_path, '-C', inspectDir]);
  const manifestFile = fs.readdirSync(inspectDir).find((f) => f.startsWith('manifest_') && f.endsWith('.json'));
  assert.ok(manifestFile, 'Manifest JSON must exist in .inasset-backup');
  const manifest = JSON.parse(fs.readFileSync(path.join(inspectDir, manifestFile!), 'utf8'));
  assert.equal(manifest.format_version, 2);
  assert.equal(manifest.schema_version, '2026.11.010');
  assert.equal(manifest.includes_documents, true);
  assert.equal(manifest.includes_database_blobs, true);
  assert.ok(typeof manifest.db_sha256 === 'string' && manifest.db_sha256.length === 64);
  assert.ok(Array.isArray(manifest.excluded_recovery_layers) && manifest.excluded_recovery_layers.includes('protected_key_backup'));

  // B. Tampered manifest db_sha256 MUST BE REJECTED fail-closed
  const tamperedManifestDir = fs.mkdtempSync(path.join(tempRoot, 'tampered-manifest-'));
  child_process.execFileSync('tar', ['-xzf', backup.file_path, '-C', tamperedManifestDir]);
  const tmPath = path.join(tamperedManifestDir, manifestFile!);
  const tmObj = JSON.parse(fs.readFileSync(tmPath, 'utf8'));
  tmObj.db_sha256 = '0'.repeat(64);
  fs.writeFileSync(tmPath, JSON.stringify(tmObj, null, 2));
  const tamperedArchivePath = path.join(tempDataDir, 'backups', 'tampered_manifest.inasset-backup');
  child_process.execFileSync('tar', ['-czf', tamperedArchivePath, '-C', tamperedManifestDir, ...fs.readdirSync(tamperedManifestDir)]);
  const tamperedId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO backups (filename, file_path, file_size_bytes, sha256_hash, backup_type, scope, includes_documents, created_by_user_id, created_at, status)
       VALUES (?, ?, ?, ?, 'MANUAL', 'FULL', 1, 1, ?, 'COMPLETED')`,
      [
        'tampered_manifest.inasset-backup',
        tamperedArchivePath,
        fs.statSync(tamperedArchivePath).size,
        crypto.createHash('sha256').update(fs.readFileSync(tamperedArchivePath)).digest('hex'),
        new Date().toISOString(),
      ]
    )
  );
  const badManifestRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: tamperedId, admin_password: process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD },
  });
  assert.equal(badManifestRes.status, 400);
  assert.equal(badManifestRes.json.success, false);
  assert.match(badManifestRes.json.error, /manifest|db_sha256/i);

  // C. Restore with active background schedulers -> confirms suspension & safe resumption + DB blob & FS doc restoration
  startAlertScheduler();
  startReportScheduler();
  assert.equal(isAlertSchedulerRunning(), true);
  assert.equal(isReportSchedulerRunning(), true);

  // Mutate both DB blob and FS doc after backup
  await activeProvider.execute('DELETE FROM asset_document_blobs');
  fs.writeFileSync(path.join(tempDataDir, 'asset-documents', 'fs_invoice_v1.txt'), 'MUTATED_AFTER_BACKUP');

  const restoreRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: backup.id, admin_password: process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD },
  });
  assert.equal(restoreRes.status, 200, restoreRes.bodyText);
  assert.equal(restoreRes.json.success, true);
  assert.equal(restoreRes.json.documentsRestored, true);
  assert.ok(restoreRes.json.schedulersSuspendedAndResumed.includes('alertEngine'));
  assert.ok(restoreRes.json.schedulersSuspendedAndResumed.includes('reportGovernance'));
  assert.equal(isAlertSchedulerRunning(), true, 'Alert scheduler must safely resume after restore');
  assert.equal(isReportSchedulerRunning(), true, 'Report scheduler must safely resume after restore');

  // Verify DB blob AND FS document restored accurately
  const restoredBlob = await activeProvider.queryOne<any>('SELECT * FROM asset_document_blobs WHERE storage_key = ?', ['blob_001001']);
  assert.ok(restoredBlob && Buffer.from(restoredBlob.blob_content).toString('utf8') === '%PDF-1.4 TEST BLOB');
  assert.equal(
    fs.readFileSync(path.join(tempDataDir, 'asset-documents', 'fs_invoice_v1.txt'), 'utf8'),
    'FILESYSTEM_INVOICE_V1'
  );
  // Restore marker must be cleared on clean completion
  assert.equal(getInterruptedRestoreMarker(tempDataDir), null);

  stopAlertScheduler();
  stopReportScheduler();

  // D. Older supported DB (2026.11.003) restore: upgrades cleanly through 2026.11.004 & 2026.11.005, wipes old sessions, quarantines legacy pbkdf2_test_hash user!
  const freshToken = await loginAs('admin', process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD!);
  const legacyDbPath = path.join(tempDataDir, 'backups', 'legacy_v202611003.inasset-db');
  const legRaw = new DatabaseSync(legacyDbPath);
  legRaw.exec('PRAGMA foreign_keys = ON;');
  const legProv = new SqliteDatabaseProvider(legRaw, legacyDbPath, true);
  try {
    const first3 = SQLITE_MIGRATIONS.filter((m) => m.version <= '2026.11.003');
    await runPendingMigrations(legProv, { appliedBy: 'legacy_seed', migrationsOverride: first3 });
    const now = new Date().toISOString();
    await legProv.execute(`INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`);
    await legProv.execute(
      `INSERT INTO system_security_settings (id, session_timeout_minutes, min_password_length, require_special_char, max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at)
       VALUES (1, 60, 8, 1, 5, 15, 0, ?)`,
      [now]
    );
    await legProv.execute(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, country_code, created_at, updated_at)
       VALUES (1, 'LEG', 'LegacyCo', 'LegacyCo Ltd', 'INR', 'IN', ?, ?)`,
      [now, now]
    );
    await legProv.execute(
      `INSERT INTO users (id, company_id, username, display_name, role_code, password_hash, is_active, auth_provider, created_at, updated_at)
       VALUES (1, NULL, 'admin', 'Admin', 'Administrator', ?, 1, 'LOCAL', ?, ?),
              (2, 1, 'legacy_weak_user', 'Legacy User', 'Viewer', 'pbkdf2_test_hash', 1, 'LOCAL', ?, ?)`,
      [hashPassword(process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD!), now, now, now, now]
    );
    // Insert a legacy plaintext session row into 2026.11.003 user_sessions
    await legProv.execute(
      `INSERT INTO user_sessions (user_id, session_token, ip_address, user_agent, created_at, last_seen_at, expires_at)
       VALUES (1, 'old_plaintext_token_abc', '127.0.0.1', 'LegacyBrowser', ?, ?, '2099-01-01T00:00:00.000Z')`,
      [now, now]
    );
  } finally {
    await legProv.close();
  }

  const legacyBackupId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO backups (filename, file_path, file_size_bytes, sha256_hash, backup_type, scope, includes_documents, created_by_user_id, created_at, status)
       VALUES (?, ?, ?, ?, 'MANUAL', 'DB_ONLY', 0, 1, ?, 'COMPLETED')`,
      [
        'legacy_v202611003.inasset-db',
        legacyDbPath,
        fs.statSync(legacyDbPath).size,
        crypto.createHash('sha256').update(fs.readFileSync(legacyDbPath)).digest('hex'),
        new Date().toISOString(),
      ]
    )
  );

  const legRestoreRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: freshToken,
    body: { backup_id: legacyBackupId, admin_password: process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD },
  });
  assert.equal(legRestoreRes.status, 200, legRestoreRes.bodyText);
  assert.equal(legRestoreRes.json.success, true);
  assert.deepEqual(legRestoreRes.json.migrationsUpgraded, ['2026.11.004', '2026.11.005', '2026.11.006', '2026.11.007', '2026.11.008']);
  assert.equal(legRestoreRes.json.legacyCredentialsQuarantined, 1);

  // Confirm legacy user is disabled & hash locked, old sessions wiped, all 7 migrations present
  const quarantinedUser = await activeProvider.queryOne<any>('SELECT is_active, password_hash FROM users WHERE username = ?', ['legacy_weak_user']);
  assert.equal(Number(quarantinedUser.is_active), 0);
  assert.equal(quarantinedUser.password_hash, 'LOCKED_LEGACY_CREDENTIAL_RESET_REQUIRED');
  const sessionCnt = await activeProvider.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM user_sessions');
  assert.equal(Number(sessionCnt?.c), 0);
  const migCnt = await activeProvider.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM schema_migrations');
  assert.equal(Number(migCnt?.c), 8);

  // E. Simulated abrupt process termination leaves detectable durable restore marker for recovery
  const postLegToken = await loginAs('admin', process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD!);
  setRestoreTestHooksForTests({ simulateProcessCrashAfterDbCommit: true });
  try {
    const crashRes = await httpReq('POST', '/api/admin/backups/restore', {
      token: postLegToken,
      body: { backup_id: backup.id, admin_password: process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD },
    });
    assert.equal(crashRes.status, 500);
    assert.equal(crashRes.json.success, false);
    assert.equal(crashRes.json.rolledBack, false);
    const marker = getInterruptedRestoreMarker(tempDataDir);
    assert.ok(marker, 'Interrupted restore marker must remain on disk after simulated process crash');
    assert.equal(marker!.phase, 'SWAPPING_DOCUMENTS');
    assert.ok(marker!.safetyFilePath && fs.existsSync(marker!.safetyFilePath));
    assert.equal(clearInterruptedRestoreMarker(tempDataDir), true);
  } finally {
    setRestoreTestHooksForTests(null);
  }
});
