import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { roundToMinor } from './depreciationEngine.ts';
import { createIsolatedLegacyFinancialFixture } from './testFixtures/legacyFinancialFixture.ts';

process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (!Object.is(actual, expected)) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

async function loginAs(baseUrl: string, username: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = (await res.json()) as any;
  assert(res.ok && data.sessionToken, `Login failed for ${username}: ${JSON.stringify(data)}`);
  return String(data.sessionToken);
}

async function fetchJsonAuth(
  baseUrl: string,
  urlPath: string,
  token: string,
  init?: RequestInit
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, data };
}

export async function runStage2A3cCloseIntegrityTests(): Promise<void> {
  const fixture = await createIsolatedLegacyFinancialFixture('inasset-2a3c-');
  const tmpDb = new DatabaseSync(fixture.dbPath);
  const zenithMakerId = fixture.userIds.zenith_maker;
  const testAssetIds: Record<string, number> = {};

  try {
    const now = '2026-01-01T00:00:00Z';

    const catRow = tmpDb.prepare('SELECT id FROM asset_categories ORDER BY id ASC LIMIT 1').get() as any;
    const clsRow = tmpDb.prepare('SELECT id FROM asset_classes ORDER BY id ASC LIMIT 1').get() as any;
    const siteRow = tmpDb.prepare('SELECT id FROM sites WHERE company_id = 2 ORDER BY id ASC LIMIT 1').get() as any;
    const deptRow = tmpDb.prepare('SELECT id FROM departments WHERE company_id = 2 ORDER BY id ASC LIMIT 1').get() as any;

    const insertAsset = tmpDb.prepare(`
      INSERT INTO assets (
        company_id, asset_number, name, category_id, asset_class_id, site_id, department_id,
        acquisition_date, acquisition_cost, currency_code, capitalization_type, ownership_type, status,
        created_at, created_by_user_id, updated_at, updated_by_user_id
      ) VALUES (2, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', ?, 1, ?, 1)
    `);
    const insertProfile = tmpDb.prepare(`
      INSERT INTO asset_financial_profiles (
        company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
        capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
        book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
      ) VALUES (2, ?, 1, ?, ?, ?, 'CAPITALIZED', ?, 'INR', ?, ?, ?, ?, ?, ?, 'PER_PERIOD', ?, ?, 1, ?, 1, ?)
    `);

    // Helper to create asset + initial profile revision 1
    const createTestAsset = (spec: {
      key: string;
      num: string;
      name: string;
      capDate: string;
      acqCost: number;
      depCost: number;
      residual: number;
      lifeMonths: number;
      method: 'SLM' | 'WDV';
      wdvRate?: number | null;
      convention: string;
    }) => {
      const aRes = insertAsset.run(
        spec.num,
        spec.name,
        catRow.id,
        clsRow.id,
        siteRow.id,
        deptRow?.id ?? null,
        spec.capDate,
        spec.acqCost.toFixed(2),
        now,
        now
      );
      const aid = Number(aRes.lastInsertRowid);
      testAssetIds[spec.key] = aid;
      const effFrom = `${spec.capDate.slice(0, 7)}-01`;
      const pRes = insertProfile.run(
        aid,
        1,
        spec.capDate,
        spec.capDate,
        spec.depCost.toFixed(2),
        spec.residual.toFixed(2),
        spec.lifeMonths,
        spec.method,
        spec.wdvRate ?? null,
        spec.wdvRate ? 'ANNUAL' : null,
        spec.convention,
        effFrom,
        'Initial baseline profile',
        now,
        now
      );
      return { aid, pid: Number(pRes.lastInsertRowid) };
    };

    // Asset S1: Single-profile, distinct acquisition_cost (120000) vs depreciable_cost (100000)
    createTestAsset({
      key: 'S1',
      num: 'ZEN-0001',
      name: 'Single Profile Distinct Cost Server',
      capDate: '2024-04-01',
      acqCost: 120000,
      depCost: 100000,
      residual: 0,
      lifeMonths: 60,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });

    // Asset M1: Multi-revision with Rev 2 effective on 2025-04-01 (1st day of FY25-26) + Future Rev 3 on 2026-04-01
    const m1 = createTestAsset({
      key: 'M1',
      num: 'ZEN-0002',
      name: 'FY Boundary & Future Revision Asset',
      capDate: '2024-04-01',
      acqCost: 120000,
      depCost: 120000,
      residual: 0,
      lifeMonths: 60,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });
    const m1Rev2Res = insertProfile.run(
      m1.aid,
      2,
      '2024-04-01',
      '2024-04-01',
      '120000.00',
      '0.00',
      72,
      'WDV',
      0.4,
      'ANNUAL',
      'FULL_MONTH',
      '2025-04-01',
      'Switch to WDV effective Day 1 of FY 2025-26',
      now,
      now
    );
    const m1Rev2Id = Number(m1Rev2Res.lastInsertRowid);
    insertProfile.run(
      m1.aid,
      3,
      '2024-04-01',
      '2024-04-01',
      '120000.00',
      '0.00',
      84,
      'SLM',
      null,
      null,
      'FULL_MONTH',
      '2026-04-01',
      'Future Rev 3 effective FY 2026-27 (excluded from FY 2024-25 & FY 2025-26)',
      now,
      now
    );

    // Asset M2: Mid-year revision on 2025-10-01
    const m2 = createTestAsset({
      key: 'M2',
      num: 'ZEN-0003',
      name: 'Mid-Year Revision Asset',
      capDate: '2024-04-01',
      acqCost: 100000,
      depCost: 100000,
      residual: 4000,
      lifeMonths: 60,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });
    const m2Rev2Res = insertProfile.run(
      m2.aid,
      2,
      '2024-04-01',
      '2024-04-01',
      '100000.00',
      '4000.00',
      60,
      'WDV',
      0.4,
      'ANNUAL',
      'FULL_MONTH',
      '2025-10-01',
      'Mid-year FY 2025-26 switch to WDV',
      now,
      now
    );
    const m2Rev2Id = Number(m2Rev2Res.lastInsertRowid);

    // Asset C1: Acquired & capitalized mid-year in FY 2024-25 (2024-07-15)
    createTestAsset({
      key: 'C1',
      num: 'ZEN-0004',
      name: 'Mid-FY25 Capitalized Asset',
      capDate: '2024-07-15',
      acqCost: 150000,
      depCost: 150000,
      residual: 6000,
      lifeMonths: 48,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });

    // Asset C2: Acquired & capitalized in FY 2025-26 (2025-07-01) -> MUST BE EXCLUDED from FY 2024-25!
    createTestAsset({
      key: 'C2',
      num: 'ZEN-0005',
      name: 'FY26 Acquired Asset',
      capDate: '2025-07-01',
      acqCost: 80000,
      depCost: 80000,
      residual: 8000,
      lifeMonths: 36,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });

    // Asset D1: Active in FY 2024-25, disposed mid-year in FY 2025-26 (2025-09-20), excluded in FY 2026-27
    createTestAsset({
      key: 'D1',
      num: 'ZEN-0006',
      name: 'Mid-FY26 Disposed Asset',
      capDate: '2024-04-01',
      acqCost: 120000,
      depCost: 120000,
      residual: 0,
      lifeMonths: 60,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });

    // Asset A1: Asset with APPROVED (-2500), DRAFT (+5000), and REJECTED (+4000) adjustments in FY 2024-25
    const a1 = createTestAsset({
      key: 'A1',
      num: 'ZEN-0007',
      name: 'Adjusted Valuation Asset',
      capDate: '2024-04-01',
      acqCost: 100000,
      depCost: 100000,
      residual: 0,
      lifeMonths: 50,
      method: 'SLM',
      convention: 'FULL_MONTH',
    });

    // Store profile IDs for assertions via tmpDb
    (testAssetIds as any)._m1Rev1 = m1.pid;
    (testAssetIds as any)._m1Rev2 = m1Rev2Id;
    (testAssetIds as any)._m2Rev2 = m2Rev2Id;
    (testAssetIds as any)._a1Rev1 = a1.pid;
  } finally {
    tmpDb.close();
  }

  let server: http.Server | null = null;

  try {
    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const makerCo2Token = await loginAs(baseUrl, 'zenith_maker', fixture.passwords.zenith_maker);
    const adminToken = await loginAs(baseUrl, 'admin', fixture.passwords.admin);
    const makerCo1Token = await loginAs(baseUrl, 'finance_maker', fixture.passwords.finance_maker);
    const checkerCo1Token = await loginAs(baseUrl, 'finance_checker', fixture.passwords.finance_checker);

    const dbCheck = new DatabaseSync(fixture.dbPath);

    try {
      // Capture Company 1 seeded APPROVED FY 2024-25 snapshots BEFORE any tests
      const co1Close1SnapsBefore = dbCheck
        .prepare('SELECT * FROM financial_close_snapshots WHERE close_id = 1 ORDER BY id ASC')
        .all();

      // =======================================================================
      // 1. FIRST FINANCIAL-YEAR CLOSE (FY 2024-25) ON COMPANY 2 (No prev close)
      // =======================================================================
      const create24 = await fetchJsonAuth(baseUrl, '/api/closes', makerCo2Token, {
        method: 'POST',
        body: JSON.stringify({ company_id: 2, fiscal_year: '2024-25', notes: 'Company 2 first close' }),
      });
      assertEqual(create24.status, 201, `Create FY 2024-25 close: ${JSON.stringify(create24.data)}`);
      const close24Id = Number(create24.data.id);

      // Add adjustments on FY 2024-25 for A1: 1 APPROVED (-2500), 1 DRAFT (+5000), 1 REJECTED (+4000)
      const a1Rev1Id = (testAssetIds as any)._a1Rev1;
      dbCheck
        .prepare(
          `INSERT INTO financial_adjustments
             (company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type, signed_amount, currency_code, status, reason, created_by_user_id, created_at)
           VALUES
             (2, 1, ?, ?, ?, 'IMPAIRMENT', '-2500.00', 'INR', 'APPROVED', 'Approved FY25 impairment', ?, '2025-03-31T00:00:00Z'),
             (2, 1, ?, ?, ?, 'REVALUATION', '5000.00', 'INR', 'DRAFT', 'Draft excluded', ?, '2025-03-31T00:00:00Z'),
             (2, 1, ?, ?, ?, 'REVALUATION', '4000.00', 'INR', 'REJECTED', 'Rejected excluded', ?, '2025-03-31T00:00:00Z')`
        )
        .run(
          close24Id,
          testAssetIds.A1,
          a1Rev1Id,
          zenithMakerId,
          close24Id,
          testAssetIds.A1,
          a1Rev1Id,
          zenithMakerId,
          close24Id,
          testAssetIds.A1,
          a1Rev1Id,
          zenithMakerId
        );

      const submit24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}/submit`, makerCo2Token, {
        method: 'POST',
      });
      assertEqual(submit24.status, 200, 'Submit FY 2024-25 close');

      // Maker self-approval blocked
      const selfApprove24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}/approve`, makerCo2Token, {
        method: 'POST',
      });
      assertEqual(selfApprove24.status, 403, 'Maker cannot approve own close');

      // Test 14: Failed approval transaction rollback (using isolated DB trigger visible to server connection)
      dbCheck.exec(`
        CREATE TRIGGER fail_posting_line_once
        BEFORE INSERT ON posting_batch_lines
        BEGIN
          SELECT RAISE(ABORT, 'Simulated GL posting line failure');
        END;
      `);
      const failedApprove24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}/approve`, adminToken, {
        method: 'POST',
      });
      dbCheck.exec('DROP TRIGGER IF EXISTS fail_posting_line_once;');
      assertEqual(failedApprove24.status, 500, 'Simulated GL failure returns HTTP 500');

      const close24AfterFail = dbCheck.prepare('SELECT * FROM financial_year_closes WHERE id = ?').get(close24Id) as any;
      assertEqual(close24AfterFail.status, 'SUBMITTED', 'Close status rolled back to SUBMITTED on failure');
      assertEqual(close24AfterFail.approved_by_user_id, null, 'approved_by_user_id rolled back to null');
      assertEqual(
        (dbCheck.prepare('SELECT COUNT(*) as c FROM financial_close_snapshots WHERE close_id = ?').get(close24Id) as any).c,
        0,
        'Zero snapshots committed after failed approval rollback'
      );
      assertEqual(
        (dbCheck.prepare('SELECT COUNT(*) as c FROM posting_batches WHERE close_id = ?').get(close24Id) as any).c,
        0,
        'Zero posting batches committed after failed approval rollback'
      );
      assertEqual(
        (dbCheck.prepare('SELECT COUNT(*) as c FROM posting_batch_lines WHERE close_id = ?').get(close24Id) as any).c,
        0,
        'Zero posting batch lines committed after failed approval rollback'
      );
      console.log('[PASS] Test 14: Failed approval transaction rollback verified');

      // Now approve FY 2024-25 cleanly
      const approve24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}/approve`, adminToken, {
        method: 'POST',
      });
      assertEqual(approve24.status, 200, `Approve FY 2024-25 close: ${JSON.stringify(approve24.data)}`);
      assertEqual(approve24.data.snapshotsCreated, 6, 'FY 2024-25 excludes FY26 asset C2 (6 assets snapshotted)');

      // Test 13: Duplicate approval request protection
      const dupApprove24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}/approve`, adminToken, {
        method: 'POST',
      });
      assertEqual(dupApprove24.status, 400, 'Duplicate approval request rejected (400)');
      assertEqual(
        (dbCheck.prepare('SELECT COUNT(*) as c FROM posting_batches WHERE close_id = ?').get(close24Id) as any).c,
        1,
        'Duplicate approval creates no extra posting batch'
      );
      console.log('[PASS] Test 13: Duplicate approval request protection verified');

      const detail24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}`, adminToken);
      assertEqual(detail24.status, 200, 'GET /api/closes/:id for FY 2024-25');
      const snaps24 = detail24.data.snapshots as any[];

      // Verify C2 (capDate 2025-07-01) excluded from FY 2024-25
      assert(!snaps24.some((s) => Number(s.asset_id) === testAssetIds.C2), 'Asset C2 excluded from FY 2024-25');

      // Verify S1: distinct acquisition_cost (120000) vs opening_cost/depreciable_cost (100000), SLM 1666.67/mo * 12 = 20000.04
      const s1Snap24 = snaps24.find((s) => Number(s.asset_id) === testAssetIds.S1)!;
      const s1Calc24 = await fetchJsonAuth(
        baseUrl,
        `/api/financials/asset/${testAssetIds.S1}/calculation?as_of_date=2025-03-31`,
        adminToken
      );
      assertEqual(Number(s1Snap24.acquisition_cost), 120000, 'S1 acquisition_cost preserved separately');
      assertEqual(Number(s1Snap24.opening_cost), 100000, 'S1 opening_cost uses depreciable_cost');
      assertEqual(Number(s1Snap24.opening_nbv), 100000, 'S1 FY25 opening NBV = 100000');
      assertEqual(Number(s1Snap24.period_depreciation), s1Calc24.data.valuation.accumulatedDepreciation, 'S1 FY25 dep matches /calculation');
      assertEqual(Number(s1Snap24.period_depreciation), 20000.04, 'S1 FY25 period depreciation = 20000.04');
      assertEqual(Number(s1Snap24.closing_nbv), s1Calc24.data.valuation.netBookValue, 'S1 FY25 closing NBV matches /calculation');
      assertEqual(Number(s1Snap24.closing_nbv), 79999.96, 'S1 FY25 closing NBV = 79999.96');

      // Verify M1: FY25 uses Rev 1 (SLM, 24000/yr) and excludes Rev 2 (2025-04-01) & future Rev 3 (2026-04-01)
      const m1Snap24 = snaps24.find((s) => Number(s.asset_id) === testAssetIds.M1)!;
      assertEqual(Number(m1Snap24.profile_id), (testAssetIds as any)._m1Rev1, 'M1 FY25 uses Rev 1');
      assertEqual(m1Snap24.method, 'SLM', 'M1 FY25 method is SLM');
      assertEqual(Number(m1Snap24.period_depreciation), 24000, 'M1 FY25 dep = 24000');
      assertEqual(Number(m1Snap24.closing_nbv), 96000, 'M1 FY25 closing NBV = 96000');

      // Verify C1 (capDate 2024-07-15, FULL_MONTH, 9 mos in FY25 = 9 * 3000 = 27000)
      const c1Snap24 = snaps24.find((s) => Number(s.asset_id) === testAssetIds.C1)!;
      assertEqual(Number(c1Snap24.opening_nbv), 150000, 'C1 mid-FY25 capitalized opening NBV = 150000');
      assertEqual(Number(c1Snap24.period_depreciation), 27000, 'C1 mid-FY25 9 months dep = 27000');
      assertEqual(Number(c1Snap24.closing_nbv), 123000, 'C1 FY25 closing NBV = 123000');

      // Verify A1: APPROVED -2500 included once, DRAFT/REJECTED excluded
      const a1Snap24 = snaps24.find((s) => Number(s.asset_id) === testAssetIds.A1)!;
      assertEqual(Number(a1Snap24.period_depreciation), 24000, 'A1 FY25 dep = 24000 (100000 / 50 * 12)');
      assertEqual(Number(a1Snap24.adjustment_amount), -2500, 'A1 FY25 adjustment = -2500 (DRAFT/REJECTED excluded)');
      assertEqual(Number(a1Snap24.closing_nbv), 73500, 'A1 FY25 closing NBV = 100000 - 24000 - 2500 = 73500');

      // Verify Snapshot Totals & GL Reconciliation
      assertEqual(detail24.data.reconciliation.isBalanced, true, 'FY25 GL batch matches snapshot totals');
      const sumDep24 = roundToMinor(snaps24.reduce((s, r) => s + Number(r.period_depreciation), 0));
      assertEqual(detail24.data.reconciliation.totalPeriodDepreciation, sumDep24, 'FY25 snapshot dep total exact');
      assertEqual(detail24.data.reconciliation.totalGlDebit, sumDep24, 'FY25 GL Debit === sum(period_depreciation)');
      assertEqual(detail24.data.reconciliation.totalGlCredit, sumDep24, 'FY25 GL Credit === sum(period_depreciation)');
      console.log('[PASS] Tests 1, 3, 6, 8, 9, 11, 12 (FY 2024-25 first close verified)');

      // =======================================================================
      // 2. REOPENING FY 2024-25 & APPROVING REVISION 2 (Test 15)
      // =======================================================================
      const reopen24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}/reopen`, adminToken, {
        method: 'POST',
      });
      assertEqual(reopen24.status, 200, 'Reopen FY 2024-25 Rev 1 succeeds');
      const close24Rev2Id = Number(reopen24.data.newCloseId);

      // Rev 1 close is REOPENED, its batch REVERSED, its snapshots 100% preserved
      const rev1DetailAfterReopen = await fetchJsonAuth(baseUrl, `/api/closes/${close24Id}`, adminToken);
      assertEqual(rev1DetailAfterReopen.data.close.status, 'REOPENED', 'Rev 1 status is REOPENED');
      assertEqual(rev1DetailAfterReopen.data.batches[0].status, 'REVERSED', 'Rev 1 GL batch marked REVERSED');
      assertEqual(
        JSON.stringify(rev1DetailAfterReopen.data.snapshots),
        JSON.stringify(snaps24),
        'Rev 1 historical snapshots 100% preserved after reopen'
      );

      // Submit & approve Rev 2 (admin prepared Rev 2 via reopen, so zenith_maker approves Rev 2!)
      const sub24Rev2 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Rev2Id}/submit`, adminToken, {
        method: 'POST',
      });
      assertEqual(sub24Rev2.status, 200, 'Submit FY 2024-25 Rev 2');
      const app24Rev2 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Rev2Id}/approve`, makerCo2Token, {
        method: 'POST',
      });
      assertEqual(app24Rev2.status, 200, 'Approve FY 2024-25 Rev 2');

      const rev2Detail24 = await fetchJsonAuth(baseUrl, `/api/closes/${close24Rev2Id}`, adminToken);
      assertEqual(rev2Detail24.data.batches[0].batch_number, 'PB-2024-25-002', 'Rev 2 batch number PB-2024-25-002');
      assertEqual(rev2Detail24.data.batches[0].status, 'RECORDED', 'Rev 2 batch RECORDED');
      assertEqual(rev2Detail24.data.reconciliation.isBalanced, true, 'Rev 2 GL balanced');
      console.log('[PASS] Test 15: Reopening & subsequent Rev 2 approval preserve historical audit & snapshot integrity');

      // =======================================================================
      // 3. DISPOSE D1 DURING FY 2025-26 & RUN SUBSEQUENT CLOSE (FY 2025-26)
      // =======================================================================
      const dispD1 = await fetchJsonAuth(baseUrl, '/api/disposals', adminToken, {
        method: 'POST',
        body: JSON.stringify({
          asset_id: testAssetIds.D1,
          disposal_type: 'SALE',
          disposal_date: '2025-09-20',
          sale_proceeds: 50000,
          disposal_expenses: 0,
          buyer_or_vendor_name: 'Zenith Buyer',
          reason: 'Mid-year disposal during FY 2025-26',
        }),
      });
      assertEqual(dispD1.status, 201, `Dispose D1 on 2025-09-20: ${JSON.stringify(dispD1.data)}`);
      // Apr..Sep 2025 = 6 months * 2000 + 24000 FY25 = 36000 accDep, 84000 NBV at disposal
      assertEqual(dispD1.data.accumulatedDepreciation, 36000, 'D1 disposal accDep cutoff = 36000');

      const create25 = await fetchJsonAuth(baseUrl, '/api/closes', makerCo2Token, {
        method: 'POST',
        body: JSON.stringify({ company_id: 2, fiscal_year: '2025-26', notes: 'Company 2 FY26 subsequent close' }),
      });
      assertEqual(create25.status, 201, 'Create FY 2025-26 close');
      const close25Id = Number(create25.data.id);

      // Add a new APPROVED adjustment (-1000) to A1 in FY 2025-26
      dbCheck
        .prepare(
          `INSERT INTO financial_adjustments
             (company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type, signed_amount, currency_code, status, reason, created_by_user_id, created_at)
           VALUES
             (2, 1, ?, ?, ?, 'AUDIT_CORRECTION', '-1000.00', 'INR', 'APPROVED', 'FY26 approved audit adjustment', ?, '2026-03-31T00:00:00Z')`
        )
        .run(close25Id, testAssetIds.A1, a1Rev1Id, zenithMakerId);

      assertEqual(
        (await fetchJsonAuth(baseUrl, `/api/closes/${close25Id}/submit`, makerCo2Token, { method: 'POST' })).status,
        200,
        'Submit FY 2025-26 close'
      );
      const approve25 = await fetchJsonAuth(baseUrl, `/api/closes/${close25Id}/approve`, adminToken, {
        method: 'POST',
      });
      assertEqual(approve25.status, 200, `Approve FY 2025-26 close: ${JSON.stringify(approve25.data)}`);
      assertEqual(approve25.data.snapshotsCreated, 7, 'FY 2025-26 includes C2 + active + mid-year disposed D1 (7 assets)');

      const detail25 = await fetchJsonAuth(baseUrl, `/api/closes/${close25Id}`, adminToken);
      const snaps25 = detail25.data.snapshots as any[];
      const snaps24Rev2 = rev2Detail24.data.snapshots as any[];

      // Test 2 & 5: M1 carries forward FY25 closing NBV (96000) as FY26 opening NBV, activates Rev 2 (2025-04-01) WDV, excludes Rev 3 (2026-04-01)
      const m1Snap24R2 = snaps24Rev2.find((s) => Number(s.asset_id) === testAssetIds.M1)!;
      const m1Snap25 = snaps25.find((s) => Number(s.asset_id) === testAssetIds.M1)!;
      assertEqual(Number(m1Snap25.opening_nbv), Number(m1Snap24R2.closing_nbv), 'M1 FY26 opening_nbv === FY25 closing_nbv');
      assertEqual(Number(m1Snap25.profile_id), (testAssetIds as any)._m1Rev2, 'M1 FY26 uses Rev 2 effective 2025-04-01');
      assertEqual(m1Snap25.method, 'WDV', 'M1 FY26 method transitions to WDV on day 1');
      // Compare M1 FY26 snapshot directly with isolated server /calculation (segmented valuationService)
      const m1Calc26 = await fetchJsonAuth(
        baseUrl,
        `/api/financials/asset/${testAssetIds.M1}/calculation?as_of_date=2026-03-31`,
        adminToken
      );
      assertEqual(Number(m1Snap25.accumulated_depreciation), m1Calc26.data.valuation.accumulatedDepreciation, 'M1 FY26 accDep matches valuationService');
      assertEqual(Number(m1Snap25.closing_nbv), m1Calc26.data.valuation.netBookValue, 'M1 FY26 closing NBV matches valuationService');

      // Test 4: M2 mid-year revision (2025-10-01) SLM -> WDV matches segmented engine
      const m2Snap24 = snaps24Rev2.find((s) => Number(s.asset_id) === testAssetIds.M2)!;
      const m2Snap25 = snaps25.find((s) => Number(s.asset_id) === testAssetIds.M2)!;
      assertEqual(Number(m2Snap25.opening_nbv), Number(m2Snap24.closing_nbv), 'M2 FY26 opening_nbv carried forward');
      assertEqual(Number(m2Snap25.profile_id), (testAssetIds as any)._m2Rev2, 'M2 FY26 snapshot uses Rev 2 effective 2025-10-01');
      const m2Calc26 = await fetchJsonAuth(
        baseUrl,
        `/api/financials/asset/${testAssetIds.M2}/calculation?as_of_date=2026-03-31`,
        adminToken
      );
      assertEqual(Number(m2Snap25.accumulated_depreciation), m2Calc26.data.valuation.accumulatedDepreciation, 'M2 FY26 accDep matches segmented valuation');
      assertEqual(Number(m2Snap25.closing_nbv), m2Calc26.data.valuation.netBookValue, 'M2 FY26 closing NBV matches segmented valuation');

      // Test 6: C2 (capDate 2025-07-01, 36 mos SLM, depCost 80000, res 8000 => 2000/mo * 9 mos = 18000) included in FY26
      const c2Snap25 = snaps25.find((s) => Number(s.asset_id) === testAssetIds.C2)!;
      assertEqual(Number(c2Snap25.opening_nbv), 80000, 'C2 FY26 opening NBV = 80000');
      assertEqual(Number(c2Snap25.period_depreciation), 18000, 'C2 FY26 9 months depreciation = 18000');
      assertEqual(Number(c2Snap25.closing_nbv), 62000, 'C2 FY26 closing NBV = 62000');

      // Test 7: D1 disposed on 2025-09-20 -> opening_nbv 96000, 6 mos dep 12000, accDep 36000, closing_nbv 0
      const d1Snap24 = snaps24Rev2.find((s) => Number(s.asset_id) === testAssetIds.D1)!;
      const d1Snap25 = snaps25.find((s) => Number(s.asset_id) === testAssetIds.D1)!;
      assertEqual(Number(d1Snap25.opening_nbv), Number(d1Snap24.closing_nbv), 'D1 FY26 opening_nbv = 96000');
      assertEqual(Number(d1Snap25.period_depreciation), 12000, 'D1 FY26 partial-year depreciation to 2025-09-20 = 12000');
      assertEqual(Number(d1Snap25.accumulated_depreciation), 36000, 'D1 FY26 accDep = 36000');
      assertEqual(Number(d1Snap25.closing_nbv), 0, 'D1 FY26 closing NBV = 0 after disposal');

      // Test 8: A1 carries forward FY25 adjusted NBV (73500), applies only FY26 adjustment (-1000), NO double count!
      const a1Snap25 = snaps25.find((s) => Number(s.asset_id) === testAssetIds.A1)!;
      assertEqual(Number(a1Snap25.opening_nbv), 73500, 'A1 FY26 opening_nbv carries forward FY25 adjusted NBV 73500');
      assertEqual(Number(a1Snap25.period_depreciation), 24000, 'A1 FY26 period_depreciation = 24000');
      assertEqual(Number(a1Snap25.adjustment_amount), -1000, 'A1 FY26 adjustment_amount = -1000 (FY25 -2500 NOT double-counted)');
      assertEqual(Number(a1Snap25.accumulated_depreciation), 48000, 'A1 FY26 accumulated_depreciation = 48000');
      assertEqual(Number(a1Snap25.closing_nbv), 48500, 'A1 FY26 closing_nbv = 73500 - 24000 - 1000 = 48500');

      // GL reconciliation for FY 2025-26
      assertEqual(detail25.data.reconciliation.isBalanced, true, 'FY26 GL batch balanced & matches snapshot depreciation');
      const d1GlLines = (detail25.data.postingLines as any[]).filter((l) => Number(l.asset_id) === testAssetIds.D1);
      assertEqual(d1GlLines.length, 2, 'D1 has 2 GL lines (Dr/Cr) for partial-year 12000');
      assertEqual(Number(d1GlLines[0].debit_amount), 12000, 'D1 GL debit matches snapshot partial-year dep 12000');

      // Ensure FY 2024-25 Rev 2 snapshots were NEVER mutated when FY 2025-26 was approved
      const rev2Detail24After = await fetchJsonAuth(baseUrl, `/api/closes/${close24Rev2Id}`, adminToken);
      assertEqual(
        JSON.stringify(rev2Detail24After.data.snapshots),
        JSON.stringify(snaps24Rev2),
        'FY 2024-25 Rev 2 snapshots remain completely immutable after FY 2025-26 close'
      );
      console.log('[PASS] Tests 2, 4, 5, 7, 8, 10 (FY 2025-26 roll-forward, boundaries, disposals, adjustments verified)');

      // Verify FY 2026-27 excludes prior-FY disposed asset D1 and activates M1 Rev 3 (2026-04-01)
      const create26 = await fetchJsonAuth(baseUrl, '/api/closes', makerCo2Token, {
        method: 'POST',
        body: JSON.stringify({ company_id: 2, fiscal_year: '2026-27', notes: 'FY27 close' }),
      });
      assertEqual(create26.status, 201, 'Create FY 2026-27 close');
      const close26Id = Number(create26.data.id);
      await fetchJsonAuth(baseUrl, `/api/closes/${close26Id}/submit`, makerCo2Token, { method: 'POST' });
      const approve26 = await fetchJsonAuth(baseUrl, `/api/closes/${close26Id}/approve`, adminToken, { method: 'POST' });
      assertEqual(approve26.status, 200, 'Approve FY 2026-27 close');
      assertEqual(approve26.data.snapshotsCreated, 6, 'FY 2026-27 excludes prior-period disposed D1 (6 assets)');
      const detail26 = await fetchJsonAuth(baseUrl, `/api/closes/${close26Id}`, adminToken);
      assert(!detail26.data.snapshots.some((s: any) => Number(s.asset_id) === testAssetIds.D1), 'D1 excluded in FY27');
      const m1Snap26 = detail26.data.snapshots.find((s: any) => Number(s.asset_id) === testAssetIds.M1)!;
      assertEqual(m1Snap26.method, 'SLM', 'M1 FY27 activates Rev 3 (SLM effective 2026-04-01)');

      // =======================================================================
      // 4. COMPANY 1 EXISTING WORKFLOW: CLOSE close_id = 2 (FY 2025-26)
      //    Independently establish eligible Company 1 asset population (core + EAM),
      //    verify tenant isolation, duplicate prevention, idempotency, Asset 5 roll-forward,
      //    Asset 12 zero-charge, and close_id = 1 immutability!
      // =======================================================================
      const co1CloseMeta = dbCheck
        .prepare('SELECT id, company_id, financial_book_id, period_start, period_end FROM financial_year_closes WHERE id = 2')
        .get() as any;
      assert(co1CloseMeta && Number(co1CloseMeta.company_id) === 1, 'Company 1 close_id=2 metadata exists');

      // Independently compute the eligible Company 1 asset set for FY 2025-26:
      //  - Owned by company_id = 1
      //  - Has at least one financial profile on close's financial_book_id with MIN(capitalization_date) <= period_end
      //  - Not disposed prior to period_start (disposals inside or after the period remain included)
      const eligibleCo1Rows = dbCheck
        .prepare(
          `SELECT a.id, a.asset_number
           FROM assets a
           WHERE a.company_id = ?
             AND EXISTS (
               SELECT 1 FROM asset_financial_profiles p
               WHERE p.asset_id = a.id
                 AND COALESCE(p.financial_book_id, ?) = ?
                 AND substr(p.capitalization_date, 1, 10) <= ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM asset_disposals d
               WHERE d.asset_id = a.id
                 AND COALESCE(d.status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
                 AND substr(d.disposal_date, 1, 10) < ?
             )
           ORDER BY a.id ASC`
        )
        .all(
          Number(co1CloseMeta.company_id),
          Number(co1CloseMeta.financial_book_id),
          Number(co1CloseMeta.financial_book_id),
          String(co1CloseMeta.period_end).slice(0, 10),
          String(co1CloseMeta.period_start).slice(0, 10)
        ) as Array<{ id: number; asset_number: string }>;
      const expectedCo1EligibleIds = eligibleCo1Rows.map((r) => Number(r.id));
      assert(expectedCo1EligibleIds.length >= 13, 'Company 1 has at least the 13 core seeded eligible assets');

      const subCo1 = await fetchJsonAuth(baseUrl, '/api/closes/2/submit', makerCo1Token, { method: 'POST' });
      assertEqual(subCo1.status, 200, 'Submit Company 1 DRAFT close_id=2');
      const appCo1 = await fetchJsonAuth(baseUrl, '/api/closes/2/approve', checkerCo1Token, { method: 'POST' });
      assertEqual(appCo1.status, 200, `Approve Company 1 close_id=2: ${JSON.stringify(appCo1.data)}`);
      assertEqual(
        Number(appCo1.data.snapshotsCreated),
        expectedCo1EligibleIds.length,
        'Company 1 FY 2025-26 snapshots match independently established eligible Company 1 asset population'
      );

      // Idempotency & duplicate-approval guard on Company 1 close_id = 2
      const dupAppCo1 = await fetchJsonAuth(baseUrl, '/api/closes/2/approve', checkerCo1Token, { method: 'POST' });
      assertEqual(dupAppCo1.status, 400, 'Duplicate approval on Company 1 close_id=2 rejected (400)');

      const detailCo1Close2 = await fetchJsonAuth(baseUrl, '/api/closes/2', checkerCo1Token);
      assertEqual(detailCo1Close2.data.reconciliation.isBalanced, true, 'Company 1 FY 2025-26 GL reconciled');

      const actualCo1Snaps = detailCo1Close2.data.snapshots as any[];
      const actualCo1AssetIds = actualCo1Snaps.map((s) => Number(s.asset_id)).sort((a, b) => a - b);
      const uniqueActualCo1Ids = Array.from(new Set(actualCo1AssetIds));
      assertEqual(uniqueActualCo1Ids.length, actualCo1Snaps.length, 'No duplicate asset snapshots in Company 1 close_id=2');
      assertEqual(
        JSON.stringify(actualCo1AssetIds),
        JSON.stringify(expectedCo1EligibleIds),
        'Company 1 close_id=2 snapshot asset IDs match independently eligible Company 1 set exactly'
      );
      for (const s of actualCo1Snaps) {
        assertEqual(Number(s.company_id), 1, `Snapshot for asset ${s.asset_id} strictly scoped to Company 1`);
      }

      // Verify zero Company 2 test assets leaked into Company 1 close_id = 2
      const co2IdSet = new Set(Object.values(testAssetIds).map(Number));
      assert(
        !actualCo1AssetIds.some((id) => co2IdSet.has(id)),
        'Zero Company 2 assets leaked into Company 1 financial close'
      );

      // Asset 5 carried forward from seeded close_id = 1 (closing_nbv = 25000, acc = 25000)
      const asset5Snap2 = actualCo1Snaps.find((s: any) => Number(s.asset_id) === 5)!;
      assertEqual(Number(asset5Snap2.opening_nbv), 25000, 'Company 1 Asset 5 carries forward closing_nbv 25000');
      assertEqual(
        roundToMinor(Number(asset5Snap2.opening_nbv) - Number(asset5Snap2.period_depreciation)),
        Number(asset5Snap2.closing_nbv),
        'Company 1 Asset 5 opening_nbv - period_depreciation === closing_nbv'
      );

      // Asset 12 (fully depreciated in prior years) must have period_depreciation = 0 (old bug charged 104500!)
      const asset12Snap2 = actualCo1Snaps.find((s: any) => Number(s.asset_id) === 12)!;
      assertEqual(Number(asset12Snap2.period_depreciation), 0, 'Fully depreciated Asset 12 has 0 period_depreciation');

      // Historical seeded close_id = 1 snapshots remain 100% immutable
      const co1Close1SnapsAfter = dbCheck
        .prepare('SELECT * FROM financial_close_snapshots WHERE close_id = 1 ORDER BY id ASC')
        .all();
      assertEqual(
        JSON.stringify(co1Close1SnapsAfter),
        JSON.stringify(co1Close1SnapsBefore),
        'Seeded APPROVED close_id=1 snapshots remain 100% immutable'
      );
      console.log(
        `[PASS] Company 1 FY 2025-26 close (${actualCo1Snaps.length} independently eligible assets), tenant isolation, duplicate guard, Asset 5 roll-forward, Asset 12 zero-charge, & close_id=1 immutability verified`
      );
      console.log('\nALL 15 STAGE 2A.3c CLOSE INTEGRITY TESTS PASSED.');
    } finally {
      dbCheck.close();
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await fixture.cleanup();
  }
}

const invokedDirectly =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('closeIntegrity.test');
if (invokedDirectly) {
  runStage2A3cCloseIntegrityTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
