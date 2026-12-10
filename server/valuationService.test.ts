import {
  computeDepreciation,
  runGoldenFixturesTest,
  type AssetFinancialProfile,
} from './depreciationEngine.ts';
import { runSegmentedDepreciationTests } from './depreciationEngine.segmented.test.ts';
import {
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
  type ValuationAdjustmentRow,
  type ValuationDisposalRow,
} from './valuationService.ts';
import { getActiveDb } from './database/providerRegistry.ts';
import { createIsolatedLegacyFinancialFixture } from './testFixtures/legacyFinancialFixture.ts';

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

export async function runValuationServiceStage2A2Tests(): Promise<void> {
  // 0. Golden fixtures TV-1..TV-8 + Stage 2A.1b segmented engine tests
  const golden = runGoldenFixturesTest();
  assert(golden.allPassed, 'Golden fixtures TV-1..TV-8 failed');
  for (const g of golden.results) {
    assert(g.passed && g.difference === 0, `Golden fixture ${g.name} diff=${g.difference}`);
  }
  runSegmentedDepreciationTests();
  console.log('[PASS] Golden fixtures TV-1..TV-8 & Stage 2A.1b segmented suite');

  // 1. Single-revision DB assets produce exact golden/computeDepreciation results (isolated temp DB)
  const fixture = await createIsolatedLegacyFinancialFixture('valuation-svc-');
  try {
    const activeDb = getActiveDb();
    const dbAssets = await activeDb.queryAll<any>('SELECT * FROM assets ORDER BY id ASC');
    assert(dbAssets.length > 0, 'Expected seeded assets in isolated database');
    const ctx = await loadValuationContextForAssetsAsync(dbAssets.map((a) => Number(a.id)));
    assert(ctx.profilesByAssetId instanceof Map, 'Expected profilesByAssetId map in ValuationContext');

  for (const asset of dbAssets) {
    const aid = Number(asset.id);
    const profiles = ctx.profilesByAssetId.get(aid) ?? [];
    const disposal = ctx.disposalsByAssetId.get(aid) ?? null;
    const adjustments = ctx.adjustmentsByAssetId.get(aid) ?? [];

    const asOf = '2026-06-30';
    const valuation = resolveAssetValuationAsOf(asset, asOf, {
      profiles,
      disposal,
      adjustments,
      includeComparisons: true,
    });

    if (profiles.length === 1) {
      const p = profiles[0];
      const legacySingleProfile: AssetFinancialProfile = {
        assetId: aid,
        capitalizationDate: String(p.capitalization_date).slice(0, 10),
        inServiceDate: p.in_service_date ? String(p.in_service_date).slice(0, 10) : null,
        capitalizationBasis:
          (p.capitalization_basis || asset.capitalization_type || 'CAPITALIZED') === 'EXPENSED'
            ? 'EXPENSED'
            : 'CAPITALIZED',
        depreciableCost: Number(p.depreciable_cost ?? asset.acquisition_cost),
        residualValue: Number(p.residual_value) || 0,
        usefulLifeMonths: Math.max(1, Number(p.useful_life_months)),
        bookMethod: p.book_method === 'WDV' ? 'WDV' : 'SLM',
        bookWdvRate:
          p.book_wdv_rate !== null && p.book_wdv_rate !== undefined && String(p.book_wdv_rate).trim() !== ''
            ? Number(p.book_wdv_rate)
            : 0.4,
        depreciationStartConvention: p.depreciation_start_convention || 'NEXT_MONTH',
        depreciationRounding: p.depreciation_rounding || 'PER_PERIOD',
        currencyCode: p.currency_code || asset.currency_code || 'INR',
      };
      const expectedEngine = computeDepreciation(
        legacySingleProfile,
        valuation.effectiveCalculationDate
      );
      assertEqual(
        valuation.accumulatedDepreciation,
        expectedEngine.accumulatedDepreciation,
        `Asset ${aid} single-revision accum parity`
      );
      assertEqual(
        valuation.calculation?.reconciliation.scheduleTotalCharge,
        expectedEngine.reconciliation.scheduleTotalCharge,
        `Asset ${aid} single-revision schedTotal parity`
      );
      assertEqual(
        valuation.calculation?.reconciliation.difference,
        0,
        `Asset ${aid} engine reconciliation balanced`
      );
    }
  }
  console.log(`[PASS] Test 1: Single-revision parity across all ${dbAssets.length} DB assets`);

  // Shared multi-revision synthetic test fixture (no DB writes)
  const syntheticAsset = {
    id: 99001,
    asset_number: 'INA-TEST-99001',
    acquisition_cost: '150000.00', // Gross acquisition cost distinct from depreciable_cost
    capitalization_type: 'CAPITALIZED',
    status: 'IN_USE',
    currency_code: 'INR',
  };

  const rev1 = {
    id: 1,
    asset_id: 99001,
    profile_revision: 1,
    capitalization_date: '2025-04-01',
    in_service_date: '2025-04-01',
    capitalization_basis: 'CAPITALIZED',
    depreciable_cost: '100000.00',
    residual_value: '10000.00',
    useful_life_months: 60,
    book_method: 'SLM',
    book_wdv_rate: '0.36',
    depreciation_start_convention: 'FULL_MONTH',
    depreciation_rounding: 'PER_PERIOD',
    effective_from: '2025-04-01',
    currency_code: 'INR',
  };

  const rev2 = {
    ...rev1,
    id: 2,
    profile_revision: 2,
    effective_from: '2026-04-01',
    book_method: 'WDV',
    book_wdv_rate: '0.36',
  };

  const rev3 = {
    ...rev2,
    id: 3,
    profile_revision: 3,
    effective_from: '2027-04-01',
    book_method: 'SLM',
    depreciable_cost: '120000.00',
    residual_value: '12000.00',
    useful_life_months: 72,
  };

  // Duplicate effective_from date rule check (rev2_dup supersedes rev2_old on same effective_from)
  const rev2OlderSameDate = {
    ...rev1,
    id: 99,
    profile_revision: 1,
    effective_from: '2026-04-01',
    useful_life_months: 99,
  };

  // 2. Multiple revisions select the correct effective policy (and comparisons don't clobber segment method transition)
  const valMay26 = resolveAssetValuationAsOf(syntheticAsset, '2026-05-31', {
    profiles: [rev3, rev2, rev1, rev2OlderSameDate], // Intentionally unsorted input
    disposal: null,
    adjustments: [],
    includeComparisons: true,
  });
  // Y1 (Apr 2025..Mar 2026 SLM): 18000 -> NBV 82000; Apr 2026 WDV 3%: 2460; May 2026 WDV 3%: 2386.20 -> accum 22846.20, NBV 77153.80
  assertEqual(valMay26.bookMethod, 'WDV', 'Multi-rev active bookMethod at May 2026');
  assertEqual(valMay26.depreciableCost, 100000, 'Multi-rev depreciableCost at May 2026');
  assertEqual(valMay26.accumulatedDepreciation, 22846.2, 'Multi-rev accum at May 2026');
  assertEqual(valMay26.netBookValue, 77153.8, 'Multi-rev NBV at May 2026');
  assert(valMay26.slmResult !== null && valMay26.wdvResult !== null, 'Comparisons included');
  assert(
    valMay26.accumulatedDepreciation !== valMay26.wdvResult!.accumulatedDepreciation,
    'Segmented SLM->WDV preserves historical SLM instead of overwriting with full-life WDV'
  );
  console.log('[PASS] Test 2: Multiple revisions select correct effective policy');

  // 3. Historical as-of-date queries remain unchanged after future revisions
  const histOnlyRev1 = resolveAssetValuationAsOf(syntheticAsset, '2026-01-31', {
    profiles: [rev1],
    disposal: null,
    adjustments: [],
    includeComparisons: true,
  });
  const histWithFutureRevs = resolveAssetValuationAsOf(syntheticAsset, '2026-01-31', {
    profiles: [rev1, rev2, rev3],
    disposal: null,
    adjustments: [],
    includeComparisons: true,
  });
  assertEqual(histWithFutureRevs.bookMethod, 'SLM', 'Historical method unaffected by future WDV rev');
  assertEqual(histWithFutureRevs.depreciableCost, 100000, 'Historical depreciableCost unaffected');
  assertEqual(histWithFutureRevs.usefulLifeMonths, 60, 'Historical usefulLife unaffected');
  assertEqual(histWithFutureRevs.accumulatedDepreciation, histOnlyRev1.accumulatedDepreciation, 'Historical accum unchanged');
  assertEqual(histWithFutureRevs.netBookValue, histOnlyRev1.netBookValue, 'Historical NBV unchanged');
  assertEqual(
    histWithFutureRevs.calculation?.monthlySchedule.length,
    histOnlyRev1.calculation?.monthlySchedule.length,
    'Historical schedule ignores future revisions'
  );
  console.log('[PASS] Test 3: Historical asOfDate queries unchanged by future revisions');

  // 4. Approved adjustments remain correctly applied (DRAFT, REJECTED, future excluded)
  const testAdjustments: ValuationAdjustmentRow[] = [
    {
      id: 1,
      close_id: 10,
      company_id: 1,
      asset_id: 99001,
      adjustment_type: 'IMPAIRMENT',
      signed_amount: '-2500.00',
      status: 'APPROVED',
      period_end: '2026-03-31',
    },
    {
      id: 2,
      close_id: 11,
      company_id: 1,
      asset_id: 99001,
      adjustment_type: 'REVALUATION',
      signed_amount: '9999.00',
      status: 'DRAFT',
      period_end: '2026-03-31',
    },
    {
      id: 3,
      close_id: 12,
      company_id: 1,
      asset_id: 99001,
      adjustment_type: 'REVALUATION',
      signed_amount: '8888.00',
      status: 'REJECTED',
      period_end: '2026-03-31',
    },
    {
      id: 4,
      close_id: 13,
      company_id: 1,
      asset_id: 99001,
      adjustment_type: 'REVALUATION',
      signed_amount: '4000.00',
      status: 'APPROVED',
      period_end: '2027-03-31', // Future relative to 2026-05-31
    },
  ];
  const valWithAdj = resolveAssetValuationAsOf(syntheticAsset, '2026-05-31', {
    profiles: [rev1, rev2, rev3],
    disposal: null,
    adjustments: testAdjustments,
  });
  assertEqual(valWithAdj.approvedAdjustmentsTotal, -2500, 'Only APPROVED <= effectiveDate included');
  assertEqual(valWithAdj.appliedAdjustments.length, 1, 'Applied adjustments count');
  assertEqual(valWithAdj.allAdjustments.length, 4, 'All adjustments retained');
  assertEqual(valWithAdj.netBookValue, 74653.8, 'Adjusted NBV = 77153.80 - 2500');
  console.log('[PASS] Test 4: Approved adjustments applied; DRAFT/REJECTED/future excluded');

  // 5 & 6. Disposal cutoffs remain correct & disposed assets retain correct carrying NBV behaviour
  const disposalRow: ValuationDisposalRow = {
    id: 501,
    asset_id: 99001,
    disposal_number: 'DSP-TEST-0001',
    disposal_type: 'SALE',
    disposal_date: '2026-05-15',
    status: 'RECORDED',
  };
  // Query AFTER both disposal_date (2026-05-15) AND rev3 (2027-04-01)
  const valAfterDisposal = resolveAssetValuationAsOf(syntheticAsset, '2028-03-31', {
    profiles: [rev1, rev2, rev3],
    disposal: disposalRow,
    adjustments: testAdjustments,
  });
  assertEqual(valAfterDisposal.isDisposedAsOf, true, 'Disposed as of 2028-03-31');
  assertEqual(valAfterDisposal.effectiveCalculationDate, '2026-05-15', 'Calculation cutoff clamped to disposal_date');
  assertEqual(valAfterDisposal.bookMethod, 'WDV', 'Cutoff ignores rev3 effective after disposal_date');
  assertEqual(valAfterDisposal.accumulatedDepreciation, 22846.2, 'Disposal stops depreciation at May 2026');
  assertEqual(valAfterDisposal.netBookValueAtDisposal, 74653.8, 'Pre-cutoff carrying NBV at disposal');
  assertEqual(valAfterDisposal.netBookValue, 0, 'Active carrying NBV after disposal is 0');
  assertEqual(valAfterDisposal.remainingLifeMonths, 0, 'Disposed asset remainingLifeMonths is 0');
  assertEqual(valAfterDisposal.isFullyDepreciated, false, 'Disposed asset isFullyDepreciated is false');
  console.log('[PASS] Tests 5 & 6: Disposal cutoff, freeze after disposal, and carrying NBV behaviour');

  // 7. Acquisition Cost and Depreciable Cost remain distinct across revisions
  const valRev3 = resolveAssetValuationAsOf(syntheticAsset, '2027-06-30', {
    profiles: [rev1, rev2, rev3],
    disposal: null,
    adjustments: [],
  });
  assertEqual(valRev3.acquisitionCost, 150000, 'Acquisition cost stays sourced from assets.acquisition_cost');
  assertEqual(valRev3.depreciableCost, 120000, 'Depreciable cost sourced from effective rev3');
  assertEqual(valRev3.calculation?.acquisitionCost, 150000, 'Calculation acquisitionCost distinct');
  assertEqual(valRev3.calculation?.depreciableCost, 120000, 'Calculation depreciableCost matches rev3');
  console.log('[PASS] Test 7: Acquisition Cost and Depreciable Cost remain distinct');

  // 8. Batch valuation does not produce N+1 profile queries
  let queryCount = 0;
  let profileQueryCount = 0;
  const origQueryAll = activeDb.queryAll.bind(activeDb);
  (activeDb as any).queryAll = async (sql: string, params?: any[]) => {
    queryCount += 1;
    if (/asset_financial_profiles/i.test(sql)) {
      profileQueryCount += 1;
    }
    return origQueryAll(sql, params);
  };
  try {
    const assetIds = dbAssets.map((a) => Number(a.id));
    const batchCtx = await loadValuationContextForAssetsAsync(assetIds);
    for (const asset of dbAssets) {
      const aid = Number(asset.id);
      resolveAssetValuationAsOf(asset, '2026-06-30', {
        profiles: batchCtx.profilesByAssetId.get(aid) ?? [],
        disposal: batchCtx.disposalsByAssetId.get(aid) ?? null,
        adjustments: batchCtx.adjustmentsByAssetId.get(aid) ?? [],
      });
    }
  } finally {
    (activeDb as any).queryAll = origQueryAll;
  }
  assertEqual(profileQueryCount, 1, 'Batch valuation executes only 1 asset_financial_profiles query');
  assertEqual(queryCount, 3, 'Batch valuation executes exactly 3 context queries total (no N+1)');
  console.log(`[PASS] Test 8: Batch valuation executed ${profileQueryCount} profile query (${queryCount} total) for ${dbAssets.length} assets`);

  // 9. Engine reconciliation remains independent (not mutated by adjustments or disposal carrying NBV)
  assertEqual(valWithAdj.calculation?.netBookValue, 74653.8, 'Carrying calculation NBV reflects adjustment');
  assertEqual(
    valWithAdj.calculation?.reconciliation.closingNbv,
    77153.8,
    'Engine reconciliation.closingNbv NOT mutated by approved adjustments'
  );
  assertEqual(
    valWithAdj.calculation?.reconciliation.closingNbv,
    valWithAdj.calculation?.reconciliation.expectedClosingNbv,
    'Engine reconciliation closingNbv === expectedClosingNbv'
  );
  assertEqual(valWithAdj.calculation?.reconciliation.isBalanced, true, 'Engine reconciliation balanced');
  assertEqual(
    valAfterDisposal.calculation?.reconciliation.closingNbv,
    77153.8,
    'Engine reconciliation.closingNbv NOT mutated to 0 by disposal carrying NBV'
  );
  assertEqual(
    valAfterDisposal.calculation?.reconciliation.nbvDifference,
    0,
    'Engine reconciliation.nbvDifference remains 0'
  );
  console.log('[PASS] Test 9: Engine reconciliation remains strictly independent');

  // 10. Stage 1F disposal and buyback compatibility
  const buybackProceeds = roundStage1F(valAfterDisposal.acquisitionCost * 0.075);
  const disposalGainLoss = roundStage1F(buybackProceeds - (valAfterDisposal.netBookValueAtDisposal ?? 0));
  assertEqual(buybackProceeds, 11250, 'Stage 1F buyback offer uses acquisitionCost (150000 * 7.5% = 11250)');
  assertEqual(
    disposalGainLoss,
    roundStage1F(11250 - 74653.8),
    'Stage 1F disposal P&L uses netBookValueAtDisposal (-63403.80)'
  );
  assertEqual(typeof valAfterDisposal.capitalizationDate, 'string', 'Capitalization date preserved for Stage 1F');
  assert(
    valAfterDisposal.disposalType === 'SALE' && valAfterDisposal.disposalNumber === 'DSP-TEST-0001',
    'Disposal metadata fields preserved'
  );
  console.log('[PASS] Test 10: Stage 1F disposal and buyback calculations remain compatible');
  console.log('\nALL STAGE 2A.2 VALUATION INTEGRATION TESTS PASSED.');
  } finally {
    await fixture.cleanup();
  }
}

function roundStage1F(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

const invokedDirectly =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('valuationService.test');
if (invokedDirectly) {
  runValuationServiceStage2A2Tests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
