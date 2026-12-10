import {
  computeDepreciation,
  computeSegmentedDepreciation,
  runGoldenFixturesTest,
  type AssetFinancialProfile,
  type PeriodCharge,
  type SegmentedFinancialProfile,
} from './depreciationEngine.ts';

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

function assertThrows(fn: () => unknown, message: string): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error(`Expected function to throw (${message}), but it succeeded.`);
}

function assertPeriodsMatchExactly(
  actual: PeriodCharge[],
  expected: PeriodCharge[],
  label: string
): void {
  assertEqual(actual.length, expected.length, `${label} period count`);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i];
    const e = expected[i];
    assertEqual(a.periodIndex, e.periodIndex, `${label} [${i}] periodIndex`);
    assertEqual(a.periodStart, e.periodStart, `${label} [${i}] periodStart`);
    assertEqual(a.periodEnd, e.periodEnd, `${label} [${i}] periodEnd`);
    assertEqual(a.openingNbv, e.openingNbv, `${label} [${i}] openingNbv`);
    assertEqual(a.charge, e.charge, `${label} [${i}] charge`);
    assertEqual(a.accumulatedDepreciation, e.accumulatedDepreciation, `${label} [${i}] accum`);
    assertEqual(a.closingNbv, e.closingNbv, `${label} [${i}] closingNbv`);
  }
}

function effectiveMonthOf(dateStr: string): string {
  return `${dateStr.slice(0, 7)}-01`;
}

