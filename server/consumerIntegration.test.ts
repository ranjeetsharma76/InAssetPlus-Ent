import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { computeDepreciation, type AssetFinancialProfile } from './depreciationEngine.ts';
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

async function fetchJsonAuth(baseUrl: string, urlPath: string, token: string, init?: RequestInit): Promise<{ status: number; data: any }> {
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

async function fetchTextAuth(baseUrl: string, urlPath: string, token: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const text = await res.text();
  return { status: res.status, text };
}

function parseCsvRows(csvText: string): Record<string, string>[] {
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const splitCsvLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };

  const headers = splitCsvLine(lines[0]);
  return lines.slice(1).map((line) => {
    const cols = splitCsvLine(line);
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] ?? '';
    });
    return obj;
  });
}

export async function runStage2A3bConsumerIntegrationTests(): Promise<void> {
  const fixture = await createIsolatedLegacyFinancialFixture('inasset-2a3b-');
  let server: http.Server | null = null;

  try {
    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const financeToken = await loginAs(baseUrl, 'finance_maker', fixture.passwords.finance_maker);
    const adminToken = await loginAs(baseUrl, 'admin', fixture.passwords.admin);
    const tmpDb = new DatabaseSync(fixture.dbPath);

    try {
      // Capture existing APPROVED FY 2024-25 close snapshots before any test revisions
      const approvedSnapshotsBefore = tmpDb
        .prepare('SELECT * FROM financial_close_snapshots WHERE close_id = 1 ORDER BY id ASC')
        .all() as any[];
      assert(approvedSnapshotsBefore.length > 0, 'Expected existing APPROVED FY 2024-25 snapshots');
      const close1BeforeRes = await fetchJsonAuth(baseUrl, '/api/closes/1', financeToken);
      assertEqual(close1BeforeRes.status, 200, 'GET /api/closes/1 succeeds');

      // -------------------------------------------------------------------------
      // Test 1: Single-profile parity across all endpoints (Asset 1 before revisions)
      // -------------------------------------------------------------------------
      const asset1Row = tmpDb.prepare('SELECT * FROM assets WHERE id = 1').get() as any;
      const asset1Rev1 = tmpDb
        .prepare('SELECT * FROM asset_financial_profiles WHERE asset_id = 1 AND profile_revision = 1')
        .get() as any;
      assert(asset1Row && asset1Rev1, 'Expected Asset 1 and Rev 1 profile');
      const singleEngineProfile: AssetFinancialProfile = {
        assetId: 1,
        capitalizationDate: String(asset1Rev1.capitalization_date).slice(0, 10),
        inServiceDate: asset1Rev1.in_service_date ? String(asset1Rev1.in_service_date).slice(0, 10) : null,
        capitalizationBasis: (asset1Rev1.capitalization_basis || 'CAPITALIZED') as 'CAPITALIZED' | 'EXPENSED',
        depreciableCost: Number(asset1Rev1.depreciable_cost),
        residualValue: Number(asset1Rev1.residual_value) || 0,
        usefulLifeMonths: Number(asset1Rev1.useful_life_months),
        bookMethod: asset1Rev1.book_method,
        bookWdvRate: asset1Rev1.book_wdv_rate ? Number(asset1Rev1.book_wdv_rate) : 0.4,
        depreciationStartConvention: asset1Rev1.depreciation_start_convention || 'NEXT_MONTH',
        depreciationRounding: asset1Rev1.depreciation_rounding || 'PER_PERIOD',
        currencyCode: asset1Rev1.currency_code || 'INR',
      };
      const expectedSingle = computeDepreciation(singleEngineProfile, '2026-06-30');
      const singleCalcRes = await fetchJsonAuth(
        baseUrl,
        '/api/financials/asset/1/calculation?as_of_date=2026-06-30',
        financeToken
      );
      assertEqual(singleCalcRes.status, 200, 'Single-profile /calculation succeeds');
      assertEqual(
        singleCalcRes.data.valuation.accumulatedDepreciation,
        expectedSingle.accumulatedDepreciation,
        'Single-profile accum parity'
      );
      assertEqual(singleCalcRes.data.valuation.netBookValue, expectedSingle.netBookValue, 'Single-profile NBV parity');
      console.log('[PASS] Test 1: Single-profile parity preserved');

      // -------------------------------------------------------------------------
      // Test 2 & 3: Multiple revisions, effective-date boundaries, and future revision isolation
      // Use Asset 1 (Laptop, capDate 2025-04-01, acqCost 123453, SLM, 60 mos, assigned_employee_id 1)
      // -------------------------------------------------------------------------
      const asset1Before = asset1Row;
      assert(asset1Before.assigned_employee_id, 'Expected Asset 1 assigned to an employee for allocated-assets test');

      // Check baseline valuation BEFORE adding Rev 2 and Rev 3
      const baselineHistDate = '2026-03-31'; // Strictly before Rev 2 (2026-04-01)
      const baseDetailPre = await fetchJsonAuth(
        baseUrl,
        `/api/assets/1?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseCalcPre = await fetchJsonAuth(
        baseUrl,
        `/api/financials/asset/1/calculation?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseListPre = await fetchJsonAuth(
        baseUrl,
        `/api/assets?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseSummaryPre = await fetchJsonAuth(
        baseUrl,
        `/api/financials/depreciation-summary?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseTaxPre = await fetchJsonAuth(
        baseUrl,
        `/api/financials/tax-depreciation?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseEmpPre = await fetchJsonAuth(
        baseUrl,
        `/api/employees/${asset1Before.assigned_employee_id}/allocated-assets?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseRegCsvPre = await fetchTextAuth(
        baseUrl,
        `/api/financials/export-register.csv?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const baseSchedCsvPre = await fetchTextAuth(
        baseUrl,
        `/api/financials/export-schedule.csv?asset_id=1&as_of_date=${baselineHistDate}`,
        financeToken
      );

      assertEqual(baseDetailPre.status, 200, 'Baseline /api/assets/1 OK');
      assertEqual(baseCalcPre.status, 200, 'Baseline /calculation OK');
      assertEqual(baseSummaryPre.status, 200, 'Baseline /depreciation-summary OK');
      assertEqual(baseTaxPre.status, 200, 'Baseline /tax-depreciation OK');
      assertEqual(baseEmpPre.status, 200, 'Baseline /allocated-assets OK');
      assertEqual(baseRegCsvPre.status, 200, 'Baseline /export-register.csv OK');
      assertEqual(baseSchedCsvPre.status, 200, 'Baseline /export-schedule.csv OK');

      // Add Rev 2 (effective 2026-04-01): switch SLM -> WDV & extend useful_life_months & distinct depreciable_cost
      const rev2Method = 'WDV';
      const rev2DepCost = 110000;
      const rev2Residual = 4333;
      const putRev2 = await fetchJsonAuth(baseUrl, '/api/financials/asset/1/profile', financeToken, {
        method: 'PUT',
        body: JSON.stringify({
          book_method: rev2Method,
          book_wdv_rate: 0.4,
          depreciable_cost: rev2DepCost,
          residual_value: rev2Residual,
          useful_life_months: 72,
          effective_from: '2026-04-01',
          change_reason: 'Stage 2A.3b test Rev 2 effective 2026-04-01',
        }),
      });
      assertEqual(putRev2.status, 200, `Create Rev 2 succeeded: ${JSON.stringify(putRev2.data)}`);

      // Add Future-Dated Rev 3 (effective 2027-04-01): switch WDV -> SLM, 84 mos
      const rev3Method = 'SLM';
      const putRev3 = await fetchJsonAuth(baseUrl, '/api/financials/asset/1/profile', adminToken, {
        method: 'PUT',
        body: JSON.stringify({
          book_method: rev3Method,
          book_wdv_rate: 0.35,
          depreciable_cost: rev2DepCost,
          residual_value: rev2Residual,
          useful_life_months: 84,
          effective_from: '2027-04-01',
          change_reason: 'Stage 2A.3b test future Rev 3 effective 2027-04-01',
        }),
      });
      assertEqual(putRev3.status, 200, `Create Rev 3 succeeded: ${JSON.stringify(putRev3.data)}`);

      // Verify historical valuation on 2026-03-31 (BEFORE Rev 2 & Rev 3) is 100% UNCHANGED across ALL consumers!
      const detailAfterHist = await fetchJsonAuth(baseUrl, `/api/assets/1?as_of_date=${baselineHistDate}`, financeToken);
      const calcAfterHist = await fetchJsonAuth(
        baseUrl,
        `/api/financials/asset/1/calculation?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const listAfterHist = await fetchJsonAuth(baseUrl, `/api/assets?as_of_date=${baselineHistDate}`, financeToken);
      const summaryAfterHist = await fetchJsonAuth(
        baseUrl,
        `/api/financials/depreciation-summary?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const taxAfterHist = await fetchJsonAuth(
        baseUrl,
        `/api/financials/tax-depreciation?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const empAfterHist = await fetchJsonAuth(
        baseUrl,
        `/api/employees/${asset1Before.assigned_employee_id}/allocated-assets?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const regCsvAfterHist = await fetchTextAuth(
        baseUrl,
        `/api/financials/export-register.csv?as_of_date=${baselineHistDate}`,
        financeToken
      );
      const schedCsvAfterHist = await fetchTextAuth(
        baseUrl,
        `/api/financials/export-schedule.csv?asset_id=1&as_of_date=${baselineHistDate}`,
        financeToken
      );

      assertEqual(detailAfterHist.data.activeProfile.profile_revision, 1, 'Asset detail historical activeProfile is Rev 1');
      assertEqual(calcAfterHist.data.activeProfile.profile_revision, 1, '/calculation historical activeProfile is Rev 1');
      assertEqual(
        detailAfterHist.data.valuation.accumulatedDepreciation,
        baseDetailPre.data.valuation.accumulatedDepreciation,
        'Asset detail historical accDep unchanged by future revisions'
      );
      assertEqual(
        detailAfterHist.data.valuation.netBookValue,
        baseDetailPre.data.valuation.netBookValue,
        'Asset detail historical NBV unchanged'
      );
      assertEqual(
        calcAfterHist.data.valuation.netBookValue,
        baseCalcPre.data.valuation.netBookValue,
        '/calculation historical NBV unchanged'
      );
      assertEqual(
        calcAfterHist.data.valuation.accumulatedDepreciation,
        baseCalcPre.data.valuation.accumulatedDepreciation,
        '/calculation historical accDep unchanged'
      );
      assertEqual(
        summaryAfterHist.data.totals.netBookValue,
        baseSummaryPre.data.totals.netBookValue,
        '/depreciation-summary historical total NBV unchanged'
      );
      assertEqual(
        taxAfterHist.data.grandTotals.bookNbv,
        baseTaxPre.data.grandTotals.bookNbv,
        '/tax-depreciation historical book NBV unchanged'
      );
      assertEqual(regCsvAfterHist.text, baseRegCsvPre.text, 'Register CSV historical export byte-for-byte unchanged');
      assertEqual(schedCsvAfterHist.text, baseSchedCsvPre.text, 'Schedule CSV historical export byte-for-byte unchanged');

      const listAsset1Hist = listAfterHist.data.assets.find((a: any) => a.id === 1);
      const baseListAsset1Pre = baseListPre.data.assets.find((a: any) => a.id === 1);
      assertEqual(listAsset1Hist.book_method, asset1Rev1.book_method, '/api/assets historical book_method is Rev 1');
      assertEqual(listAsset1Hist.netBookValue, baseListAsset1Pre.netBookValue, '/api/assets historical NBV unchanged');

      const empAsset1Hist = empAfterHist.data.assets.find((a: any) => a.id === 1);
      const baseEmpAsset1Pre = baseEmpPre.data.assets.find((a: any) => a.id === 1);
      assertEqual(empAsset1Hist.netBookValue, baseEmpAsset1Pre.netBookValue, 'Employee allocated-assets historical NBV unchanged');
      console.log('[PASS] Test 2: Historical 2026-03-31 valuation unaffected by Rev 2 (2026-04-01) & Rev 3 (2027-04-01)');

      // -------------------------------------------------------------------------
      // Test 3 & 4: Effective-date boundary (2026-04-01) & segmented continuity across all consumers (2026-06-30 & 2027-06-30)
      // -------------------------------------------------------------------------
      for (const checkDate of ['2026-04-01', '2026-06-30', '2027-06-30']) {
        const expectedRev = checkDate >= '2027-04-01' ? 3 : 2;
        const expectedMethod = checkDate >= '2027-04-01' ? rev3Method : rev2Method;

        const dRes = await fetchJsonAuth(baseUrl, `/api/assets/1?as_of_date=${checkDate}`, financeToken);
        const cRes = await fetchJsonAuth(
          baseUrl,
          `/api/financials/asset/1/calculation?as_of_date=${checkDate}`,
          financeToken
        );
        const lRes = await fetchJsonAuth(baseUrl, `/api/assets?as_of_date=${checkDate}`, financeToken);
        const eRes = await fetchJsonAuth(
          baseUrl,
          `/api/employees/${asset1Before.assigned_employee_id}/allocated-assets?as_of_date=${checkDate}`,
          financeToken
        );
        const tRes = await fetchJsonAuth(
          baseUrl,
          `/api/financials/tax-depreciation?as_of_date=${checkDate}`,
          financeToken
        );
        const assetCsvRes = await fetchTextAuth(baseUrl, `/api/assets/export.csv?as_of_date=${checkDate}`, financeToken);
        const regCsvRes = await fetchTextAuth(
          baseUrl,
          `/api/financials/export-register.csv?as_of_date=${checkDate}`,
          financeToken
        );
        const schedCsvRes = await fetchTextAuth(
          baseUrl,
          `/api/financials/export-schedule.csv?asset_id=1&as_of_date=${checkDate}`,
          financeToken
        );
        const buybackRes = await fetchJsonAuth(
          baseUrl,
          `/api/buyback/eligible-assets?as_of_date=${checkDate}`,
          financeToken
        );

        const expectedAcc = cRes.data.valuation.accumulatedDepreciation;
        const expectedNbv = cRes.data.valuation.netBookValue;

        assertEqual(dRes.data.activeProfile.profile_revision, expectedRev, `Asset detail rev at ${checkDate}`);
        assertEqual(cRes.data.activeProfile.profile_revision, expectedRev, `/calculation rev at ${checkDate}`);
        assertEqual(dRes.data.valuation.accumulatedDepreciation, expectedAcc, `Asset detail vs /calc accDep at ${checkDate}`);
        assertEqual(dRes.data.valuation.netBookValue, expectedNbv, `Asset detail vs /calc NBV at ${checkDate}`);
        assertEqual(dRes.data.valuation.acquisitionCost, Number(asset1Before.acquisition_cost), `Acq cost distinct at ${checkDate}`);
        assertEqual(dRes.data.valuation.depreciableCost, rev2DepCost, `Depreciable cost uses Rev ${expectedRev} at ${checkDate}`);

        // Ensure segmented method transition wasn't overwritten by single-method full-life override
        assert(
          expectedAcc !== cRes.data.slmComparison.accumulatedDepreciation &&
            expectedAcc !== cRes.data.wdvComparison.accumulatedDepreciation,
          `Segmented calculation preserves multi-segment policy transition at ${checkDate}`
        );

        const lRow = lRes.data.assets.find((a: any) => a.id === 1);
        assertEqual(lRow.book_method, expectedMethod, `/api/assets book_method at ${checkDate}`);
        assertEqual(lRow.accumulatedDepreciation, expectedAcc, `/api/assets accDep at ${checkDate}`);
        assertEqual(lRow.netBookValue, expectedNbv, `/api/assets NBV at ${checkDate}`);

        const eRow = eRes.data.assets.find((a: any) => a.id === 1);
        assertEqual(eRow.accumulatedDepreciation, expectedAcc, `/allocated-assets accDep at ${checkDate}`);
        assertEqual(eRow.netBookValue, expectedNbv, `/allocated-assets NBV at ${checkDate}`);

        const tAssetRow = tRes.data.blocks.flatMap((b: any) => b.assets).find((a: any) => a.asset_id === 1);
        assertEqual(tAssetRow.book_nbv, expectedNbv, `/tax-depreciation book_nbv at ${checkDate}`);

        const regRow = parseCsvRows(regCsvRes.text).find((r) => r['Asset Number'] === asset1Before.asset_number)!;
        assert(regRow, `Asset 1 present in register CSV at ${checkDate}`);
        assertEqual(Number(regRow['Acquisition Cost']), Number(asset1Before.acquisition_cost), `Reg CSV acqCost at ${checkDate}`);
        assertEqual(Number(regRow['Depreciable Cost']), rev2DepCost, `Reg CSV depCost at ${checkDate}`);
        assertEqual(Number(regRow['Accumulated Depreciation']), expectedAcc, `Reg CSV accDep at ${checkDate}`);
        assertEqual(Number(regRow['Net Book Value']), expectedNbv, `Reg CSV NBV at ${checkDate}`);

        const assetCsvRow = parseCsvRows(assetCsvRes.text).find((r) => r['Asset Number'] === asset1Before.asset_number)!;
        assertEqual(assetCsvRow['Book Method'], expectedMethod, `Asset export CSV book_method at ${checkDate}`);
        assertEqual(Number(assetCsvRow['Accumulated Depreciation']), expectedAcc, `Asset export CSV accDep at ${checkDate}`);
        assertEqual(Number(assetCsvRow['Net Book Value']), expectedNbv, `Asset export CSV NBV at ${checkDate}`);

        const schedRows = parseCsvRows(schedCsvRes.text);
        const engineSchedule = cRes.data.calculation.monthlySchedule;
        assertEqual(schedRows.length, engineSchedule.length, `Schedule export row count matches calculation at ${checkDate}`);
        const schedUpToDate = schedRows.filter((r) => r['Period Start'] <= checkDate);
        const lastUpToDate = schedUpToDate[schedUpToDate.length - 1];
        assertEqual(Number(lastUpToDate['Accumulated Depreciation']), expectedAcc, `Schedule export accDep up to ${checkDate}`);
        assertEqual(
          Number(schedRows[schedRows.length - 1]['Closing NBV']),
          engineSchedule[engineSchedule.length - 1].closingNbv,
          `Schedule export final closing NBV matches at ${checkDate}`
        );

        const bbRow = buybackRes.data.assets.find((a: any) => a.id === 1);
        assertEqual(bbRow.accumulatedDepreciation, expectedAcc, `Buyback eligible-assets accDep at ${checkDate}`);
        assertEqual(bbRow.netBookValue, expectedNbv, `Buyback eligible-assets NBV at ${checkDate}`);
      }
      console.log('[PASS] Test 3 & 4: Effective-date boundary & 3-segment consistency across ALL endpoints and CSV exports');

      // -------------------------------------------------------------------------
      // Test 5: Approved financial adjustment + DRAFT/REJECTED/future exclusion across consumers
      // -------------------------------------------------------------------------
      const adjAmount = -1500;
      tmpDb
        .prepare(
          `INSERT INTO financial_adjustments
             (company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type, signed_amount, currency_code, status, reason, created_by_user_id, created_at)
           VALUES
             (1, 1, 1, 1, ?, 'IMPAIRMENT', '-1500.00', 'INR', 'APPROVED', 'Stage 2A.3b approved adjustment', 2, '2025-04-01T00:00:00Z'),
             (1, 1, 1, 1, ?, 'REVALUATION', '9000.00', 'INR', 'DRAFT', 'Stage 2A.3b draft excluded', 2, '2025-04-01T00:00:00Z'),
             (1, 1, 1, 1, ?, 'REVALUATION', '8000.00', 'INR', 'REJECTED', 'Stage 2A.3b rejected excluded', 2, '2025-04-01T00:00:00Z')`
        )
        .run(asset1Rev1.id, asset1Rev1.id, asset1Rev1.id);

      const adjCalc = await fetchJsonAuth(baseUrl, '/api/financials/asset/1/calculation?as_of_date=2026-06-30', financeToken);
      const adjDetail = await fetchJsonAuth(baseUrl, '/api/assets/1?as_of_date=2026-06-30', financeToken);
      const adjSummary = await fetchJsonAuth(baseUrl, '/api/financials/depreciation-summary?as_of_date=2026-06-30', financeToken);
      const adjTax = await fetchJsonAuth(baseUrl, '/api/financials/tax-depreciation?as_of_date=2026-06-30', financeToken);
      const adjRegCsv = await fetchTextAuth(baseUrl, '/api/financials/export-register.csv?as_of_date=2026-06-30', financeToken);

      assertEqual(adjCalc.data.valuation.approvedAdjustmentsTotal, adjAmount, 'Only APPROVED adjustment included');
      assertEqual(adjDetail.data.valuation.netBookValue, adjCalc.data.valuation.netBookValue, 'Detail NBV matches adjusted /calc');
      const adjTaxRow = adjTax.data.blocks.flatMap((b: any) => b.assets).find((a: any) => a.asset_id === 1);
      assertEqual(adjTaxRow.book_nbv, adjCalc.data.valuation.netBookValue, 'Tax reconciliation book_nbv reflects approved adj');
      const adjRegRow = parseCsvRows(adjRegCsv.text).find((r) => r['Asset Number'] === asset1Before.asset_number)!;
      assertEqual(Number(adjRegRow['Approved Adjustments']), adjAmount, 'Register CSV reflects approved adj');
      assertEqual(Number(adjRegRow['Net Book Value']), adjCalc.data.valuation.netBookValue, 'Register CSV NBV reflects approved adj');
      assert(adjSummary.data.totals.netBookValue > 0, 'Summary totals valid with adjustment');
      console.log('[PASS] Test 5: Approved adjustment included (DRAFT/REJECTED excluded) consistently across consumers');

      // -------------------------------------------------------------------------
      // Test 6: Disposal cutoff + Stage 1F disposal & buyback on multi-revision assets
      // -------------------------------------------------------------------------
      // 6a. Dispose Asset 1 via SALE on 2026-05-20 (after Rev 2 on 2026-04-01, before Rev 3 on 2027-04-01)
      const disposalDate = '2026-05-20';
      const preDispCalc = await fetchJsonAuth(
        baseUrl,
        `/api/financials/asset/1/calculation?as_of_date=${disposalDate}`,
        financeToken
      );
      const dispRes = await fetchJsonAuth(baseUrl, '/api/disposals', financeToken, {
        method: 'POST',
        body: JSON.stringify({
          asset_id: 1,
          disposal_type: 'SALE',
          disposal_date: disposalDate,
          sale_proceeds: 25000,
          disposal_expenses: 0,
          buyer_or_vendor_name: 'Stage 2A.3b Buyer',
          reason: 'Stage 2A.3b segmented disposal test',
        }),
      });
      assertEqual(dispRes.status, 201, `Disposal succeeded: ${JSON.stringify(dispRes.data)}`);
      assertEqual(dispRes.data.grossBookValue, Number(asset1Before.acquisition_cost), 'Disposal grossBookValue = acquisitionCost');
      assertEqual(
        dispRes.data.accumulatedDepreciation,
        preDispCalc.data.valuation.accumulatedDepreciation,
        'Disposal accDep uses segmented valuation up to disposal_date'
      );
      assertEqual(
        dispRes.data.netBookValue,
        preDispCalc.data.valuation.netBookValue,
        'Disposal NBV uses segmented adjusted valuation up to disposal_date'
      );

      // Query AFTER disposal & AFTER Rev 3 (2028-03-31): depreciation frozen at 2026-05-20, Rev 3 ignored, carrying NBV = 0
      const postDispDetail = await fetchJsonAuth(baseUrl, '/api/assets/1?as_of_date=2028-03-31', financeToken);
      const postDispCalc = await fetchJsonAuth(
        baseUrl,
        '/api/financials/asset/1/calculation?as_of_date=2028-03-31',
        financeToken
      );
      const postDispSummary = await fetchJsonAuth(
        baseUrl,
        '/api/financials/depreciation-summary?as_of_date=2028-03-31',
        financeToken
      );
      const postDispRegCsv = await fetchTextAuth(
        baseUrl,
        '/api/financials/export-register.csv?as_of_date=2028-03-31',
        financeToken
      );

      assertEqual(postDispDetail.data.valuation.isDisposedAsOf, true, 'Disposed as of 2028-03-31');
      assertEqual(postDispDetail.data.valuation.effectiveCalculationDate, disposalDate, 'Calculation clamped to disposalDate');
      assertEqual(postDispDetail.data.activeProfile.profile_revision, 2, 'Rev 3 ignored after disposal cutoff');
      assertEqual(
        postDispDetail.data.valuation.accumulatedDepreciation,
        dispRes.data.accumulatedDepreciation,
        'Post-disposal accDep frozen at disposal cutoff'
      );
      assertEqual(postDispDetail.data.valuation.netBookValue, 0, 'Post-disposal carrying NBV = 0');
      assertEqual(
        postDispDetail.data.valuation.netBookValueAtDisposal,
        dispRes.data.netBookValue,
        'Post-disposal netBookValueAtDisposal preserved'
      );
      assertEqual(postDispCalc.data.valuation.accumulatedDepreciation, dispRes.data.accumulatedDepreciation, '/calc frozen');
      assert(
        !parseCsvRows(postDispRegCsv.text).some((r) => r['Asset Number'] === asset1Before.asset_number),
        'Disposed asset excluded from active register export'
      );
      assert(postDispSummary.data.disposedSummary.count >= 1, 'Disposed summary reflects disposed asset');

      // 6b. Stage 1F Buyback compatibility on multi-revision Laptop (Asset 11, capDate 2021-05-10)
      const putAsset11Rev2 = await fetchJsonAuth(baseUrl, '/api/financials/asset/11/profile', financeToken, {
        method: 'PUT',
        body: JSON.stringify({
          book_method: 'WDV',
          book_wdv_rate: 0.4,
          useful_life_months: 72,
          effective_from: '2026-04-01',
          change_reason: 'Asset 11 Rev 2 life extension',
        }),
      });
      assertEqual(putAsset11Rev2.status, 200, 'Asset 11 Rev 2 created');
      const putAsset11Rev3Future = await fetchJsonAuth(baseUrl, '/api/financials/asset/11/profile', financeToken, {
        method: 'PUT',
        body: JSON.stringify({
          capitalization_basis: 'EXPENSED',
          effective_from: '2027-04-01',
          change_reason: 'Future Rev 3 effective 2027-04-01 must not affect 2026-06-30 buyback',
        }),
      });
      assertEqual(putAsset11Rev3Future.status, 200, 'Asset 11 future Rev 3 created');

      const eval11 = await fetchJsonAuth(baseUrl, '/api/buyback/evaluate/11?as_of_date=2026-06-30', financeToken);
      assertEqual(eval11.status, 200, 'GET /api/buyback/evaluate/11 OK');
      assertEqual(eval11.data.buyback.isEligible, true, 'Asset 11 remains eligible at 2026-06-30 despite future EXPENSED Rev 3');
      assertEqual(eval11.data.buyback.offerPrice, 7200, 'Asset 11 offer price = 96000 * 7.5% = 7200');

      const retire11 = await fetchJsonAuth(baseUrl, '/api/buyback/retire', financeToken, {
        method: 'POST',
        body: JSON.stringify({
          asset_id: 11,
          disposal_date: '2026-06-30',
          buyer_or_vendor_name: 'Employee Self',
          reason: 'Stage 2A.3b segmented buyback retirement',
        }),
      });
      assertEqual(retire11.status, 201, `Buyback retirement succeeded: ${JSON.stringify(retire11.data)}`);
      assertEqual(retire11.data.saleProceeds, 7200, 'Buyback retirement uses 7200 offer price');
      console.log('[PASS] Test 6: Segmented disposal cutoff, post-disposal freeze, & Stage 1F buyback compatibility verified');

      // -------------------------------------------------------------------------
      // Test 7: Historical APPROVED FY snapshots remain completely immutable
      // -------------------------------------------------------------------------
      const approvedSnapshotsAfter = tmpDb
        .prepare('SELECT * FROM financial_close_snapshots WHERE close_id = 1 ORDER BY id ASC')
        .all() as any[];
      const close1AfterRes = await fetchJsonAuth(baseUrl, '/api/closes/1', financeToken);
      assertEqual(
        JSON.stringify(approvedSnapshotsAfter),
        JSON.stringify(approvedSnapshotsBefore),
        'financial_close_snapshots rows completely unchanged'
      );
      assertEqual(
        JSON.stringify(close1AfterRes.data.snapshots),
        JSON.stringify(close1BeforeRes.data.snapshots),
        'GET /api/closes/1 immutable snapshots unchanged'
      );
      console.log('[PASS] Test 7: Historical APPROVED FY snapshots remain completely immutable');
      console.log('\nALL STAGE 2A.3b CONSUMER INTEGRATION TESTS PASSED.');
    } finally {
      tmpDb.close();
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
  process.argv[1]?.includes('consumerIntegration.test');
if (invokedDirectly) {
  runStage2A3bConsumerIntegrationTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
