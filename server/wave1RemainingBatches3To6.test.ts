/**
 * Wave 1 Remaining Implementation — Batches 3, 4, 5 & 6 End-to-End Acceptance Suite
 *
 * Strictly isolated: runs against an ephemeral temp SQLite database inside os.tmpdir().
 * NEVER touches operational `data/inasset.db` or `data/secrets-vault.enc.json`.
 *
 * Covers:
 *  - Batch 3: Company-scoped Financial Book Management (CRUD, Set Primary, Activate/Deactivate,
 *             Delete Unused, Historical Record Protection 409 BOOK_IMMUTABLE_WITH_HISTORY,
 *             and Cross-Company Tenant Isolation 403).
 *  - Batch 4: Book-Specific Financial Workflows (Initial Rev 1 profile creation per book via
 *             POST /api/financials/asset/:id/profile, GET /api/financials/asset/:id/profiles,
 *             book-scoped depreciation summary, book-scoped CSV/XLSX register & schedule exports,
 *             independent book-scoped financial year closes, and book-scoped GL posting batches).
 *  - Batch 5: Multi-Book Disposal Accounting (GET /api/disposals/preview/:assetId across all books,
 *             fail-closed period-lock blocking if ANY affected book is locked, single physical
 *             asset_disposals event + atomic per-book asset_disposal_book_entries with distinct NBV,
 *             Gain/Loss & posting references, book-scoped disposal list/summary/exports, and
 *             GET /api/disposals/:id/book-entries).
 *  - Batch 6: DEF-16 Indian Income Tax Act Section 32 & Section 43(6)(c) block-of-assets opening
 *             WDV deterministic multi-year roll-forward, inclusive 180-day boundary verification
 *             (2024-10-03 = 180 days full rate vs 2024-10-04 = 179 days half rate), disposal
 *             moneys_payable reduction, and Section 50 Short-Term Capital Gain calculation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import ExcelJS from 'exceljs';
import type { IDatabaseProvider } from './database/types.ts';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave1-b36-'));
const tempDataDir = path.join(tempRoot, 'data');
fs.mkdirSync(tempDataDir, { recursive: true });

process.env.NODE_ENV = 'test';
process.env.INASSET_DATA_DIR = tempDataDir;
process.env.INASSET_DB_PATH = path.join(tempDataDir, 'wave1-batches3to6.db');
process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';
process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = 'Wave1Admin!Password2026';

const { initializeDatabaseProviderRegistry, shutdownDatabaseProviders } = await import(
  './database/providerRegistry.ts'
);
const { seedRequiredBaselineData } = await import('./database/providerBootstrap.ts');
const { hashPassword, sessionHydrationMiddleware } = await import('./middleware/authMiddleware.ts');
const { registerAuthRoutes } = await import('./routes/authRoutes.ts');
const { registerFinancialRoutes } = await import('./routes/financialRoutes.ts');
const { registerYearCloseRoutes } = await import('./routes/yearCloseRoutes.ts');
const { registerDisposalBuybackRoutes } = await import('./routes/disposalBuybackRoutes.ts');

let server: http.Server;
let baseUrl = '';
let activeProvider: IDatabaseProvider;

let comp1Id = 0;
let comp2Id = 0;
let site1Id = 0;
let site2Id = 0;
let catLaptopId = 0;
let catPlantId = 0;
let book1StatId = 0;
let book2StatId = 0;
let adminUserId = 0;

let adminToken = '';
let fin1MakerToken = '';
let fin1CheckerToken = '';
let itam1Token = '';
let fin2Token = '';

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
  assert.ok(res.json?.sessionToken, 'Expected sessionToken');
  return res.json.sessionToken;
}

test.before(async () => {
  const initialized = await initializeDatabaseProviderRegistry({
    sqliteDbPath: process.env.INASSET_DB_PATH!,
  });
  assert.ok(initialized, 'Expected SQLite provider to initialize');
  activeProvider = initialized;
  await seedRequiredBaselineData(activeProvider, {
    initialAdminPassword: process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD,
    seedStarterOrganization: false,
  });

  const now = new Date().toISOString();

  comp1Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, country_code, created_at, updated_at)
       VALUES ('C1', 'Vertex Systems', 'Vertex Systems Pvt Ltd', 'INR', 'IN', ?, ?)`,
      [now, now]
    )
  );
  comp2Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, country_code, created_at, updated_at)
       VALUES ('C2', 'Meridian Corp', 'Meridian Corp Ltd', 'INR', 'IN', ?, ?)`,
      [now, now]
    )
  );

  book1StatId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, is_primary, created_at, updated_at)
       VALUES (?, 'STAT', 'Vertex Statutory Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [comp1Id, now, now]
    )
  );
  book2StatId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, is_primary, created_at, updated_at)
       VALUES (?, 'STAT', 'Meridian Statutory Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [comp2Id, now, now]
    )
  );

  site1Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO sites (company_id, code, name, city, country_code, created_at, updated_at)
       VALUES (?, 'S1', 'Vertex Bengaluru', 'Bengaluru', 'IN', ?, ?)`,
      [comp1Id, now, now]
    )
  );
  site2Id = Number(
    await activeProvider.executeInsert(
      `INSERT INTO sites (company_id, code, name, city, country_code, created_at, updated_at)
       VALUES (?, 'S2', 'Meridian Mumbai', 'Mumbai', 'IN', ?, ?)`,
      [comp2Id, now, now]
    )
  );

  // Seed 40% Computers and 15% Plant & Machinery income_tax_blocks for DEF-16 testing
  const compBlockId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
       VALUES ('IT-40-COMP', 'Computers & Software (40%)', 0.4, 'IT Act Block III(5)', 1, ?)`,
      [now]
    )
  );
  const plantBlockId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
       VALUES ('IT-15-PM', 'Plant & Machinery General (15%)', 0.15, 'IT Act Block III(1)', 1, ?)`,
      [now]
    )
  );

  catLaptopId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO asset_categories (code, name, tax_block_id, is_active, created_at, updated_at)
       VALUES ('IT-COMP', 'Computers & Workstations', ?, 1, ?, ?)`,
      [compBlockId, now, now]
    )
  );
  catPlantId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO asset_categories (code, name, tax_block_id, is_active, created_at, updated_at)
       VALUES ('EAM-PM', 'Plant & Machinery', ?, 1, ?, ?)`,
      [plantBlockId, now, now]
    )
  );

  const pwHash = hashPassword('Wave1Test!Pass2026');
  for (const u of [
    { username: 'fin1_maker', name: 'Asha Maker', email: 'asha@vertex.example', companyId: comp1Id, roleCode: 'Finance' },
    { username: 'fin1_checker', name: 'Vikram Checker', email: 'vikram@vertex.example', companyId: comp1Id, roleCode: 'Finance' },
    { username: 'itam1_mgr', name: 'Neha ITAM', email: 'neha@vertex.example', companyId: comp1Id, roleCode: 'AssetManager' },
    { username: 'fin2_user', name: 'Rohan Meridian', email: 'rohan@meridian.example', companyId: comp2Id, roleCode: 'Finance' },
  ]) {
    await activeProvider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, email, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [u.companyId, u.username, u.name, u.email, pwHash, u.roleCode, now, now]
    );
  }
  const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
  const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
  await ensureEnterpriseRbacSeeded(activeProvider);
  clearAuthorizationCache();

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(sessionHydrationMiddleware);
  registerAuthRoutes(app);
  registerFinancialRoutes(app);
  registerYearCloseRoutes(app);
  registerDisposalBuybackRoutes(app);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  adminToken = await loginAs('admin', process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD!);
  const adminRow = await activeProvider.queryOne<{ id: number }>(`SELECT id FROM users WHERE username = 'admin'`);
  adminUserId = Number(adminRow?.id || 1);
  fin1MakerToken = await loginAs('fin1_maker', 'Wave1Test!Pass2026');
  fin1CheckerToken = await loginAs('fin1_checker', 'Wave1Test!Pass2026');
  itam1Token = await loginAs('itam1_mgr', 'Wave1Test!Pass2026');
  fin2Token = await loginAs('fin2_user', 'Wave1Test!Pass2026');
});

test.after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await shutdownDatabaseProviders();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// Shared state across ordered batch tests
let book1IfrsId = 0;
let multiBookAssetId = 0;

test('Batch 3: Financial Book Management CRUD, primary designation, historical protection & tenant isolation', async () => {
  // 1. List company-scoped books as Company 1 Finance
  const listRes = await httpReq('GET', '/api/financial-books?include_inactive=true', { token: fin1MakerToken });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.length, 1);
  assert.equal(listRes.json[0].id, book1StatId);
  assert.equal(listRes.json[0].is_primary, 1);

  // 2. Non-Finance role (ITAM_Manager) cannot create a financial book
  const deniedCreate = await httpReq('POST', '/api/financial-books', {
    token: itam1Token,
    body: { book_code: 'UNAUTH', book_name: 'Blocked Book', book_type: 'MANAGEMENT', currency_code: 'INR' },
  });
  assert.equal(deniedCreate.status, 403);

  // 3. Create secondary IFRS book in Company 1
  const createIfrs = await httpReq('POST', '/api/financial-books', {
    token: fin1MakerToken,
    body: {
      book_code: 'IFRS',
      book_name: 'Vertex IFRS Reporting Book',
      book_type: 'IFRS',
      currency_code: 'INR',
      financial_year_start_month: 4,
      description: 'Parallel IFRS depreciation ledger',
    },
  });
  assert.equal(createIfrs.status, 201, `Create IFRS failed: ${createIfrs.bodyText}`);
  book1IfrsId = Number(createIfrs.json.id);
  assert.ok(book1IfrsId > 0);
  assert.equal(createIfrs.json.book_code, 'IFRS');
  assert.equal(createIfrs.json.is_primary, 0);

  // 4. Duplicate book code within same company rejected with 409
  const dupRes = await httpReq('POST', '/api/financial-books', {
    token: fin1MakerToken,
    body: { book_code: 'ifrs', book_name: 'Duplicate IFRS', book_type: 'IFRS', currency_code: 'INR' },
  });
  assert.equal(dupRes.status, 409);

  // 5. Create temporary unused Management book, edit structural fields (allowed when unused), deactivate, and delete
  const createTmp = await httpReq('POST', '/api/financial-books', {
    token: fin1MakerToken,
    body: { book_code: 'MGMT_TMP', book_name: 'Temp Mgmt', book_type: 'MANAGEMENT', currency_code: 'INR', financial_year_start_month: 1 },
  });
  assert.equal(createTmp.status, 201);
  const tmpBookId = Number(createTmp.json.id);

  const editUnused = await httpReq('PUT', `/api/financial-books/${tmpBookId}`, {
    token: fin1MakerToken,
    body: { book_code: 'MGMT_V2', book_name: 'Temp Mgmt Renamed', book_type: 'CUSTOM', currency_code: 'INR', financial_year_start_month: 4, is_active: false },
  });
  assert.equal(editUnused.status, 200, `Edit unused failed: ${editUnused.bodyText}`);
  assert.equal(editUnused.json.book_code, 'MGMT_V2');
  assert.equal(editUnused.json.is_active, 0);

  const delUnused = await httpReq('DELETE', `/api/financial-books/${tmpBookId}`, { token: fin1MakerToken });
  assert.equal(delUnused.status, 200, `Delete unused failed: ${delUnused.bodyText}`);

  // 6. Primary book cannot be deleted or deactivated
  const delPrimary = await httpReq('DELETE', `/api/financial-books/${book1StatId}`, { token: fin1MakerToken });
  assert.equal(delPrimary.status, 409);

  // 7. Set primary switch & restore back to STAT
  const setPrimaryIfrs = await httpReq('POST', `/api/financial-books/${book1IfrsId}/set-primary`, { token: fin1MakerToken });
  assert.equal(setPrimaryIfrs.status, 200);
  const setPrimaryStat = await httpReq('POST', `/api/financial-books/${book1StatId}/set-primary`, { token: fin1MakerToken });
  assert.equal(setPrimaryStat.status, 200);

  // 8. Cross-company isolation: Company 2 Finance cannot edit, set-primary, or delete Company 1 books
  const crossEdit = await httpReq('PUT', `/api/financial-books/${book1IfrsId}`, {
    token: fin2Token,
    body: { book_name: 'Hijacked' },
  });
  assert.equal(crossEdit.status, 403);
  const crossDelete = await httpReq('DELETE', `/api/financial-books/${book1IfrsId}`, { token: fin2Token });
  assert.equal(crossDelete.status, 403);
});

test('Batch 4: Multi-book initial profile creation, book-scoped summaries, exports, closes & GL posting batches', async () => {
  const now = new Date().toISOString();
  // Create a fresh asset in Company 1 with NO profiles yet
  multiBookAssetId = Number(
    await activeProvider.executeInsert(
      `INSERT INTO assets (
         company_id, site_id, category_id, asset_number, asset_tag, name, asset_domain,
         capitalization_type, acquisition_date, acquisition_cost, currency_code, status, created_by_user_id, updated_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, 'VTX-MB-001', 'TAG-MB-001', 'High-End Workstation', 'ITAM',
         'CAPEX', '2024-04-01', '120000.00', 'INR', 'IN_USE', ?, ?, ?, ?)`,
      [comp1Id, site1Id, catLaptopId, adminUserId, adminUserId, now, now]
    )
  );

  // 1. Create initial Rev 1 profile in Primary STAT book (SLM, 60 months, residual 0)
  const profStat = await httpReq('POST', `/api/financials/asset/${multiBookAssetId}/profile`, {
    token: fin1MakerToken,
    body: {
      financial_book_id: book1StatId,
      capitalization_date: '2024-04-01',
      in_service_date: '2024-04-01',
      depreciable_cost: 120000,
      residual_value: 0,
      useful_life_months: 60,
      book_method: 'SLM',
      depreciation_start_convention: 'FULL_MONTH',
      change_reason: 'Statutory initial capitalization',
    },
  });
  assert.equal(profStat.status, 201, `STAT Rev 1 failed: ${profStat.bodyText}`);
  assert.equal(profStat.json.profile.profile_revision, 1);

  // 2. Create initial Rev 1 profile in Secondary IFRS book (WDV 40%, 36 months)
  const profIfrs = await httpReq('POST', `/api/financials/asset/${multiBookAssetId}/profile`, {
    token: fin1MakerToken,
    body: {
      financial_book_id: book1IfrsId,
      capitalization_date: '2024-04-01',
      in_service_date: '2024-04-01',
      depreciable_cost: 120000,
      residual_value: 0,
      useful_life_months: 36,
      book_method: 'WDV',
      book_wdv_rate: 0.4,
      depreciation_start_convention: 'FULL_MONTH',
      change_reason: 'IFRS initial capitalization',
    },
  });
  assert.equal(profIfrs.status, 201, `IFRS Rev 1 failed: ${profIfrs.bodyText}`);

  // 3. Duplicate initial Rev 1 creation in same book rejected with 409
  const dupProf = await httpReq('POST', `/api/financials/asset/${multiBookAssetId}/profile`, {
    token: fin1MakerToken,
    body: {
      financial_book_id: book1IfrsId,
      capitalization_date: '2024-04-01',
      depreciable_cost: 120000,
      residual_value: 0,
      useful_life_months: 36,
      book_method: 'WDV',
      book_wdv_rate: 0.4,
    },
  });
  assert.equal(dupProf.status, 409);

  // 4. Cross-company book rejected on profile creation
  const crossProf = await httpReq('POST', `/api/financials/asset/${multiBookAssetId}/profile`, {
    token: fin1MakerToken,
    body: {
      financial_book_id: book2StatId,
      capitalization_date: '2024-04-01',
      depreciable_cost: 120000,
      residual_value: 0,
      useful_life_months: 60,
      book_method: 'SLM',
    },
  });
  assert.equal(crossProf.status, 403);

  // 5. Historical record protection on book now that IFRS has a profile:
  //    Structural edit (book_type) must fail with 409 BOOK_IMMUTABLE_WITH_HISTORY;
  //    Descriptive edit (book_name / description) must still succeed; DELETE must fail with 409.
  const structEditBlocked = await httpReq('PUT', `/api/financial-books/${book1IfrsId}`, {
    token: fin1MakerToken,
    body: { book_type: 'US_GAAP' },
  });
  assert.equal(structEditBlocked.status, 409);
  assert.equal(structEditBlocked.json.code, 'BOOK_IMMUTABLE_WITH_HISTORY');

  const descEditAllowed = await httpReq('PUT', `/api/financial-books/${book1IfrsId}`, {
    token: fin1MakerToken,
    body: { book_name: 'Vertex IFRS Ledger (Updated)', description: 'Audited IFRS ledger' },
  });
  assert.equal(descEditAllowed.status, 200);
  assert.equal(descEditAllowed.json.book_name, 'Vertex IFRS Ledger (Updated)');

  const deleteWithHistory = await httpReq('DELETE', `/api/financial-books/${book1IfrsId}`, { token: fin1MakerToken });
  assert.equal(deleteWithHistory.status, 409);

  // 6. GET /api/financials/asset/:id/profiles shows both books populated
  const profilesRes = await httpReq('GET', `/api/financials/asset/${multiBookAssetId}/profiles`, {
    token: fin1MakerToken,
  });
  assert.equal(profilesRes.status, 200);
  assert.equal(profilesRes.json.books.length, 2);
  assert.equal(profilesRes.json.profiles.length, 2);
  const profileBookIds = new Set(profilesRes.json.profiles.map((p: any) => Number(p.financial_book_id)));
  assert.ok(profileBookIds.has(book1StatId) && profileBookIds.has(book1IfrsId));

  // 7. Book-scoped depreciation summary returns DISTINCT NBV/depreciation per book as of 2025-03-31
  const sumStat = await httpReq(
    'GET',
    `/api/financials/depreciation-summary?as_of_date=2025-03-31&financial_book_id=${book1StatId}`,
    { token: fin1MakerToken }
  );
  const sumIfrs = await httpReq(
    'GET',
    `/api/financials/depreciation-summary?as_of_date=2025-03-31&financial_book_id=${book1IfrsId}`,
    { token: fin1MakerToken }
  );
  assert.equal(sumStat.status, 200);
  assert.equal(sumIfrs.status, 200);
  assert.equal(sumStat.json.selectedBook?.book_code, 'STAT');
  assert.equal(sumIfrs.json.selectedBook?.book_code, 'IFRS');
  // SLM 60m on 120,000 for 12 months => dep 24,000, NBV 96,000
  assert.equal(sumStat.json.totals.accumulatedDepreciation, 24000);
  assert.equal(sumStat.json.totals.netBookValue, 96000);
  // WDV 40% on 120,000 for 12 months => higher depreciation than SLM
  assert.ok(
    sumIfrs.json.totals.accumulatedDepreciation > sumStat.json.totals.accumulatedDepreciation,
    `Expected IFRS WDV dep (${sumIfrs.json.totals.accumulatedDepreciation}) > STAT SLM dep (${sumStat.json.totals.accumulatedDepreciation})`
  );
  assert.notEqual(sumIfrs.json.totals.netBookValue, sumStat.json.totals.netBookValue);

  // 8. Book-scoped register exports (CSV + XLSX) and schedule export (.xlsx)
  const regCsvIfrs = await httpReq(
    'GET',
    `/api/financials/export-register.csv?as_of_date=2025-03-31&financial_book_id=${book1IfrsId}`,
    { token: fin1MakerToken }
  );
  assert.equal(regCsvIfrs.status, 200);
  assert.ok(regCsvIfrs.bodyText.includes('VTX-MB-001'));
  assert.ok(regCsvIfrs.bodyText.includes('WDV'));

  const regXlsxStat = await httpReq(
    'GET',
    `/api/financials/export-register.xlsx?as_of_date=2025-03-31&financial_book_id=${book1StatId}`,
    { token: fin1MakerToken }
  );
  assert.equal(regXlsxStat.status, 200);
  const wbReg = new ExcelJS.Workbook();
  await wbReg.xlsx.load(regXlsxStat.bodyBuf as any);
  assert.equal(wbReg.worksheets.length, 1);

  const schedXlsxIfrs = await httpReq(
    'GET',
    `/api/financials/export-schedule.xlsx?asset_id=${multiBookAssetId}&as_of_date=2025-03-31&financial_book_id=${book1IfrsId}`,
    { token: fin1MakerToken }
  );
  assert.equal(schedXlsxIfrs.status, 200);
  assert.ok(String(schedXlsxIfrs.headers['content-disposition'] || '').includes('_IFRS.xlsx'));

  // 9. Independent Financial Year Close for IFRS book ONLY (FY 2024-25) -> Submit -> Approve by second user
  const initClose = await httpReq('POST', '/api/closes', {
    token: fin1MakerToken,
    body: {
      company_id: comp1Id,
      financial_book_id: book1IfrsId,
      fiscal_year: '2024-25',
      period_start: '2024-04-01',
      period_end: '2025-03-31',
      notes: 'IFRS book FY 2024-25 close',
    },
  });
  assert.equal(initClose.status, 201, `Initiate IFRS close failed: ${initClose.bodyText}`);
  const ifrsCloseId = Number(initClose.json.id ?? initClose.json.close?.id);
  assert.ok(ifrsCloseId > 0, `Expected close id in response: ${initClose.bodyText}`);

  const submitClose = await httpReq('POST', `/api/closes/${ifrsCloseId}/submit`, {
    token: fin1MakerToken,
    body: { notes: 'Ready for approval' },
  });
  assert.equal(submitClose.status, 200, `Submit close failed: ${submitClose.bodyText}`);

  const approveClose = await httpReq('POST', `/api/closes/${ifrsCloseId}/approve`, {
    token: fin1CheckerToken,
    body: { approval_notes: 'IFRS close approved' },
  });
  assert.equal(approveClose.status, 200, `Approve close failed: ${approveClose.bodyText}`);

  // 10. Book-scoped close listing & GL posting batches
  const closesIfrs = await httpReq('GET', `/api/closes?financial_book_id=${book1IfrsId}`, { token: fin1MakerToken });
  const closesStat = await httpReq('GET', `/api/closes?financial_book_id=${book1StatId}`, { token: fin1MakerToken });
  assert.equal(closesIfrs.status, 200);
  assert.equal(closesStat.status, 200);
  assert.equal(closesIfrs.json.length, 1);
  assert.equal(closesStat.json.length, 0);

  const batchesIfrs = await httpReq('GET', `/api/financials/posting-batches?financial_book_id=${book1IfrsId}`, {
    token: fin1MakerToken,
  });
  const batchesStat = await httpReq('GET', `/api/financials/posting-batches?financial_book_id=${book1StatId}`, {
    token: fin1MakerToken,
  });
  assert.equal(batchesIfrs.status, 200);
  assert.equal(batchesStat.status, 200);
  assert.equal(batchesIfrs.json.batches.length, 1);
  assert.equal(batchesIfrs.json.batches[0].book_code, 'IFRS');
  assert.equal(batchesIfrs.json.summary.isBalanced, true);
  assert.equal(batchesStat.json.batches.length, 0);

  // Cross-company posting batch request must be rejected
  const crossBatch = await httpReq('GET', `/api/financials/posting-batches?financial_book_id=${book1IfrsId}`, {
    token: fin2Token,
  });
  assert.equal(crossBatch.status, 403);
});

test('Batch 5: Multi-book disposal preview, cross-book period-lock blocking, atomic per-book entries & book-scoped exports', async () => {
  // 1. Preview disposal on 2025-03-15 (inside APPROVED IFRS FY 2024-25 close, while STAT is OPEN)
  const lockedPreview = await httpReq(
    'GET',
    `/api/disposals/preview/${multiBookAssetId}?disposal_date=2025-03-15&sale_proceeds=80000&disposal_expenses=2000`,
    { token: fin1MakerToken }
  );
  assert.equal(lockedPreview.status, 200, `Preview failed: ${lockedPreview.bodyText}`);
  assert.equal(lockedPreview.json.books.length, 2);
  assert.equal(lockedPreview.json.any_book_locked, true, 'Expected any_book_locked=true because IFRS is closed');
  const statPrev = lockedPreview.json.books.find((b: any) => b.book_code === 'STAT');
  const ifrsPrev = lockedPreview.json.books.find((b: any) => b.book_code === 'IFRS');
  assert.equal(statPrev.period_locked, false);
  assert.equal(ifrsPrev.period_locked, true);

  // 2. Attempting to execute disposal on 2025-03-15 must FAIL CLOSED even though primary STAT book is open
  const blockedDisposal = await httpReq('POST', '/api/disposals', {
    token: fin1MakerToken,
    body: {
      asset_id: multiBookAssetId,
      disposal_type: 'SALE',
      disposal_date: '2025-03-15',
      sale_proceeds: 80000,
      disposal_expenses: 2000,
      buyer_name: 'Acme Resale',
      reason: 'Hardware refresh',
    },
  });
  assert.ok(
    blockedDisposal.status === 400 || blockedDisposal.status === 409,
    `Expected period-lock failure status 400/409, got ${blockedDisposal.status}: ${blockedDisposal.bodyText}`
  );
  assert.match(blockedDisposal.bodyText, /Period Lock|APPROVED|IFRS/i);

  // 3. Preview & execute disposal on 2025-06-15 (open across BOTH STAT and IFRS books)
  const openPreview = await httpReq(
    'GET',
    `/api/disposals/preview/${multiBookAssetId}?disposal_date=2025-06-15&sale_proceeds=75000&disposal_expenses=1000`,
    { token: fin1MakerToken }
  );
  assert.equal(openPreview.status, 200);
  assert.equal(openPreview.json.any_book_locked, false);
  const statOpenPrev = openPreview.json.books.find((b: any) => b.book_code === 'STAT');
  const ifrsOpenPrev = openPreview.json.books.find((b: any) => b.book_code === 'IFRS');
  assert.notEqual(
    statOpenPrev.net_book_value,
    ifrsOpenPrev.net_book_value,
    'Expected distinct NBV between STAT (SLM) and IFRS (WDV)'
  );
  assert.notEqual(statOpenPrev.profit_loss_amount, ifrsOpenPrev.profit_loss_amount);

  const execDisposal = await httpReq('POST', '/api/disposals', {
    token: fin1MakerToken,
    body: {
      asset_id: multiBookAssetId,
      disposal_type: 'SALE',
      disposal_date: '2025-06-15',
      sale_proceeds: 75000,
      disposal_expenses: 1000,
      buyer_name: 'Acme Resale',
      reason: 'Planned workstation upgrade',
    },
  });
  assert.equal(execDisposal.status, 201, `Execute disposal failed: ${execDisposal.bodyText}`);
  const disposalId = Number(execDisposal.json.id ?? execDisposal.json.disposal?.id);
  assert.ok(disposalId > 0, `Expected disposalId in response: ${execDisposal.bodyText}`);

  // 4. Verify single physical event in asset_disposals and 2 distinct book entries in asset_disposal_book_entries
  const physCount = await activeProvider.queryOne<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM asset_disposals WHERE asset_id = ?',
    [multiBookAssetId]
  );
  assert.equal(Number(physCount?.cnt), 1);

  const entriesRes = await httpReq('GET', `/api/disposals/${disposalId}/book-entries`, { token: fin1MakerToken });
  assert.equal(entriesRes.status, 200);
  assert.equal(entriesRes.json.entries.length, 2);
  const statEntry = entriesRes.json.entries.find((e: any) => e.book_code === 'STAT');
  const ifrsEntry = entriesRes.json.entries.find((e: any) => e.book_code === 'IFRS');
  assert.ok(statEntry && ifrsEntry);
  assert.ok(String(statEntry.posting_reference).endsWith('-STAT'));
  assert.ok(String(ifrsEntry.posting_reference).endsWith('-IFRS'));
  assert.equal(Number(statEntry.net_book_value), statOpenPrev.net_book_value);
  assert.equal(Number(ifrsEntry.net_book_value), ifrsOpenPrev.net_book_value);
  assert.equal(Number(statEntry.profit_loss_amount), statOpenPrev.profit_loss_amount);
  assert.equal(Number(ifrsEntry.profit_loss_amount), ifrsOpenPrev.profit_loss_amount);

  // 5. Book-scoped disposal register overlays selected book values & summary
  const listStat = await httpReq('GET', `/api/disposals?financial_book_id=${book1StatId}`, { token: fin1MakerToken });
  const listIfrs = await httpReq('GET', `/api/disposals?financial_book_id=${book1IfrsId}`, { token: fin1MakerToken });
  assert.equal(listStat.status, 200);
  assert.equal(listIfrs.status, 200);
  assert.equal(listStat.json.disposals.length, 1);
  assert.equal(listIfrs.json.disposals.length, 1);
  assert.equal(Number(listStat.json.disposals[0].net_book_value), statOpenPrev.net_book_value);
  assert.equal(Number(listIfrs.json.disposals[0].net_book_value), ifrsOpenPrev.net_book_value);
  assert.equal(listIfrs.json.disposals[0].selected_book_code, 'IFRS');
  assert.equal(listIfrs.json.summary.totalProfitLoss, ifrsOpenPrev.profit_loss_amount);

  // 6. Book-scoped disposal Excel export includes Financial Book Code & IFRS values
  const dispXlsx = await httpReq('GET', `/api/disposals/export.xlsx?financial_book_id=${book1IfrsId}`, {
    token: fin1MakerToken,
  });
  assert.equal(dispXlsx.status, 200);
  const wbDisp = new ExcelJS.Workbook();
  await wbDisp.xlsx.load(dispXlsx.bodyBuf as any);
  const sheet = wbDisp.worksheets[0];
  const headerRow = sheet.getRow(1).values as any[];
  assert.ok(headerRow.includes('Financial Book Code'));
  assert.ok(headerRow.includes('Book Posting Reference'));
  const dataRow = sheet.getRow(2).values as any[];
  assert.ok(dataRow.includes('IFRS'));
});

test('Batch 6 (DEF-16): Indian Income Tax Act Section 32 & 43(6)(c) opening WDV roll-forward, 180-day boundary & Section 50 STCG', async () => {
  const now = new Date().toISOString();

  // Seed clean assets inside Company 2 (Meridian) so Company 1's earlier test assets don't mix into math
  async function seedComp2Asset(params: {
    assetNumber: string;
    name: string;
    categoryId: number;
    cost: number;
    putToUseDate: string;
  }) {
    const assetId = Number(
      await activeProvider.executeInsert(
        `INSERT INTO assets (
           company_id, site_id, category_id, asset_number, asset_tag, name, asset_domain,
           capitalization_type, acquisition_date, acquisition_cost, currency_code, status, created_by_user_id, updated_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'ITAM', 'CAPEX', ?, ?, 'INR', 'IN_USE', ?, ?, ?, ?)`,
        [
          comp2Id,
          site2Id,
          params.categoryId,
          params.assetNumber,
          `TAG-${params.assetNumber}`,
          params.name,
          params.putToUseDate,
          params.cost.toFixed(2),
          adminUserId,
          adminUserId,
          now,
          now,
        ]
      )
    );
    await activeProvider.executeInsert(
      `INSERT INTO asset_financial_profiles (
         company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
         capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
         book_method, depreciation_start_convention, depreciation_rounding, effective_from, change_reason, created_by_user_id, created_at
       ) VALUES (?, ?, ?, 1, ?, ?, 'CAPITALIZED', ?, 'INR', '0.00', 60, 'SLM', 'FULL_MONTH', 'PER_PERIOD', ?, 'Seed tax test', ?, ?)`,
      [
        comp2Id,
        assetId,
        book2StatId,
        params.putToUseDate,
        params.putToUseDate,
        params.cost.toFixed(2),
        `${params.putToUseDate.slice(0, 7)}-01`,
        adminUserId,
        now,
      ]
    );
    return assetId;
  }

  // 40% Computers Block:
  // A1: Acquired FY 2023-24 on 2023-05-01 (>=180 days), cost 100,000
  //     FY 2023-24 Tax Depr = 40% of 100,000 = 40,000 -> FY 2024-25 Opening WDV MUST be 60,000 (NOT 100,000!)
  await seedComp2Asset({
    assetNumber: 'TAX-COMP-1',
    name: 'Prior FY Server',
    categoryId: catLaptopId,
    cost: 100000,
    putToUseDate: '2023-05-01',
  });

  // A2: Acquired FY 2024-25 on 2024-10-03 -> inclusive days to 2025-03-31 = 29 (Oct) + 30 + 31 + 31 + 28 + 31 = 180 days!
  //     Must receive FULL 40% rate (additions_gt_180)
  await seedComp2Asset({
    assetNumber: 'TAX-COMP-180',
    name: 'Exact 180-Day Boundary Server',
    categoryId: catLaptopId,
    cost: 50000,
    putToUseDate: '2024-10-03',
  });

  // A3: Acquired FY 2024-25 on 2024-10-04 -> inclusive days to 2025-03-31 = 179 days!
  //     Must receive HALF 20% rate (additions_lt_180)
  await seedComp2Asset({
    assetNumber: 'TAX-COMP-179',
    name: '179-Day Half-Rate Laptop',
    categoryId: catLaptopId,
    cost: 40000,
    putToUseDate: '2024-10-04',
  });

  // 15% Plant & Machinery Block (for disposal moneys_payable & Section 50 STCG check):
  // P1: Acquired FY 2023-24 on 2023-04-10, cost 100,000 -> FY 2023-24 dep 15,000 -> FY 2024-25 Opening WDV = 85,000
  // P2: Acquired FY 2024-25 on 2024-05-01, cost 20,000 (active so block stays alive)
  // Dispose P1 in FY 2024-25 for sale_proceeds = 130,000 (> 85,000 + 20,000 = 105,000) -> STCG Sec 50 = 25,000; Tax Depr = 0; Closing WDV = 0!
  const p1Id = await seedComp2Asset({
    assetNumber: 'TAX-PM-1',
    name: 'Lathe Machine',
    categoryId: catPlantId,
    cost: 100000,
    putToUseDate: '2023-04-10',
  });
  await seedComp2Asset({
    assetNumber: 'TAX-PM-2',
    name: 'Drill Press',
    categoryId: catPlantId,
    cost: 20000,
    putToUseDate: '2024-05-01',
  });

  // Dispose P1 on 2024-12-15 for 130,000 via API
  const dispP1 = await httpReq('POST', '/api/disposals', {
    token: fin2Token,
    body: {
      asset_id: p1Id,
      disposal_type: 'SALE',
      disposal_date: '2024-12-15',
      sale_proceeds: 130000,
      disposal_expenses: 0,
      buyer_name: 'Industrial Buyer',
      reason: 'Sold above block WDV',
    },
  });
  assert.equal(dispP1.status, 201, `Disposal of P1 failed: ${dispP1.bodyText}`);

  // Query FY 2024-25 Income Tax Schedule (as_of_date = 2025-03-31) as Company 2 Finance
  const taxRes = await httpReq('GET', '/api/financials/tax-depreciation?as_of_date=2025-03-31', {
    token: fin2Token,
  });
  assert.equal(taxRes.status, 200, `Tax depreciation failed: ${taxRes.bodyText}`);
  assert.equal(taxRes.json.fiscalYear, '2024-25');
  assert.match(taxRes.json.methodologyNote, /Section 32|Section 43\(6\)\(c\)/i);

  const comp40Block = taxRes.json.blocks.find((b: any) => Number(b.statutory_rate) >= 0.39);
  assert.ok(comp40Block, 'Expected 40% Computers block');
  // Opening WDV must be rolled-forward 60,000 (100,000 - 40%), NOT historical cost 100,000
  assert.equal(comp40Block.opening_wdv, 60000);
  // 2024-10-03 (180 days) -> additions_gt_180 = 50,000; 2024-10-04 (179 days) -> additions_lt_180 = 40,000
  assert.equal(comp40Block.additions_gt_180, 50000);
  assert.equal(comp40Block.additions_lt_180, 40000);
  // Tax Depr = (60,000 + 50,000) * 40% + 40,000 * 20% = 44,000 + 8,000 = 52,000
  assert.equal(comp40Block.total_tax_depreciation, 52000);
  // Closing Tax WDV = 60,000 + 50,000 + 40,000 - 52,000 = 98,000
  assert.equal(comp40Block.closing_tax_wdv, 98000);

  // Verify exact per-asset boundary metadata
  const row180 = comp40Block.assets.find((a: any) => a.asset_number === 'TAX-COMP-180');
  const row179 = comp40Block.assets.find((a: any) => a.asset_number === 'TAX-COMP-179');
  assert.equal(row180.days_in_service_fy, 180);
  assert.equal(row180.half_year_rule_applied, false);
  assert.equal(row179.days_in_service_fy, 179);
  assert.equal(row179.half_year_rule_applied, true);

  // Verify 15% Plant & Machinery Block with disposal moneys_payable & Section 50 STCG
  const pm15Block = taxRes.json.blocks.find(
    (b: any) => Number(b.statutory_rate) >= 0.14 && Number(b.statutory_rate) <= 0.16
  );
  assert.ok(pm15Block, 'Expected 15% Plant & Machinery block');
  assert.equal(pm15Block.opening_wdv, 85000);
  assert.equal(pm15Block.additions_gt_180, 20000);
  assert.equal(pm15Block.disposals_moneys_payable, 130000);
  assert.equal(pm15Block.short_term_capital_gain_sec50, 25000);
  assert.equal(pm15Block.total_tax_depreciation, 0);
  assert.equal(pm15Block.closing_tax_wdv, 0);
});