export function runSegmentedDepreciationTests(): void {
  // 0. Existing Golden Fixtures TV-1 through TV-8 must still pass 100%
  const golden = runGoldenFixturesTest();
  assert(golden.allPassed, 'Golden fixtures TV-1..TV-8 failed');
  for (const r of golden.results) {
    assert(r.passed && r.difference === 0, `Golden fixture ${r.name} diff=${r.difference}`);
  }
  console.log('[PASS] Golden fixtures TV-1..TV-8 (all balanced, difference=0)');

  // 1. Single-profile parity against computeDepreciation across SLM, WDV, DAILY_PRORATA, legacy, expensed
  const singleProfiles: Array<{ name: string; profile: AssetFinancialProfile; asOfDate: string }> = [
    {
      name: 'TV-1 SLM 60m PER_PERIOD',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 123453,
        residualValue: 4333,
        usefulLifeMonths: 60,
        bookMethod: 'SLM',
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'PER_PERIOD',
      },
      asOfDate: '2027-03-31',
    },
    {
      name: 'TV-2 WDV 40% CUMULATIVE_ONLY',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 123453,
        residualValue: 4333,
        usefulLifeMonths: 60,
        bookMethod: 'WDV',
        bookWdvRate: 0.4,
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'CUMULATIVE_ONLY',
      },
      asOfDate: '2027-03-31',
    },
    {
      name: 'TV-4 DAILY_PRORATA CUMULATIVE_ONLY',
      profile: {
        capitalizationDate: '2025-06-15',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 150000,
        residualValue: 5000,
        usefulLifeMonths: 36,
        bookMethod: 'SLM',
        depreciationStartConvention: 'DAILY_PRORATA',
        depreciationRounding: 'CUMULATIVE_ONLY',
      },
      asOfDate: '2026-06-30',
    },
    {
      name: 'TV-6 EXPENSED',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'EXPENSED',
        depreciableCost: 12000,
        residualValue: 0,
        usefulLifeMonths: 12,
        bookMethod: 'SLM',
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'PER_PERIOD',
      },
      asOfDate: '2026-03-31',
    },
    {
      name: 'TV-7 isDepApplicable=false',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'CAPITALIZED',
        isDepApplicable: false,
        depreciableCost: 500000,
        residualValue: 0,
        usefulLifeMonths: 60,
        bookMethod: 'SLM',
        depreciationStartConvention: 'PUT_TO_USE',
        depreciationRounding: 'PER_PERIOD',
      },
      asOfDate: '2026-03-31',
    },
    {
      name: 'TV-8 Legacy opening balance',
      profile: {
        capitalizationDate: '2022-04-01',
        inServiceDate: '2022-04-01',
        capitalizationBasis: 'CAPITALIZED',
        isDepApplicable: true,
        depreciableCost: 100000,
        residualValue: 5000,
        usefulLifeMonths: 60,
        bookMethod: 'SLM',
        depreciationStartConvention: 'FULL_MONTH',
        depreciationRounding: 'PER_PERIOD',
        openingAccumulatedDepreciation: 57000,
        openingBalanceAsOf: '2025-03-31',
      },
      asOfDate: '2026-03-31',
    },
  ];

  for (const item of singleProfiles) {
    const single = computeDepreciation(item.profile, item.asOfDate);
    const segmented = computeSegmentedDepreciation(
      [
        {
          ...item.profile,
          profileRevision: 1,
          effectiveFrom: effectiveMonthOf(item.profile.capitalizationDate),
        },
      ],
      item.asOfDate
    );
    assertEqual(segmented.accumulatedDepreciation, single.accumulatedDepreciation, `${item.name} accum`);
    assertEqual(segmented.netBookValue, single.netBookValue, `${item.name} nbv`);
    assertEqual(segmented.reconciliation.scheduleTotalCharge, single.reconciliation.scheduleTotalCharge, `${item.name} schedTotal`);
    assertEqual(segmented.reconciliation.fyTotalCharge, single.reconciliation.fyTotalCharge, `${item.name} fyTotal`);
    assertEqual(segmented.reconciliation.difference, 0, `${item.name} diff`);
    assertEqual(segmented.remainingLifeMonths, single.remainingLifeMonths, `${item.name} remainingLife`);
    assertEqual(segmented.monthlyChargeRate, single.monthlyChargeRate, `${item.name} monthlyChargeRate`);
    assertPeriodsMatchExactly(segmented.monthlySchedule, single.monthlySchedule, item.name);
  }
  console.log('[PASS] Test 1: Single-profile parity against computeDepreciation');

  // Common baseline profile for transitions
  const baseRev1: SegmentedFinancialProfile = {
    assetId: 101,
    profileRevision: 1,
    effectiveFrom: '2025-04-01',
    capitalizationDate: '2025-04-01',
    capitalizationBasis: 'CAPITALIZED',
    isDepApplicable: true,
    depreciableCost: 100000,
    residualValue: 10000,
    usefulLifeMonths: 60,
    bookMethod: 'SLM',
    bookWdvRate: 0.4,
    depreciationStartConvention: 'FULL_MONTH',
    depreciationRounding: 'PER_PERIOD',
    currencyCode: 'INR',
  };
  // 12 months of SLM: (100000 - 10000)/60 = 1500/month -> Year 1 accum = 18000, NBV = 82000
  const baselineSingle = computeDepreciation(baseRev1, '2026-03-31');
  assertEqual(baselineSingle.accumulatedDepreciation, 18000, 'Baseline Y1 accum');
  assertEqual(baselineSingle.netBookValue, 82000, 'Baseline Y1 NBV');

  // 2. SLM to WDV transition
  const slmToWdvRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    bookMethod: 'WDV',
    bookWdvRate: 0.36, // 3% per month exact
  };
  const slmToWdvRes = computeSegmentedDepreciation([baseRev1, slmToWdvRev2], '2026-05-31');
  assertPeriodsMatchExactly(
    slmToWdvRes.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'SLM->WDV historical Y1'
  );
  // Month 13 (Apr 2026): 82000 * 0.03 = 2460 -> accum = 20460, NBV = 79540
  assertEqual(slmToWdvRes.monthlySchedule[12].openingNbv, 82000, 'SLM->WDV M13 openingNbv');
  assertEqual(slmToWdvRes.monthlySchedule[12].charge, 2460, 'SLM->WDV M13 charge');
  // Month 14 (May 2026): 79540 * 0.03 = 2386.20 -> accum = 22846.20, NBV = 77153.80
  assertEqual(slmToWdvRes.monthlySchedule[13].charge, 2386.2, 'SLM->WDV M14 charge');
  assertEqual(slmToWdvRes.accumulatedDepreciation, 22846.2, 'SLM->WDV M14 accum');
  assertEqual(slmToWdvRes.netBookValue, 77153.8, 'SLM->WDV M14 NBV');
  assertEqual(slmToWdvRes.reconciliation.difference, 0, 'SLM->WDV diff');
  console.log('[PASS] Test 2: SLM to WDV transition');

  // 3. WDV to SLM transition
  const wdvRev1: SegmentedFinancialProfile = {
    ...baseRev1,
    bookMethod: 'WDV',
    bookWdvRate: 0.36,
  };
  const wdvBaseline = computeDepreciation(wdvRev1, '2026-03-31');
  const wdvToSlmRev2: SegmentedFinancialProfile = {
    ...wdvRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    bookMethod: 'SLM',
  };
  const wdvToSlmEnd = computeSegmentedDepreciation([wdvRev1, wdvToSlmRev2], '2030-03-31');
  assertPeriodsMatchExactly(
    wdvToSlmEnd.monthlySchedule.slice(0, 12),
    wdvBaseline.monthlySchedule.slice(0, 12),
    'WDV->SLM historical Y1'
  );
  // Remaining base after Y1 distributed over 48 remaining months, converging to residualValue 10000
  assertEqual(wdvToSlmEnd.accumulatedDepreciation, 90000, 'WDV->SLM end accum');
  assertEqual(wdvToSlmEnd.netBookValue, 10000, 'WDV->SLM end NBV');
  assertEqual(wdvToSlmEnd.monthlySchedule.length, 60, 'WDV->SLM schedule length');
  assertEqual(wdvToSlmEnd.reconciliation.difference, 0, 'WDV->SLM diff');
  console.log('[PASS] Test 3: WDV to SLM transition');

  // 4. Useful-life revision (extension 60 -> 84 months, contraction 60 -> 36 months)
  const lifeExtRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    usefulLifeMonths: 84,
  };
  const lifeExtRes = computeSegmentedDepreciation([baseRev1, lifeExtRev2], '2032-03-31');
  assertPeriodsMatchExactly(
    lifeExtRes.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'Life ext historical Y1'
  );
  // Elapsed = 12 -> remaining = 84 - 12 = 72 months -> (82000 - 10000) / 72 = 1000/month exact!
  assertEqual(lifeExtRes.monthlySchedule.length, 84, 'Life ext total schedule months (elapsed 12 + 72)');
  assertEqual(lifeExtRes.monthlySchedule[12].charge, 1000, 'Life ext M13 charge');
  assertEqual(lifeExtRes.accumulatedDepreciation, 90000, 'Life ext end accum');
  assertEqual(lifeExtRes.netBookValue, 10000, 'Life ext end NBV');

  const lifeShortRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    usefulLifeMonths: 36,
  };
  const lifeShortRes = computeSegmentedDepreciation([baseRev1, lifeShortRev2], '2028-03-31');
  // Elapsed = 12 -> remaining = 36 - 12 = 24 months -> 72000 / 24 = 3000/month exact!
  assertEqual(lifeShortRes.monthlySchedule.length, 36, 'Life short total months');
  assertEqual(lifeShortRes.monthlySchedule[12].charge, 3000, 'Life short M13 charge');
  assertEqual(lifeShortRes.netBookValue, 10000, 'Life short end NBV');
  console.log('[PASS] Test 4: Useful-life revision (extension & contraction using elapsed months)');

  // 5. Residual-value revision (both lower 10000->2800 and higher above NBV 10000->85000)
  const residDownRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    residualValue: 2800,
  };
  const residDownRes = computeSegmentedDepreciation([baseRev1, residDownRev2], '2030-03-31');
  assertPeriodsMatchExactly(
    residDownRes.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'Residual down historical Y1'
  );
  // Carrying NBV = 82000, new residual = 2800 -> remaining 79200 / 48 = 1650/month exact!
  assertEqual(residDownRes.monthlySchedule[12].charge, 1650, 'Residual down M13 charge');
  assertEqual(residDownRes.accumulatedDepreciation, 97200, 'Residual down end accum');
  assertEqual(residDownRes.netBookValue, 2800, 'Residual down end NBV');

  const residUpRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    residualValue: 85000,
  };
  const residUpRes = computeSegmentedDepreciation([baseRev1, residUpRev2], '2027-03-31');
  assertPeriodsMatchExactly(
    residUpRes.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'Residual up historical Y1'
  );
  // Accumulated stays preserved at 18000 (not reversed), zero further depreciation, NBV floored at 85000
  assertEqual(residUpRes.accumulatedDepreciation, 18000, 'Residual up preserves historical accum');
  assertEqual(residUpRes.netBookValue, 85000, 'Residual up floors NBV at new residual');
  assertEqual(residUpRes.reconciliation.difference, 0, 'Residual up diff');
  console.log('[PASS] Test 5: Residual-value revision (downward & upward above carrying value)');

  // 6. Depreciable-cost revision (increase 100000->124000 and sharp decrease 100000->25000)
  const costUpRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    depreciableCost: 124000,
  };
  const costUpRes = computeSegmentedDepreciation([baseRev1, costUpRev2], '2026-04-30');
  assertPeriodsMatchExactly(
    costUpRes.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'Cost up historical Y1'
  );
  // Prospective opening NBV at M13 = 124000 - 18000 = 106000; remaining base = 96000 / 48 = 2000/month
  assertEqual(costUpRes.monthlySchedule[12].openingNbv, 106000, 'Cost up M13 openingNbv');
  assertEqual(costUpRes.monthlySchedule[12].charge, 2000, 'Cost up M13 charge');
  assertEqual(costUpRes.accumulatedDepreciation, 20000, 'Cost up M13 accum');
  assertEqual(costUpRes.netBookValue, 104000, 'Cost up M13 NBV');
  assertEqual(costUpRes.reconciliation.difference, 0, 'Cost up M13 diff');

  const costDropRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    depreciableCost: 25000,
    residualValue: 10000,
  };
  const costDropRes = computeSegmentedDepreciation([baseRev1, costDropRev2], '2026-06-30');
  assertPeriodsMatchExactly(
    costDropRes.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'Cost drop historical Y1'
  );
  // New cost 25000 - preserved accum 18000 = 7000 < residual 10000 -> floored at 10000, zero new charges
  assertEqual(costDropRes.accumulatedDepreciation, 18000, 'Cost drop preserves prior accum');
  assertEqual(costDropRes.netBookValue, 10000, 'Cost drop floors NBV at residual');
  assertEqual(costDropRes.reconciliation.difference, 0, 'Cost drop diff');
  console.log('[PASS] Test 6: Depreciable-cost revision (preserves historical accum, prospective carrying value)');

  // 7. EXPENSED / depreciation-not-applicable transitions
  const expensedRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    capitalizationBasis: 'EXPENSED',
  };
  const expensedRes = computeSegmentedDepreciation([baseRev1, expensedRev2], '2026-09-30');
  assertPeriodsMatchExactly(
    expensedRes.monthlySchedule,
    baselineSingle.monthlySchedule.slice(0, 12),
    'EXPENSED transition keeps only historical Y1 periods'
  );
  assertEqual(expensedRes.accumulatedDepreciation, 18000, 'EXPENSED preserves prior accum');
  assertEqual(expensedRes.isDepApplicable, false, 'EXPENSED marks inactive from effective date');
  assertEqual(expensedRes.monthlyChargeRate, 0, 'EXPENSED monthlyChargeRate=0');
  assertEqual(expensedRes.reconciliation.difference, 0, 'EXPENSED transition diff');

  // Re-enabled capitalized segment after 6-month suspension (isDepApplicable: false -> true)
  const suspendedRev2: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    isDepApplicable: false,
  };
  const resumedRev3: SegmentedFinancialProfile = {
    ...baseRev1,
    profileRevision: 3,
    effectiveFrom: '2026-10-01',
    isDepApplicable: true,
  };
  const pauseResumeRes = computeSegmentedDepreciation(
    [baseRev1, suspendedRev2, resumedRev3],
    '2030-03-31'
  );
  // 12 months active + 6 months paused + 42 remaining months active = 54 scheduled periods, full residual convergence
  assertEqual(pauseResumeRes.monthlySchedule.length, 54, 'Pause->resume total generated periods');
  assertEqual(pauseResumeRes.monthlySchedule[12].periodStart, '2026-10-01', 'Pause->resume skips Apr-Sep 2026');
  assertEqual(pauseResumeRes.accumulatedDepreciation, 90000, 'Pause->resume end accum');
  assertEqual(pauseResumeRes.netBookValue, 10000, 'Pause->resume end NBV');
  assertEqual(pauseResumeRes.reconciliation.difference, 0, 'Pause->resume diff');
  console.log('[PASS] Test 7: EXPENSED & isDepApplicable=false transitions');

  // 8. Two or more successive revisions (Rev 1 -> Rev 2 -> Rev 3 -> Rev 4)
  const multiRev1 = baseRev1; // Apr 2025..Mar 2026 (12m): SLM 60m, cost 100k, resid 10k -> accum=18000, NBV=82000
  const multiRev2: SegmentedFinancialProfile = {
    ...multiRev1,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    bookMethod: 'WDV',
    bookWdvRate: 0.36, // Apr 2026..Mar 2027 (12m WDV)
  };
  const multiRev3: SegmentedFinancialProfile = {
    ...multiRev2,
    profileRevision: 3,
    effectiveFrom: '2027-04-01',
    bookMethod: 'SLM',
    depreciableCost: 120000, // +20k cost addition
    residualValue: 12000,
    usefulLifeMonths: 72, // +12m life extension (elapsed=24, remaining=48)
  };
  const multiRev4: SegmentedFinancialProfile = {
    ...multiRev3,
    profileRevision: 4,
    effectiveFrom: '2028-04-01',
    depreciationRounding: 'CUMULATIVE_ONLY', // switch rounding mode prospectively
  };

  const snap2Revs = computeSegmentedDepreciation([multiRev1, multiRev2], '2027-03-31');
  const snap3Revs = computeSegmentedDepreciation([multiRev1, multiRev2, multiRev3], '2028-03-31');
  const snap4Revs = computeSegmentedDepreciation([multiRev1, multiRev2, multiRev3, multiRev4], '2031-03-31');

  assertPeriodsMatchExactly(
    snap4Revs.monthlySchedule.slice(0, 12),
    baselineSingle.monthlySchedule.slice(0, 12),
    'Multi-rev seg1 immutable'
  );
  assertPeriodsMatchExactly(
    snap4Revs.monthlySchedule.slice(0, 24),
    snap2Revs.monthlySchedule.slice(0, 24),
    'Multi-rev seg1+2 immutable'
  );
  assertPeriodsMatchExactly(
    snap4Revs.monthlySchedule.slice(0, 36),
    snap3Revs.monthlySchedule.slice(0, 36),
    'Multi-rev seg1+2+3 immutable'
  );
  assertEqual(snap4Revs.accumulatedDepreciation, 108000, 'Multi-rev final accum (120k - 12k)');
  assertEqual(snap4Revs.netBookValue, 12000, 'Multi-rev final NBV');
  assertEqual(snap4Revs.reconciliation.difference, 0, 'Multi-rev final diff');
  assertEqual(snap4Revs.segments?.length, 4, 'Multi-rev segment summaries count');
  console.log('[PASS] Test 8: Four successive revisions with full historical period immutability');

  // 9. Invalid, mid-month, out-of-order, and duplicate effectiveFrom validation
  assertThrows(() => computeSegmentedDepreciation([], '2026-03-31'), 'empty profile array');
  assertThrows(
    () => computeSegmentedDepreciation([{ ...baseRev1, effectiveFrom: '2025-04-15' }], '2026-03-31'),
    'mid-month effectiveFrom'
  );
  assertThrows(
    () => computeSegmentedDepreciation([{ ...baseRev1, effectiveFrom: '2025-13-01' }], '2026-03-31'),
    'invalid month 13'
  );
  assertThrows(
    () => computeSegmentedDepreciation([{ ...baseRev1, effectiveFrom: '2025-00-01' }], '2026-03-31'),
    'invalid month 00'
  );
  assertThrows(
    () => computeSegmentedDepreciation([{ ...baseRev1, effectiveFrom: 'not-a-date' }], '2026-03-31'),
    'malformed effectiveFrom'
  );
  assertThrows(
    () =>
      computeSegmentedDepreciation(
        [
          { ...baseRev1, profileRevision: 2, effectiveFrom: '2026-04-01', usefulLifeMonths: 48 },
          { ...baseRev1, profileRevision: 2, effectiveFrom: '2026-04-01', usefulLifeMonths: 60 },
        ],
        '2026-06-30'
      ),
    'conflicting duplicate (effectiveFrom, profileRevision)'
  );

  // Valid duplicate effectiveFrom resolution: highest profileRevision wins + identical duplicate deduplicates + unsorted input order sorts cleanly
  const dupResolved = computeSegmentedDepreciation(
    [
      slmToWdvRev2, // out-of-order input (Rev 2 first)
      { ...baseRev1, profileRevision: 1, effectiveFrom: '2026-04-01', usefulLifeMonths: 99 }, // superseded by Rev 2 on same date
      baseRev1,
      baseRev1, // exact identical duplicate allowed
    ],
    '2026-05-31'
  );
  assertEqual(dupResolved.accumulatedDepreciation, 22846.2, 'Duplicate-date highest profileRevision resolution');
  assertEqual(dupResolved.method, 'WDV', 'Highest profileRevision method selected');
  console.log('[PASS] Test 9: Invalid/mid-month rejection & duplicate/sorting rules');

  // 10. Historical as-of-date calculations before and after a revision
  const beforeRev2 = computeSegmentedDepreciation([multiRev1, multiRev2, multiRev3], '2026-01-31');
  const singleBefore = computeDepreciation(multiRev1, '2026-01-31');
  assertEqual(beforeRev2.accumulatedDepreciation, singleBefore.accumulatedDepreciation, 'asOf before Rev2 accum');
  assertEqual(beforeRev2.netBookValue, singleBefore.netBookValue, 'asOf before Rev2 NBV');
  assertEqual(beforeRev2.method, 'SLM', 'asOf before Rev2 active method');
  assertEqual(beforeRev2.depreciableCost, 100000, 'asOf before Rev2 active cost');
  assertEqual(beforeRev2.usefulLifeMonths, 60, 'asOf before Rev2 active usefulLifeMonths');
  assertEqual(beforeRev2.reconciliation.scheduleTotalCharge, singleBefore.reconciliation.scheduleTotalCharge, 'asOf before Rev2 schedTotal');
  assertEqual(beforeRev2.reconciliation.fyTotalCharge, singleBefore.reconciliation.fyTotalCharge, 'asOf before Rev2 fyTotal');
  assertEqual(beforeRev2.reconciliation.difference, 0, 'asOf before Rev2 diff');

  const afterRev2 = computeSegmentedDepreciation([multiRev1, multiRev2, multiRev3], '2026-09-30');
  assertEqual(afterRev2.method, 'WDV', 'asOf during Rev2 active method');
  assertEqual(afterRev2.reconciliation.difference, 0, 'asOf during Rev2 diff');
  const afterRev3 = computeSegmentedDepreciation([multiRev1, multiRev2, multiRev3], '2027-06-30');
  assertEqual(afterRev3.method, 'SLM', 'asOf during Rev3 active method');
  assertEqual(afterRev3.depreciableCost, 120000, 'asOf during Rev3 active cost');
  assertEqual(afterRev3.residualValue, 12000, 'asOf during Rev3 active residual');
  assertEqual(afterRev3.reconciliation.difference, 0, 'asOf during Rev3 diff');
  console.log('[PASS] Test 10: Historical asOfDate before and after revisions');

  // 11. Carry-forward of accumulated depreciation and NBV across segment boundaries
  const segs = snap4Revs.segments!;
  for (let i = 0; i < segs.length - 1; i++) {
    assertEqual(
      segs[i + 1].openingAccumulatedDepreciation,
      segs[i].closingAccumulatedDepreciation,
      `Segment ${i}->${i + 1} accum carry-forward`
    );
  }
  assertEqual(segs[1].openingNbv, segs[0].closingNbv, 'Segment 0->1 unchanged cost NBV continuity');
  assertEqual(segs[2].openingNbv, 120000 - segs[1].closingAccumulatedDepreciation, 'Segment 1->2 prospective cost NBV');
  assertEqual(segs[3].openingNbv, segs[2].closingNbv, 'Segment 2->3 NBV continuity');
  console.log('[PASS] Test 11: Carry-forward of accumulated depreciation and NBV across segments');

  // 12. PER_PERIOD and CUMULATIVE_ONLY modes across revisions
  const r1PerPeriod: SegmentedFinancialProfile = {
    ...baseRev1,
    depreciableCost: 123453,
    residualValue: 4333,
    usefulLifeMonths: 60,
    bookMethod: 'SLM',
    depreciationRounding: 'PER_PERIOD',
  };
  const r2CumOnly: SegmentedFinancialProfile = {
    ...r1PerPeriod,
    profileRevision: 2,
    effectiveFrom: '2026-04-01',
    depreciationRounding: 'CUMULATIVE_ONLY',
  };
  const perToCum = computeSegmentedDepreciation([r1PerPeriod, r2CumOnly], '2030-03-31');
  assertEqual(perToCum.accumulatedDepreciation, 119120, 'PER_PERIOD->CUMULATIVE_ONLY final accum');
  assertEqual(perToCum.netBookValue, 4333, 'PER_PERIOD->CUMULATIVE_ONLY final NBV');
  assertEqual(perToCum.reconciliation.difference, 0, 'PER_PERIOD->CUMULATIVE_ONLY diff');
  // Compare against PER_PERIOD->PER_PERIOD in month 15 (3 months into segment 2): CUMULATIVE_ONLY avoids rounding drift
  const perToPer = computeSegmentedDepreciation([r1PerPeriod], '2026-06-30');
  const perToCumMid = computeSegmentedDepreciation([r1PerPeriod, r2CumOnly], '2026-06-30');
  assertEqual(perToPer.reconciliation.difference, 0, 'PER_PERIOD M15 diff');
  assertEqual(perToCumMid.reconciliation.difference, 0, 'PER_PERIOD->CUMULATIVE_ONLY M15 diff');
  // Also test CUMULATIVE_ONLY -> PER_PERIOD across SLM & WDV
  const cumToPer = computeSegmentedDepreciation(
    [
      { ...r1PerPeriod, depreciationRounding: 'CUMULATIVE_ONLY' },
      {
        ...r1PerPeriod,
        profileRevision: 2,
        effectiveFrom: '2026-04-01',
        bookMethod: 'WDV',
        bookWdvRate: 0.4,
        depreciationRounding: 'PER_PERIOD',
      },
      {
        ...r1PerPeriod,
        profileRevision: 3,
        effectiveFrom: '2027-04-01',
        bookMethod: 'SLM',
        depreciationRounding: 'CUMULATIVE_ONLY',
      },
    ],
    '2030-03-31'
  );
  assertEqual(cumToPer.accumulatedDepreciation, 119120, 'CUMULATIVE_ONLY->WDV PER_PERIOD->SLM CUMULATIVE_ONLY final accum');
  assertEqual(cumToPer.netBookValue, 4333, 'CUMULATIVE_ONLY->WDV->SLM final NBV');
  assertEqual(cumToPer.reconciliation.difference, 0, 'CUMULATIVE_ONLY->WDV->SLM diff');
  console.log('[PASS] Test 12: PER_PERIOD and CUMULATIVE_ONLY modes across revisions');
  console.log('\nALL STAGE 2A.1b SEGMENTED DEPRECIATION TESTS PASSED.');
}

// Execute when run directly via tsx/node
const invokedDirectly =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('depreciationEngine.segmented.test');
if (invokedDirectly) {
  runSegmentedDepreciationTests();
}
