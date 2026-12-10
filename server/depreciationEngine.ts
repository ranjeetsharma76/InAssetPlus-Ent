/**
 * InAsset Single Authoritative Depreciation Engine
 * Conforms to 05_DEPRECIATION_AND_FINANCIAL_SPEC.md & 03_TECHNICAL_REQUIREMENTS.md
 * 
 * Rules:
 * 1. Single function for all screens, exports, and snapshot closes.
 * 2. Precision arithmetic with currency minor-unit scale (AwayFromZero).
 * 3. Never let accumulated depreciation exceed depreciable_amount.
 * 4. Never let NBV drop below residual_value.
 * 5. Expensed / Non-capitalized assets always return zero depreciation.
 */

export interface AssetFinancialProfile {
  assetId?: number;
  capitalizationDate: string; // ISO date YYYY-MM-DD
  inServiceDate?: string | null;
  capitalizationBasis: 'CAPITALIZED' | 'EXPENSED';
  isDepApplicable?: boolean; // Stage 3: False disables Book & Tax depreciation
  depreciableCost: number; // Stored as decimal string in DB, parsed to number
  residualValue: number;
  usefulLifeMonths: number;
  bookMethod: 'SLM' | 'WDV';
  bookWdvRate?: number | null; // e.g. 0.40 for 40%
  wdvMode?: 'MONTHLY_SIMPLE' | 'ANNUAL_COMPOUND_MONTHLY';
  extraShiftMode?: 'SINGLE' | 'DOUBLE' | 'TRIPLE' | 'NESD';
  depreciationStartConvention: 'NEXT_MONTH' | 'FULL_MONTH' | 'HALF_MONTH' | 'DAILY_PRORATA' | 'PUT_TO_USE';
  depreciationRounding: 'PER_PERIOD' | 'CUMULATIVE_ONLY';
  openingAccumulatedDepreciation?: number; // Stage 3 / Wave 6B: Legacy migration opening accumulated dep
  openingBalanceAsOf?: string | null; // Stage 3 / Wave 6B: Legacy opening balance cutoff date (YYYY-MM-DD)
  remainingUsefulLifeMonths?: number | null; // Wave 6B: Explicit remaining useful life after opening balance cutoff
  expectedLifeEndDate?: string | null; // Stage 3: Optional explicit expected life end date
  currencyCode?: string;
  minorUnit?: number;
}

export interface PeriodCharge {
  periodIndex: number;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  openingNbv: number;
  charge: number;
  accumulatedDepreciation: number;
  closingNbv: number;
}

export interface FyPeriodCharge {
  fiscalYear: string; // e.g. '2025-26'
  periodStart: string;
  periodEnd: string;
  openingNbv: number;
  charge: number;
  accumulatedDepreciation: number;
  closingNbv: number;
}

export interface SegmentedFinancialProfile extends AssetFinancialProfile {
  profileRevision: number;
  effectiveFrom: string; // YYYY-MM-01
}

export interface DepreciationSegmentSummary {
  profileRevision: number;
  effectiveFrom: string;
  segmentStart: string;
  segmentEnd: string | null;
  method: 'SLM' | 'WDV';
  isDepApplicable: boolean;
  depreciationRounding: 'PER_PERIOD' | 'CUMULATIVE_ONLY';
  depreciableCost: number;
  residualValue: number;
  usefulLifeMonths: number;
  openingAccumulatedDepreciation: number;
  openingNbv: number;
  closingAccumulatedDepreciation: number;
  closingNbv: number;
  periodsGenerated: number;
}

export interface DepreciationResult {
  assetId?: number;
  asOfDate: string;
  method: 'SLM' | 'WDV';
  currencyCode: string;
  engineVersion: string;
  isDepApplicable: boolean;
  capitalizationDate: string;
  depreciationStartDate: string;
  depreciationEndDate: string;
  expectedLifeEndDate: string;
  acquisitionCost: number;
  depreciableCost: number;
  residualValue: number;
  depreciableAmount: number;
  openingAccumulatedDepreciation: number;
  openingWdv: number;
  openingBalanceAsOf: string | null;
  usefulLifeMonths: number;
  remainingLifeMonths: number;
  isFullyDepreciated: boolean;
  accumulatedDepreciation: number;
  netBookValue: number;
  monthlyChargeRate: number;
  monthlySchedule: PeriodCharge[];
  fySchedule: FyPeriodCharge[];
  segments?: DepreciationSegmentSummary[];
  reconciliation: {
    summaryAccumulated: number;
    openingAccumulated: number;
    scheduleTotalCharge: number;
    fyTotalCharge: number;
    closingNbv: number;
    expectedClosingNbv?: number;
    fyDifference?: number;
    nbvDifference?: number;
    isBalanced: boolean;
    difference: number;
  };
}

export const ENGINE_VERSION = '1.2.0-inasset-authoritative';

/**
 * Decimal rounder using IEEE-754-safe midpoint AwayFromZero
 */
export function roundToMinor(value: number, minorUnit = 2): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const scale = Math.max(0, Math.trunc(Number(minorUnit) || 0));
  const sign = value < 0 ? -1 : 1;
  const absStr = Math.abs(value).toString();

  const [mantissa, expPart] = absStr.toLowerCase().split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  const digitsRaw = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  const shift = exp - fracLen + scale;

  let intPartStr = '0';
  let fracPartStr = '';
  if (shift >= 0) {
    intPartStr = digitsRaw + '0'.repeat(shift);
  } else {
    const splitPos = digitsRaw.length + shift;
    if (splitPos > 0) {
      intPartStr = digitsRaw.slice(0, splitPos);
      fracPartStr = digitsRaw.slice(splitPos);
    } else {
      intPartStr = '0';
      fracPartStr = '0'.repeat(-splitPos) + digitsRaw;
    }
  }

  let intVal = Number(intPartStr || '0');
  if (fracPartStr.length > 0 && fracPartStr[0] >= '5') {
    intVal += 1;
  }

  if (intVal === 0) return 0;
  if (scale === 0) return sign * intVal;
  return Number(`${sign < 0 ? '-' : ''}${intVal}e-${scale}`);
}

/**
 * Format currency amount with fixed decimals
 */
export function formatCurrencyAmount(value: number, minorUnit = 2): string {
  const scale = Math.max(0, Math.trunc(Number(minorUnit) || 0));
  return roundToMinor(value, scale).toFixed(scale);
}

/**
 * Parse ISO date string to Date object at UTC midnight
 */
function parseDateUtc(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

const SHORT_MONTHS_UTC = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

/**
 * Format Date object to YYYY-MM-DD
 */
function formatDateUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Fast UTC "Mon YYYY" formatter equivalent to
 * d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
 * without constructing an Intl.DateTimeFormat instance per monthly period.
 */
function formatShortMonthYearUtc(d: Date): string {
  return `${SHORT_MONTHS_UTC[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Computes Expected Life End Date from start date + usefulLifeMonths (inclusive term ending day before anniversary)
 */
export function calculateExpectedLifeEndDate(startDateStr: string, usefulLifeMonths: number): string {
  if (!startDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(startDateStr)) return startDateStr;
  const d = parseDateUtc(startDateStr);
  d.setUTCMonth(d.getUTCMonth() + Math.max(1, Number(usefulLifeMonths) || 1));
  d.setUTCDate(d.getUTCDate() - 1);
  return formatDateUtc(d);
}

/**
 * Calculate effective depreciation start date based on convention
 */
export function calculateDepreciationStartDate(
  profile: AssetFinancialProfile
): { startDate: Date; firstMonthProration: number } {
  const capDate = parseDateUtc(profile.capitalizationDate);
  const inServiceDate = profile.inServiceDate ? parseDateUtc(profile.inServiceDate) : capDate;

  const y = capDate.getUTCFullYear();
  const m = capDate.getUTCMonth(); // 0-indexed
  const d = capDate.getUTCDate();

  switch (profile.depreciationStartConvention) {
    case 'NEXT_MONTH': {
      // 1st of month following capitalization
      const nextMonth = new Date(Date.UTC(y, m + 1, 1));
      return { startDate: nextMonth, firstMonthProration: 1.0 };
    }
    case 'FULL_MONTH': {
      // 1st of capitalization month with full charge
      const firstOfMonth = new Date(Date.UTC(y, m, 1));
      return { startDate: firstOfMonth, firstMonthProration: 1.0 };
    }
    case 'HALF_MONTH': {
      // 1st of capitalization month, but 50% charge for first month
      const firstOfMonth = new Date(Date.UTC(y, m, 1));
      return { startDate: firstOfMonth, firstMonthProration: 0.5 };
    }
    case 'DAILY_PRORATA': {
      const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      const remainingDays = daysInMonth - d + 1;
      const proration = Math.max(0, Math.min(1, remainingDays / daysInMonth));
      const firstOfMonth = new Date(Date.UTC(y, m, 1));
      return { startDate: firstOfMonth, firstMonthProration: proration };
    }
    case 'PUT_TO_USE': {
      const iy = inServiceDate.getUTCFullYear();
      const im = inServiceDate.getUTCMonth();
      const id = inServiceDate.getUTCDate();
      const daysInMonth = new Date(Date.UTC(iy, im + 1, 0)).getUTCDate();
      const remainingDays = daysInMonth - id + 1;
      const proration = Math.max(0, Math.min(1, remainingDays / daysInMonth));
      const firstOfMonth = new Date(Date.UTC(iy, im, 1));
      return { startDate: firstOfMonth, firstMonthProration: proration };
    }
    default: {
      const nextMonth = new Date(Date.UTC(y, m + 1, 1));
      return { startDate: nextMonth, firstMonthProration: 1.0 };
    }
  }
}

/**
 * Returns Indian Fiscal Year label for a given date (e.g. 2025-04-15 -> '2025-26', 2026-02-10 -> '2025-26')
 */
export function getFiscalYear(date: Date): { code: string; startYear: number } {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1; // 1-12
  const startYear = m >= 4 ? y : y - 1;
  const endYearShort = String((startYear + 1) % 100).padStart(2, '0');
  return { code: `${startYear}-${endYearShort}`, startYear };
}

/**
 * Compute Depreciation Result for an asset at a given asOfDate and method.
 * This is the SINGLE AUTHORITATIVE function mandated by the spec (FR-F-001, FR-F-002).
 */
export function computeDepreciation(
  profile: AssetFinancialProfile,
  asOfDateStr: string,
  overrideMethod?: 'SLM' | 'WDV'
): DepreciationResult {
  const method = overrideMethod || profile.bookMethod;
  const currencyCode = profile.currencyCode || 'INR';
  const minorUnit = profile.minorUnit ?? 2;
  const asOfDate = parseDateUtc(asOfDateStr);

  const depreciableCost = roundToMinor(Number(profile.depreciableCost) || 0, minorUnit);
  const residualValue = roundToMinor(Number(profile.residualValue) || 0, minorUnit);
  const depreciableAmount = Math.max(0, roundToMinor(depreciableCost - residualValue, minorUnit));
  const usefulLifeMonths = Math.max(1, Number(profile.usefulLifeMonths) || 1);
  const isDepApplicable = profile.isDepApplicable !== false && profile.capitalizationBasis !== 'EXPENSED';
  const lifeAnchorDate = profile.inServiceDate || profile.capitalizationDate;
  const expectedLifeEndDate =
    profile.expectedLifeEndDate || calculateExpectedLifeEndDate(lifeAnchorDate, usefulLifeMonths);

  // Expensed or Non-Depreciable (IsDepApplicable = No) assets accrue zero depreciation
  if (!isDepApplicable) {
    return {
      assetId: profile.assetId,
      asOfDate: asOfDateStr,
      method,
      currencyCode,
      engineVersion: ENGINE_VERSION,
      isDepApplicable: false,
      capitalizationDate: profile.capitalizationDate,
      depreciationStartDate: profile.inServiceDate || profile.capitalizationDate,
      depreciationEndDate: expectedLifeEndDate,
      expectedLifeEndDate,
      acquisitionCost: depreciableCost,
      depreciableCost,
      residualValue,
      depreciableAmount: 0,
      openingAccumulatedDepreciation: 0,
      openingWdv: depreciableCost,
      openingBalanceAsOf: profile.openingBalanceAsOf || null,
      usefulLifeMonths,
      remainingLifeMonths: 0,
      isFullyDepreciated: false,
      accumulatedDepreciation: 0,
      netBookValue: depreciableCost,
      monthlyChargeRate: 0,
      monthlySchedule: [],
      fySchedule: [],
      reconciliation: {
        summaryAccumulated: 0,
        openingAccumulated: 0,
        scheduleTotalCharge: 0,
        fyTotalCharge: 0,
        closingNbv: depreciableCost,
        expectedClosingNbv: depreciableCost,
        fyDifference: 0,
        nbvDifference: 0,
        isBalanced: true,
        difference: 0,
      },
    };
  }

  const { startDate, firstMonthProration } = calculateDepreciationStartDate(profile);
  const startDateStr = formatDateUtc(startDate);

  // Legacy Migration Opening Balance Handling
  const openingAccum = roundToMinor(
    Math.max(0, Math.min(depreciableAmount, Number(profile.openingAccumulatedDepreciation) || 0)),
    minorUnit
  );
  const openingWdv = roundToMinor(Math.max(residualValue, depreciableCost - openingAccum), minorUnit);
  const openingBalanceAsOf = profile.openingBalanceAsOf || null;

  let resumeStartDate = startDate;
  let elapsedMonthsBeforeResume = 0;
  if (openingAccum > 0 && openingBalanceAsOf && /^\d{4}-\d{2}-\d{2}$/.test(openingBalanceAsOf)) {
    const obDate = parseDateUtc(openingBalanceAsOf);
    const nextMonthAfterOb = new Date(Date.UTC(obDate.getUTCFullYear(), obDate.getUTCMonth() + 1, 1));
    if (nextMonthAfterOb.getTime() > startDate.getTime()) {
      resumeStartDate = nextMonthAfterOb;
      elapsedMonthsBeforeResume = Math.max(
        0,
        (resumeStartDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12 +
          (resumeStartDate.getUTCMonth() - startDate.getUTCMonth())
      );
    }
  }

  const remainingTotalMonths =
    openingAccum > 0 &&
    profile.remainingUsefulLifeMonths !== undefined &&
    profile.remainingUsefulLifeMonths !== null &&
    Number(profile.remainingUsefulLifeMonths) > 0
      ? Math.trunc(Number(profile.remainingUsefulLifeMonths))
      : Math.max(0, usefulLifeMonths - elapsedMonthsBeforeResume);
  const remainingDepreciableBase = Math.max(0, roundToMinor(openingWdv - residualValue, minorUnit));

  // Calculate Schedule II extra shift multiplier (Part C Note 7: Double=+50%, Triple=+100%, NESD=1x)
  const shiftMode = String(profile.extraShiftMode || 'SINGLE').toUpperCase();
  const shiftMultiplier = shiftMode === 'TRIPLE' ? 2.0 : shiftMode === 'DOUBLE' ? 1.5 : 1.0;

  // Calculate standard monthly SLM charge (scaled by shift multiplier where applicable)
  const baseSlmCharge =
    openingAccum > 0 && remainingTotalMonths > 0
      ? roundToMinor(remainingDepreciableBase / remainingTotalMonths, minorUnit)
      : roundToMinor(depreciableAmount / usefulLifeMonths, minorUnit);
  const slmBaseMonthlyCharge =
    shiftMultiplier === 1.0 ? baseSlmCharge : roundToMinor(baseSlmCharge * shiftMultiplier, minorUnit);

  // Derive statutory Schedule II WDV rate r = 1 - (R / C)^(1 / years) if omitted, or apply explicit rate
  const explicitWdv = Number(profile.bookWdvRate);
  let derivedWdvRate = 0.40;
  if (Number.isFinite(explicitWdv) && explicitWdv > 0) {
    derivedWdvRate = explicitWdv;
  } else if (depreciableCost > 0 && usefulLifeMonths > 0) {
    const years = usefulLifeMonths / 12;
    const effectiveResidual = Math.max(1, residualValue > 0 ? residualValue : depreciableCost * 0.05);
    if (effectiveResidual < depreciableCost && years > 0) {
      derivedWdvRate = Math.min(0.95, Math.max(0.01, 1 - Math.pow(effectiveResidual / depreciableCost, 1 / years)));
    }
  }
  const annualWdvRate = Math.min(0.95, derivedWdvRate * shiftMultiplier);
  const wdvMonthlyRate =
    profile.wdvMode === 'ANNUAL_COMPOUND_MONTHLY'
      ? 1 - Math.pow(Math.max(0.0001, 1 - annualWdvRate), 1 / 12)
      : annualWdvRate / 12;

  // Generate monthly schedule from resumeStartDate for remainingTotalMonths
  const isCumulativeOnly = profile.depreciationRounding === 'CUMULATIVE_ONLY';
  const fullMonthlySchedule: PeriodCharge[] = [];
  let currentNbv = openingWdv;
  let runningAccumulated = openingAccum;
  let unroundedWdvNbv = openingWdv;
  let unroundedWdvAccum = openingAccum;

  if (remainingDepreciableBase > 0 && remainingTotalMonths > 0) {
    for (let monthIdx = 0; monthIdx < remainingTotalMonths; monthIdx++) {
      const periodStart = new Date(
        Date.UTC(resumeStartDate.getUTCFullYear(), resumeStartDate.getUTCMonth() + monthIdx, 1)
      );
      const periodEnd = new Date(
        Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() + 1, 0)
      );

      const periodOpeningNbv = currentNbv;
      const proration = monthIdx === 0 && elapsedMonthsBeforeResume === 0 ? firstMonthProration : 1.0;

      let periodCharge = 0;
      if (method === 'SLM') {
        if (isCumulativeOnly) {
          const effectiveUnits =
            monthIdx === remainingTotalMonths - 1
              ? remainingTotalMonths
              : elapsedMonthsBeforeResume === 0
              ? firstMonthProration + monthIdx
              : monthIdx + 1;
          const targetCumTotal =
            monthIdx === remainingTotalMonths - 1
              ? depreciableAmount
              : roundToMinor(
                  openingAccum + (remainingDepreciableBase * effectiveUnits) / remainingTotalMonths,
                  minorUnit
                );
          periodCharge = roundToMinor(Math.max(0, targetCumTotal - runningAccumulated), minorUnit);
        } else {
          periodCharge = roundToMinor(slmBaseMonthlyCharge * proration, minorUnit);
          // Final month adjustment to close any rounding or initial proration gaps
          if (monthIdx === remainingTotalMonths - 1) {
            const remainingDepreciable = Math.max(0, roundToMinor(depreciableAmount - runningAccumulated, minorUnit));
            periodCharge = remainingDepreciable;
          }
        }
      } else {
        if (isCumulativeOnly) {
          const rawWdvCharge = Math.max(
            0,
            Math.min(unroundedWdvNbv - residualValue, unroundedWdvNbv * wdvMonthlyRate * proration)
          );
          unroundedWdvAccum = Math.min(depreciableAmount, unroundedWdvAccum + rawWdvCharge);
          unroundedWdvNbv = Math.max(residualValue, depreciableCost - unroundedWdvAccum);
          const targetCumTotal = Math.min(depreciableAmount, roundToMinor(unroundedWdvAccum, minorUnit));
          periodCharge = roundToMinor(Math.max(0, targetCumTotal - runningAccumulated), minorUnit);
        } else {
          periodCharge = roundToMinor(periodOpeningNbv * wdvMonthlyRate * proration, minorUnit);
        }
      }

      // Cap rules:
      // 1. Cannot depreciate below residualValue
      // 2. Accumulated cannot exceed depreciableAmount
      const maxChargeAllowed = Math.max(0, roundToMinor(periodOpeningNbv - residualValue, minorUnit));
      if (periodCharge > maxChargeAllowed) {
        periodCharge = maxChargeAllowed;
      }

      periodCharge = roundToMinor(periodCharge, minorUnit);
      runningAccumulated = roundToMinor(runningAccumulated + periodCharge, minorUnit);
      currentNbv = roundToMinor(Math.max(residualValue, depreciableCost - runningAccumulated), minorUnit);

      const monthName = formatShortMonthYearUtc(periodStart);

      fullMonthlySchedule.push({
        periodIndex: elapsedMonthsBeforeResume + monthIdx + 1,
        periodLabel: monthName,
        periodStart: formatDateUtc(periodStart),
        periodEnd: formatDateUtc(periodEnd),
        openingNbv: periodOpeningNbv,
        charge: periodCharge,
        accumulatedDepreciation: runningAccumulated,
        closingNbv: currentNbv,
      });

      if (currentNbv <= residualValue && runningAccumulated >= depreciableAmount) {
        break;
      }
    }
  }

  const depreciationEndDate = fullMonthlySchedule.length > 0
    ? fullMonthlySchedule[fullMonthlySchedule.length - 1].periodEnd
    : expectedLifeEndDate || startDateStr;

  // Filter schedule up to asOfDate (ISO YYYY-MM-DD strings compare chronologically)
  const scheduleUpToAsOf = fullMonthlySchedule.filter(
    (p) => p.periodStart <= asOfDateStr
  );

  let accumulatedAtAsOf = openingAccum;
  let nbvAtAsOf = openingWdv;

  if (scheduleUpToAsOf.length > 0) {
    const lastIncludedPeriod = scheduleUpToAsOf[scheduleUpToAsOf.length - 1];
    // Schedule II Note 4: for DAILY_PRORATA assets, prorate a mid-month cutoff (e.g. disposal date)
    if (
      profile.depreciationStartConvention === 'DAILY_PRORATA' &&
      asOfDateStr >= lastIncludedPeriod.periodStart &&
      asOfDateStr < lastIncludedPeriod.periodEnd
    ) {
      const pStartDt = parseDateUtc(lastIncludedPeriod.periodStart);
      const pEndDt = parseDateUtc(lastIncludedPeriod.periodEnd);
      const asOfDt = parseDateUtc(asOfDateStr);
      const totalDaysInMonth = pEndDt.getUTCDate();
      const elapsedDays = Math.max(1, asOfDt.getUTCDate() - pStartDt.getUTCDate() + 1);
      const dayRatio = Math.min(1, elapsedDays / Math.max(1, totalDaysInMonth));
      const proratedCharge = roundToMinor(lastIncludedPeriod.charge * dayRatio, minorUnit);
      const delta = roundToMinor(lastIncludedPeriod.charge - proratedCharge, minorUnit);
      accumulatedAtAsOf = roundToMinor(
        Math.max(openingAccum, lastIncludedPeriod.accumulatedDepreciation - delta),
        minorUnit
      );
      nbvAtAsOf = roundToMinor(
        Math.max(residualValue, depreciableCost - accumulatedAtAsOf),
        minorUnit
      );
    } else {
      accumulatedAtAsOf = lastIncludedPeriod.accumulatedDepreciation;
      nbvAtAsOf = lastIncludedPeriod.closingNbv;
    }
  }

  // Cap safeguards
  accumulatedAtAsOf = Math.min(accumulatedAtAsOf, depreciableAmount);
  nbvAtAsOf = Math.max(residualValue, roundToMinor(depreciableCost - accumulatedAtAsOf, minorUnit));

  const remainingLifeMonths = Math.max(0, remainingTotalMonths - scheduleUpToAsOf.length);
  const isFullyDepreciated = nbvAtAsOf <= residualValue || accumulatedAtAsOf >= depreciableAmount;

  // Aggregate into Financial Years (April to March)
  const fyMap = new Map<string, {
    periodStart: string;
    periodEnd: string;
    openingNbv: number;
    charges: number[];
    closingNbv: number;
  }>();

  for (const period of fullMonthlySchedule) {
    const pStartDate = parseDateUtc(period.periodStart);
    const { code } = getFiscalYear(pStartDate);

    if (!fyMap.has(code)) {
      fyMap.set(code, {
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        openingNbv: period.openingNbv,
        charges: [period.charge],
        closingNbv: period.closingNbv,
      });
    } else {
      const entry = fyMap.get(code)!;
      entry.periodEnd = period.periodEnd;
      entry.charges.push(period.charge);
      entry.closingNbv = period.closingNbv;
    }
  }

  const fySchedule: FyPeriodCharge[] = [];
  let fyRunningAccumulated = openingAccum;
  for (const [fiscalYear, data] of fyMap.entries()) {
    const fyCharge = roundToMinor(data.charges.reduce((acc, c) => acc + c, 0), minorUnit);
    fyRunningAccumulated = roundToMinor(fyRunningAccumulated + fyCharge, minorUnit);
    fySchedule.push({
      fiscalYear,
      periodStart: data.periodStart,
      periodEnd: data.periodEnd,
      openingNbv: data.openingNbv,
      charge: fyCharge,
      accumulatedDepreciation: fyRunningAccumulated,
      closingNbv: data.closingNbv,
    });
  }

  // Four-Way Reconciliation checks on the generated schedule
  // 1. Monthly schedule total through asOfDate
  const scheduleTotalCharge = roundToMinor(
    scheduleUpToAsOf.reduce((acc, p) => acc + p.charge, 0),
    minorUnit
  );

  // 2. Independent FY schedule total through asOfDate (partial FYs exclude periods after asOfDate)
  const asOfMs = asOfDate.getTime();
  const fyTotalCharge = roundToMinor(
    fySchedule.reduce((acc, fy) => {
      const fyStartMs = parseDateUtc(fy.periodStart).getTime();
      const fyEndMs = parseDateUtc(fy.periodEnd).getTime();
      if (fyStartMs > asOfMs) {
        return acc;
      }
      if (fyEndMs <= asOfMs) {
        return acc + fy.charge;
      }
      const partialFyCharge = fullMonthlySchedule.reduce((mAcc, p) => {
        const pStartDate = parseDateUtc(p.periodStart);
        if (getFiscalYear(pStartDate).code === fy.fiscalYear && pStartDate.getTime() <= asOfMs) {
          return mAcc + p.charge;
        }
        return mAcc;
      }, 0);
      return acc + roundToMinor(partialFyCharge, minorUnit);
    }, 0),
    minorUnit
  );

  // 3. Independent identity checks (monthly, FY, and NBV)
  const reconciledAccumulated = roundToMinor(openingAccum + scheduleTotalCharge, minorUnit);
  const scheduleDiff = roundToMinor(Math.abs(accumulatedAtAsOf - reconciledAccumulated), minorUnit);
  const fyDiff = roundToMinor(Math.abs(scheduleTotalCharge - fyTotalCharge), minorUnit);
  const expectedClosingNbv = roundToMinor(
    Math.max(residualValue, roundToMinor(depreciableCost - accumulatedAtAsOf, minorUnit)),
    minorUnit
  );
  const nbvDiff = roundToMinor(Math.abs(nbvAtAsOf - expectedClosingNbv), minorUnit);

  const tolerance = 1.0; // Within ±₹1 per Four-Way Reconciliation gate
  const diff = roundToMinor(Math.max(scheduleDiff, fyDiff, nbvDiff), minorUnit);
  const isBalanced = scheduleDiff <= tolerance && fyDiff <= tolerance && nbvDiff <= tolerance;

  return {
    assetId: profile.assetId,
    asOfDate: asOfDateStr,
    method,
    currencyCode,
    engineVersion: ENGINE_VERSION,
    isDepApplicable: true,
    capitalizationDate: profile.capitalizationDate,
    depreciationStartDate: formatDateUtc(resumeStartDate),
    depreciationEndDate,
    expectedLifeEndDate,
    acquisitionCost: depreciableCost,
    depreciableCost,
    residualValue,
    depreciableAmount,
    openingAccumulatedDepreciation: openingAccum,
    openingWdv,
    openingBalanceAsOf,
    usefulLifeMonths,
    remainingLifeMonths,
    isFullyDepreciated,
    accumulatedDepreciation: accumulatedAtAsOf,
    netBookValue: nbvAtAsOf,
    monthlyChargeRate: isFullyDepreciated
      ? 0
      : method === 'SLM'
      ? slmBaseMonthlyCharge
      : roundToMinor(nbvAtAsOf * wdvMonthlyRate, minorUnit),
    monthlySchedule: fullMonthlySchedule,
    fySchedule,
    reconciliation: {
      summaryAccumulated: accumulatedAtAsOf,
      openingAccumulated: openingAccum,
      scheduleTotalCharge,
      fyTotalCharge,
      closingNbv: nbvAtAsOf,
      expectedClosingNbv,
      fyDifference: fyDiff,
      nbvDifference: nbvDiff,
      isBalanced,
      difference: diff,
    },
  };
}

function isValidEffectiveFromDate(effectiveFrom: string): boolean {
  if (typeof effectiveFrom !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-01$/.exec(effectiveFrom);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return Number.isInteger(year) && year >= 1900 && Number.isInteger(month) && month >= 1 && month <= 12;
}

function isValidIsoDate(dateStr: string): boolean {
  if (typeof dateStr !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addUtcMonths(date: Date, months: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
}

function monthsDiffUtc(fromStart: Date, toStart: Date): number {
  return (toStart.getUTCFullYear() - fromStart.getUTCFullYear()) * 12 + (toStart.getUTCMonth() - fromStart.getUTCMonth());
}

function areSegmentProfilesEqual(a: SegmentedFinancialProfile, b: SegmentedFinancialProfile): boolean {
  return (
    a.assetId === b.assetId &&
    a.capitalizationDate === b.capitalizationDate &&
    (a.inServiceDate ?? null) === (b.inServiceDate ?? null) &&
    a.capitalizationBasis === b.capitalizationBasis &&
    (a.isDepApplicable ?? true) === (b.isDepApplicable ?? true) &&
    Number(a.depreciableCost) === Number(b.depreciableCost) &&
    Number(a.residualValue) === Number(b.residualValue) &&
    Number(a.usefulLifeMonths) === Number(b.usefulLifeMonths) &&
    a.bookMethod === b.bookMethod &&
    (a.bookWdvRate ?? null) === (b.bookWdvRate ?? null) &&
    a.depreciationStartConvention === b.depreciationStartConvention &&
    a.depreciationRounding === b.depreciationRounding &&
    Number(a.openingAccumulatedDepreciation ?? 0) === Number(b.openingAccumulatedDepreciation ?? 0) &&
    (a.openingBalanceAsOf ?? null) === (b.openingBalanceAsOf ?? null) &&
    (a.expectedLifeEndDate ?? null) === (b.expectedLifeEndDate ?? null) &&
    (a.currencyCode ?? 'INR') === (b.currencyCode ?? 'INR') &&
    (a.minorUnit ?? 2) === (b.minorUnit ?? 2) &&
    Number(a.profileRevision) === Number(b.profileRevision) &&
    a.effectiveFrom === b.effectiveFrom
  );
}

/**
 * Pure segmented depreciation calculation supporting multiple effective-dated policy revisions
 * on a single asset. Preserves all prior-segment charges and carries forward accumulated
 * depreciation and closing NBV prospectively into each subsequent segment.
 */
export function computeSegmentedDepreciation(
  profiles: SegmentedFinancialProfile[],
  asOfDateStr: string,
  overrideMethod?: 'SLM' | 'WDV'
): DepreciationResult {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    throw new Error('At least one financial profile revision is required for segmented depreciation calculation.');
  }
  if (!isValidIsoDate(asOfDateStr)) {
    throw new Error(`Invalid asOfDate "${asOfDateStr}". Expected valid YYYY-MM-DD date.`);
  }

  for (const p of profiles) {
    if (!isValidEffectiveFromDate(p.effectiveFrom)) {
      throw new Error(
        `Invalid effectiveFrom "${p.effectiveFrom}" for profileRevision ${p.profileRevision}. Effective dates must be valid YYYY-MM-01 calendar month starts.`
      );
    }
    if (!Number.isFinite(Number(p.profileRevision))) {
      throw new Error(`Invalid profileRevision "${p.profileRevision}" for effectiveFrom ${p.effectiveFrom}.`);
    }
  }

  // Sort ascending by effectiveFrom, then ascending by profileRevision
  const sorted = [...profiles].sort((a, b) => {
    if (a.effectiveFrom !== b.effectiveFrom) {
      return a.effectiveFrom.localeCompare(b.effectiveFrom);
    }
    return Number(a.profileRevision) - Number(b.profileRevision);
  });

  // Resolve identical effectiveFrom dates:
  // - Duplicate (effectiveFrom, profileRevision) is allowed only if policy fields are explicitly identical.
  // - Multiple revisions sharing effectiveFrom with distinct profileRevisions resolve to the highest profileRevision.
  const orderedRevs: SegmentedFinancialProfile[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const current = sorted[i];
    if (orderedRevs.length === 0) {
      orderedRevs.push(current);
      continue;
    }
    const prev = orderedRevs[orderedRevs.length - 1];
    if (prev.effectiveFrom === current.effectiveFrom) {
      if (Number(prev.profileRevision) === Number(current.profileRevision)) {
        if (!areSegmentProfilesEqual(prev, current)) {
          throw new Error(
            `Duplicate effectiveFrom "${current.effectiveFrom}" with identical profileRevision ${current.profileRevision} has conflicting policy values.`
          );
        }
        // Identical duplicate revision; keep one copy
        continue;
      }
      // Higher profileRevision supersedes earlier revision for the same effectiveFrom
      orderedRevs[orderedRevs.length - 1] = current;
    } else {
      orderedRevs.push(current);
    }
  }

  const baseRev = orderedRevs[0];
  const baseMinorUnit = baseRev.minorUnit ?? 2;
  const asOfDate = parseDateUtc(asOfDateStr);
  const asOfMs = asOfDate.getTime();

  const { startDate, firstMonthProration } = calculateDepreciationStartDate(baseRev);
  const startDateStr = formatDateUtc(startDate);

  const baseDepreciableCost = roundToMinor(Number(baseRev.depreciableCost) || 0, baseMinorUnit);
  const baseResidualValue = roundToMinor(Number(baseRev.residualValue) || 0, baseMinorUnit);
  const baseDepreciableAmount = Math.max(0, roundToMinor(baseDepreciableCost - baseResidualValue, baseMinorUnit));

  const openingAccum = roundToMinor(
    Math.max(0, Math.min(baseDepreciableAmount, Number(baseRev.openingAccumulatedDepreciation) || 0)),
    baseMinorUnit
  );
  const openingWdv = roundToMinor(Math.max(baseResidualValue, baseDepreciableCost - openingAccum), baseMinorUnit);
  const openingBalanceAsOf = baseRev.openingBalanceAsOf || null;

  let resumeStartDate = startDate;
  let elapsedMonthsBeforeResume = 0;
  if (openingAccum > 0 && openingBalanceAsOf && /^\d{4}-\d{2}-\d{2}$/.test(openingBalanceAsOf)) {
    const obDate = parseDateUtc(openingBalanceAsOf);
    const nextMonthAfterOb = new Date(Date.UTC(obDate.getUTCFullYear(), obDate.getUTCMonth() + 1, 1));
    if (nextMonthAfterOb.getTime() > startDate.getTime()) {
      resumeStartDate = nextMonthAfterOb;
      elapsedMonthsBeforeResume = Math.max(0, monthsDiffUtc(startDate, resumeStartDate));
    }
    if (
      baseRev.remainingUsefulLifeMonths !== undefined &&
      baseRev.remainingUsefulLifeMonths !== null &&
      Number(baseRev.remainingUsefulLifeMonths) > 0
    ) {
      const baseUsefulLife = Math.max(1, Number(baseRev.usefulLifeMonths) || 1);
      elapsedMonthsBeforeResume = Math.max(0, baseUsefulLife - Math.trunc(Number(baseRev.remainingUsefulLifeMonths)));
    }
  }

  // Ensure no revision changes depreciation before its effectiveFrom date
  const firstRevEffDate = parseDateUtc(orderedRevs[0].effectiveFrom);
  let timelineStart = resumeStartDate;
  let initialElapsed = elapsedMonthsBeforeResume;
  let initialFirstMonthProration = elapsedMonthsBeforeResume === 0 ? firstMonthProration : 1.0;

  if (firstRevEffDate.getTime() > resumeStartDate.getTime()) {
    const skippedMonths = monthsDiffUtc(resumeStartDate, firstRevEffDate);
    timelineStart = firstRevEffDate;
    initialElapsed = elapsedMonthsBeforeResume + skippedMonths;
    initialFirstMonthProration = 1.0;
  }

  // Collapse any revisions with effectiveFrom <= timelineStart so the latest active at timelineStart begins the run
  let firstActiveIdx = 0;
  const timelineStartMs = timelineStart.getTime();
  for (let i = 0; i < orderedRevs.length; i++) {
    if (parseDateUtc(orderedRevs[i].effectiveFrom).getTime() <= timelineStartMs) {
      firstActiveIdx = i;
    }
  }
  const activeRevs = orderedRevs.slice(firstActiveIdx);

  const fullMonthlySchedule: PeriodCharge[] = [];
  const segments: DepreciationSegmentSummary[] = [];
  let runningAccumulated = openingAccum;
  let elapsedMonths = initialElapsed;
  let cursorDate = timelineStart;

  // Track segment metadata mapped cleanly for asOfDate lookup
  interface SegmentRuntimeMeta {
    rev: SegmentedFinancialProfile;
    effectiveDate: Date;
    method: 'SLM' | 'WDV';
    minorUnit: number;
    cost: number;
    residual: number;
    depreciableAmount: number;
    usefulLifeMonths: number;
    isDepApplicable: boolean;
    slmMonthlyRate: number;
    wdvMonthlyRate: number;
  }
  const segmentMetas: SegmentRuntimeMeta[] = [];

  for (let segIdx = 0; segIdx < activeRevs.length; segIdx++) {
    const rev = activeRevs[segIdx];
    const nextRev = segIdx + 1 < activeRevs.length ? activeRevs[segIdx + 1] : null;
    const nextRevEffDate = nextRev ? parseDateUtc(nextRev.effectiveFrom) : null;

    const segMinorUnit = rev.minorUnit ?? 2;
    const segCost = roundToMinor(Number(rev.depreciableCost) || 0, segMinorUnit);
    const segResidual = roundToMinor(Number(rev.residualValue) || 0, segMinorUnit);
    const segDepreciableAmount = Math.max(0, roundToMinor(segCost - segResidual, segMinorUnit));
    const segUsefulLifeMonths = Math.max(1, Number(rev.usefulLifeMonths) || 1);
    const segRemainingLifeMonths =
      segIdx === 0 &&
      openingAccum > 0 &&
      rev.remainingUsefulLifeMonths !== undefined &&
      rev.remainingUsefulLifeMonths !== null &&
      Number(rev.remainingUsefulLifeMonths) > 0
        ? Math.trunc(Number(rev.remainingUsefulLifeMonths))
        : Math.max(0, segUsefulLifeMonths - elapsedMonths);
    const segIsDepApplicable = rev.isDepApplicable !== false && rev.capitalizationBasis !== 'EXPENSED';
    const segMethod = overrideMethod || rev.bookMethod;
    const segIsCumulativeOnly = rev.depreciationRounding === 'CUMULATIVE_ONLY';

    const segOpeningAccum = runningAccumulated;
    const segOpeningWdv = roundToMinor(Math.max(segResidual, segCost - segOpeningAccum), segMinorUnit);
    const segRemainingBase = Math.max(0, roundToMinor(segOpeningWdv - segResidual, segMinorUnit));

    const slmBaseMonthlyCharge =
      segIsDepApplicable && segRemainingBase > 0 && segRemainingLifeMonths > 0
        ? roundToMinor(segRemainingBase / segRemainingLifeMonths, segMinorUnit)
        : 0;
    const annualWdvRate = Number(rev.bookWdvRate) || 0.40;
    const wdvMonthlyRate = annualWdvRate / 12;

    segmentMetas.push({
      rev,
      effectiveDate: segIdx === 0 ? timelineStart : parseDateUtc(rev.effectiveFrom),
      method: segMethod,
      minorUnit: segMinorUnit,
      cost: segCost,
      residual: segResidual,
      depreciableAmount: segDepreciableAmount,
      usefulLifeMonths: segUsefulLifeMonths,
      isDepApplicable: segIsDepApplicable,
      slmMonthlyRate: slmBaseMonthlyCharge,
      wdvMonthlyRate,
    });

    const windowMonths = nextRevEffDate
      ? Math.max(0, monthsDiffUtc(cursorDate, nextRevEffDate))
      : segRemainingLifeMonths;

    const monthsToDepreciate =
      segIsDepApplicable && segRemainingBase > 0 ? Math.min(windowMonths, segRemainingLifeMonths) : 0;

    let currentNbv = segOpeningWdv;
    let unroundedWdvNbv = segOpeningWdv;
    let unroundedWdvAccum = segOpeningAccum;
    const cumUpperCap = Math.max(segOpeningAccum, segDepreciableAmount);
    let segPeriodsGenerated = 0;

    for (let m = 0; m < monthsToDepreciate; m++) {
      const periodStart = addUtcMonths(cursorDate, m);
      const periodEnd = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() + 1, 0));
      const periodOpeningNbv = currentNbv;
      const isAssetFirstMonth = elapsedMonths === 0 && m === 0;
      const proration = isAssetFirstMonth ? initialFirstMonthProration : 1.0;

      let periodCharge = 0;
      if (segMethod === 'SLM') {
        if (segIsCumulativeOnly) {
          const isFinalLifeMonth = m === segRemainingLifeMonths - 1;
          const effectiveUnits = isFinalLifeMonth
            ? segRemainingLifeMonths
            : elapsedMonths === 0
            ? initialFirstMonthProration + m
            : m + 1;
          const targetCumTotal = isFinalLifeMonth
            ? roundToMinor(segOpeningAccum + segRemainingBase, segMinorUnit)
            : roundToMinor(
                segOpeningAccum + (segRemainingBase * effectiveUnits) / segRemainingLifeMonths,
                segMinorUnit
              );
          periodCharge = roundToMinor(Math.max(0, targetCumTotal - runningAccumulated), segMinorUnit);
        } else {
          periodCharge = roundToMinor(slmBaseMonthlyCharge * proration, segMinorUnit);
          if (m === segRemainingLifeMonths - 1) {
            const targetEndAccum = roundToMinor(segOpeningAccum + segRemainingBase, segMinorUnit);
            periodCharge = Math.max(0, roundToMinor(targetEndAccum - runningAccumulated, segMinorUnit));
          }
        }
      } else {
        if (segIsCumulativeOnly) {
          const rawWdvCharge = Math.max(
            0,
            Math.min(unroundedWdvNbv - segResidual, unroundedWdvNbv * wdvMonthlyRate * proration)
          );
          unroundedWdvAccum = Math.min(cumUpperCap, unroundedWdvAccum + rawWdvCharge);
          unroundedWdvNbv = Math.max(segResidual, segCost - unroundedWdvAccum);
          const targetCumTotal = Math.min(cumUpperCap, roundToMinor(unroundedWdvAccum, segMinorUnit));
          periodCharge = roundToMinor(Math.max(0, targetCumTotal - runningAccumulated), segMinorUnit);
        } else {
          periodCharge = roundToMinor(periodOpeningNbv * wdvMonthlyRate * proration, segMinorUnit);
        }
      }

      const maxChargeAllowed = Math.max(0, roundToMinor(periodOpeningNbv - segResidual, segMinorUnit));
      if (periodCharge > maxChargeAllowed) {
        periodCharge = maxChargeAllowed;
      }

      periodCharge = roundToMinor(periodCharge, segMinorUnit);
      runningAccumulated = roundToMinor(runningAccumulated + periodCharge, segMinorUnit);
      currentNbv = roundToMinor(Math.max(segResidual, segCost - runningAccumulated), segMinorUnit);

      const monthName = formatShortMonthYearUtc(periodStart);

      fullMonthlySchedule.push({
        periodIndex: elapsedMonths + m + 1,
        periodLabel: monthName,
        periodStart: formatDateUtc(periodStart),
        periodEnd: formatDateUtc(periodEnd),
        openingNbv: periodOpeningNbv,
        charge: periodCharge,
        accumulatedDepreciation: runningAccumulated,
        closingNbv: currentNbv,
      });
      segPeriodsGenerated++;

      if (currentNbv <= segResidual && runningAccumulated >= segDepreciableAmount) {
        break;
      }
    }

    const segEndStr = nextRevEffDate
      ? formatDateUtc(new Date(Date.UTC(nextRevEffDate.getUTCFullYear(), nextRevEffDate.getUTCMonth(), 0)))
      : segPeriodsGenerated > 0
      ? fullMonthlySchedule[fullMonthlySchedule.length - 1].periodEnd
      : null;

    segments.push({
      profileRevision: Number(rev.profileRevision),
      effectiveFrom: rev.effectiveFrom,
      segmentStart: formatDateUtc(cursorDate),
      segmentEnd: segEndStr,
      method: segMethod,
      isDepApplicable: segIsDepApplicable,
      depreciationRounding: rev.depreciationRounding,
      depreciableCost: segCost,
      residualValue: segResidual,
      usefulLifeMonths: segUsefulLifeMonths,
      openingAccumulatedDepreciation: segOpeningAccum,
      openingNbv: segOpeningWdv,
      closingAccumulatedDepreciation: runningAccumulated,
      closingNbv: roundToMinor(Math.max(segResidual, segCost - runningAccumulated), segMinorUnit),
      periodsGenerated: segPeriodsGenerated,
    });

    elapsedMonths += windowMonths;
    if (nextRevEffDate) {
      cursorDate = nextRevEffDate;
    } else {
      cursorDate = addUtcMonths(cursorDate, windowMonths);
    }
  }

  // Determine the revision active at asOfDate so future revisions never affect historical queries
  let activeMeta = segmentMetas[0];
  for (const meta of segmentMetas) {
    if (parseDateUtc(meta.rev.effectiveFrom).getTime() <= asOfMs) {
      activeMeta = meta;
    }
  }
  const activeRev = activeMeta.rev;
  const activeMinorUnit = activeMeta.minorUnit;
  const activeCurrencyCode = activeRev.currencyCode || 'INR';
  const activeCost = activeMeta.cost;
  const activeResidual = activeMeta.residual;
  const activeUsefulLifeMonths = activeMeta.usefulLifeMonths;
  const activeIsDepApplicable = activeMeta.isDepApplicable;
  const activeMethod = activeMeta.method;
  const activeDepreciableAmount = activeIsDepApplicable ? activeMeta.depreciableAmount : 0;

  const lifeAnchorDate = activeRev.inServiceDate || activeRev.capitalizationDate;
  const expectedLifeEndDate =
    activeRev.expectedLifeEndDate || calculateExpectedLifeEndDate(lifeAnchorDate, activeUsefulLifeMonths);

  // If no periods were ever scheduled (e.g. non-depreciable/EXPENSED from inception), match single-profile output cleanly
  if (fullMonthlySchedule.length === 0 && !activeIsDepApplicable) {
    return {
      assetId: activeRev.assetId,
      asOfDate: asOfDateStr,
      method: activeMethod,
      currencyCode: activeCurrencyCode,
      engineVersion: ENGINE_VERSION,
      isDepApplicable: false,
      capitalizationDate: activeRev.capitalizationDate,
      depreciationStartDate: activeRev.inServiceDate || activeRev.capitalizationDate,
      depreciationEndDate: expectedLifeEndDate,
      expectedLifeEndDate,
      acquisitionCost: activeCost,
      depreciableCost: activeCost,
      residualValue: activeResidual,
      depreciableAmount: 0,
      openingAccumulatedDepreciation: openingAccum,
      openingWdv: activeCost,
      openingBalanceAsOf,
      usefulLifeMonths: activeUsefulLifeMonths,
      remainingLifeMonths: 0,
      isFullyDepreciated: false,
      accumulatedDepreciation: openingAccum,
      netBookValue: roundToMinor(Math.max(activeResidual, activeCost - openingAccum), activeMinorUnit),
      monthlyChargeRate: 0,
      monthlySchedule: [],
      fySchedule: [],
      segments,
      reconciliation: {
        summaryAccumulated: openingAccum,
        openingAccumulated: openingAccum,
        scheduleTotalCharge: 0,
        fyTotalCharge: 0,
        closingNbv: roundToMinor(Math.max(activeResidual, activeCost - openingAccum), activeMinorUnit),
        expectedClosingNbv: roundToMinor(Math.max(activeResidual, activeCost - openingAccum), activeMinorUnit),
        fyDifference: 0,
        nbvDifference: 0,
        isBalanced: true,
        difference: 0,
      },
    };
  }

  const depreciationEndDate =
    fullMonthlySchedule.length > 0
      ? fullMonthlySchedule[fullMonthlySchedule.length - 1].periodEnd
      : expectedLifeEndDate || startDateStr;

  const scheduleUpToAsOf = fullMonthlySchedule.filter(
    (p) => p.periodStart <= asOfDateStr
  );

  let accumulatedAtAsOf = openingAccum;
  if (scheduleUpToAsOf.length > 0) {
    accumulatedAtAsOf = scheduleUpToAsOf[scheduleUpToAsOf.length - 1].accumulatedDepreciation;
  }

  // Carry forward accumulated depreciation cleanly under the active revision's residual floor
  const nbvAtAsOf = roundToMinor(
    Math.max(activeResidual, roundToMinor(activeCost - accumulatedAtAsOf, activeMinorUnit)),
    activeMinorUnit
  );

  // Elapsed useful-life months up to asOfDate
  let elapsedAtAsOf = initialElapsed;
  if (asOfMs >= timelineStart.getTime()) {
    const asOfMonthStart = new Date(Date.UTC(asOfDate.getUTCFullYear(), asOfDate.getUTCMonth(), 1));
    const calendarMonthsElapsed = monthsDiffUtc(timelineStart, asOfMonthStart) + 1;
    elapsedAtAsOf = Math.min(
      activeUsefulLifeMonths,
      initialElapsed + Math.max(scheduleUpToAsOf.length, calendarMonthsElapsed)
    );
  }
  const remainingLifeMonths = Math.max(0, activeUsefulLifeMonths - elapsedAtAsOf);
  const isFullyDepreciated =
    nbvAtAsOf <= activeResidual || (activeIsDepApplicable && accumulatedAtAsOf >= activeMeta.depreciableAmount);

  // Aggregate into Financial Years (April to March)
  const fyMap = new Map<
    string,
    {
      periodStart: string;
      periodEnd: string;
      openingNbv: number;
      charges: number[];
      closingNbv: number;
    }
  >();

  for (const period of fullMonthlySchedule) {
    const pStartDate = parseDateUtc(period.periodStart);
    const { code } = getFiscalYear(pStartDate);

    if (!fyMap.has(code)) {
      fyMap.set(code, {
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        openingNbv: period.openingNbv,
        charges: [period.charge],
        closingNbv: period.closingNbv,
      });
    } else {
      const entry = fyMap.get(code)!;
      entry.periodEnd = period.periodEnd;
      entry.charges.push(period.charge);
      entry.closingNbv = period.closingNbv;
    }
  }

  const fySchedule: FyPeriodCharge[] = [];
  let fyRunningAccumulated = openingAccum;
  for (const [fiscalYear, data] of fyMap.entries()) {
    const fyCharge = roundToMinor(data.charges.reduce((acc, c) => acc + c, 0), activeMinorUnit);
    fyRunningAccumulated = roundToMinor(fyRunningAccumulated + fyCharge, activeMinorUnit);
    fySchedule.push({
      fiscalYear,
      periodStart: data.periodStart,
      periodEnd: data.periodEnd,
      openingNbv: data.openingNbv,
      charge: fyCharge,
      accumulatedDepreciation: fyRunningAccumulated,
      closingNbv: data.closingNbv,
    });
  }

  // Independent Four-Way Reconciliation checks
  const scheduleTotalCharge = roundToMinor(
    scheduleUpToAsOf.reduce((acc, p) => acc + p.charge, 0),
    activeMinorUnit
  );

  const fyTotalCharge = roundToMinor(
    fySchedule.reduce((acc, fy) => {
      const fyStartMs = parseDateUtc(fy.periodStart).getTime();
      const fyEndMs = parseDateUtc(fy.periodEnd).getTime();
      if (fyStartMs > asOfMs) {
        return acc;
      }
      if (fyEndMs <= asOfMs) {
        return acc + fy.charge;
      }
      const partialFyCharge = fullMonthlySchedule.reduce((mAcc, p) => {
        const pStartDate = parseDateUtc(p.periodStart);
        if (getFiscalYear(pStartDate).code === fy.fiscalYear && pStartDate.getTime() <= asOfMs) {
          return mAcc + p.charge;
        }
        return mAcc;
      }, 0);
      return acc + roundToMinor(partialFyCharge, activeMinorUnit);
    }, 0),
    activeMinorUnit
  );

  const reconciledAccumulated = roundToMinor(openingAccum + scheduleTotalCharge, activeMinorUnit);
  const scheduleDiff = roundToMinor(Math.abs(accumulatedAtAsOf - reconciledAccumulated), activeMinorUnit);
  const fyDiff = roundToMinor(Math.abs(scheduleTotalCharge - fyTotalCharge), activeMinorUnit);
  const expectedClosingNbv = roundToMinor(
    Math.max(activeResidual, roundToMinor(activeCost - accumulatedAtAsOf, activeMinorUnit)),
    activeMinorUnit
  );
  const nbvDiff = roundToMinor(Math.abs(nbvAtAsOf - expectedClosingNbv), activeMinorUnit);

  const tolerance = 1.0;
  const diff = roundToMinor(Math.max(scheduleDiff, fyDiff, nbvDiff), activeMinorUnit);
  const isBalanced = scheduleDiff <= tolerance && fyDiff <= tolerance && nbvDiff <= tolerance;

  return {
    assetId: activeRev.assetId,
    asOfDate: asOfDateStr,
    method: activeMethod,
    currencyCode: activeCurrencyCode,
    engineVersion: ENGINE_VERSION,
    isDepApplicable: activeIsDepApplicable,
    capitalizationDate: activeRev.capitalizationDate,
    depreciationStartDate: formatDateUtc(timelineStart),
    depreciationEndDate,
    expectedLifeEndDate,
    acquisitionCost: activeCost,
    depreciableCost: activeCost,
    residualValue: activeResidual,
    depreciableAmount: activeDepreciableAmount,
    openingAccumulatedDepreciation: openingAccum,
    openingWdv: openingWdv,
    openingBalanceAsOf,
    usefulLifeMonths: activeUsefulLifeMonths,
    remainingLifeMonths,
    isFullyDepreciated,
    accumulatedDepreciation: accumulatedAtAsOf,
    netBookValue: nbvAtAsOf,
    monthlyChargeRate:
      !activeIsDepApplicable || isFullyDepreciated
        ? 0
        : activeMethod === 'SLM'
        ? activeMeta.slmMonthlyRate
        : roundToMinor(nbvAtAsOf * activeMeta.wdvMonthlyRate, activeMinorUnit),
    monthlySchedule: fullMonthlySchedule,
    fySchedule,
    segments,
    reconciliation: {
      summaryAccumulated: accumulatedAtAsOf,
      openingAccumulated: openingAccum,
      scheduleTotalCharge,
      fyTotalCharge,
      closingNbv: nbvAtAsOf,
      expectedClosingNbv,
      fyDifference: fyDiff,
      nbvDifference: nbvDiff,
      isBalanced,
      difference: diff,
    },
  };
}

/**
 * Runs the Four-Way Reconciliation Gate Test across Golden Fixtures TV-1 through TV-8
 * as specified in Section 10 of 05_DEPRECIATION_AND_FINANCIAL_SPEC.md + Stage 3 rules.
 */
export function runGoldenFixturesTest(): {
  allPassed: boolean;
  results: Array<{
    name: string;
    description: string;
    passed: boolean;
    difference: number;
    summaryAccumulated: number;
    scheduleTotalCharge: number;
    closingNbv: number;
  }>;
} {
  const fixtures: Array<{ name: string; desc: string; profile: AssetFinancialProfile; asOfDate: string }> = [
    {
      name: 'TV-1',
      desc: 'SLM 60mo, cost 123,453, residual 4,333, NEXT_MONTH',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 123453,
        residualValue: 4333,
        usefulLifeMonths: 60,
        bookMethod: 'SLM',
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'PER_PERIOD',
        currencyCode: 'INR',
      },
      asOfDate: '2027-03-31',
    },
    {
      name: 'TV-2',
      desc: 'WDV 40% annual rate, cost 123,453, residual 4,333, NEXT_MONTH',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 123453,
        residualValue: 4333,
        usefulLifeMonths: 60,
        bookMethod: 'WDV',
        bookWdvRate: 0.40,
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'PER_PERIOD',
        currencyCode: 'INR',
      },
      asOfDate: '2027-03-31',
    },
    {
      name: 'TV-3',
      desc: 'SLM 24 months, residual 10,000',
      profile: {
        capitalizationDate: '2025-01-15',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 80000,
        residualValue: 10000,
        usefulLifeMonths: 24,
        bookMethod: 'SLM',
        depreciationStartConvention: 'FULL_MONTH',
        depreciationRounding: 'PER_PERIOD',
        currencyCode: 'INR',
      },
      asOfDate: '2026-06-30',
    },
    {
      name: 'TV-4',
      desc: 'DAILY_PRORATA mid-month capitalization',
      profile: {
        capitalizationDate: '2025-06-15',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 150000,
        residualValue: 5000,
        usefulLifeMonths: 36,
        bookMethod: 'SLM',
        depreciationStartConvention: 'DAILY_PRORATA',
        depreciationRounding: 'PER_PERIOD',
        currencyCode: 'INR',
      },
      asOfDate: '2026-03-31',
    },
    {
      name: 'TV-5',
      desc: 'Zero residual value test',
      profile: {
        capitalizationDate: '2024-04-01',
        capitalizationBasis: 'CAPITALIZED',
        depreciableCost: 50000,
        residualValue: 0,
        usefulLifeMonths: 24,
        bookMethod: 'SLM',
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'PER_PERIOD',
        currencyCode: 'INR',
      },
      asOfDate: '2026-04-01',
    },
    {
      name: 'TV-6',
      desc: 'Non-capitalized / expensed asset (zero depreciation)',
      profile: {
        capitalizationDate: '2025-04-01',
        capitalizationBasis: 'EXPENSED',
        depreciableCost: 12000,
        residualValue: 0,
        usefulLifeMonths: 12,
        bookMethod: 'SLM',
        depreciationStartConvention: 'NEXT_MONTH',
        depreciationRounding: 'PER_PERIOD',
        currencyCode: 'INR',
      },
      asOfDate: '2026-03-31',
    },
    {
      name: 'TV-7',
      desc: 'IsDepApplicable=false (non-depreciable capitalized asset)',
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
        currencyCode: 'INR',
      },
      asOfDate: '2026-03-31',
    },
    {
      name: 'TV-8',
      desc: 'Legacy migrated asset with Opening Acc. Dep 57,000 as of 2025-03-31',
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
        currencyCode: 'INR',
      },
      asOfDate: '2026-03-31',
    },
  ];

  const results = fixtures.map((f) => {
    const res = computeDepreciation(f.profile, f.asOfDate);
    const passed = res.reconciliation.isBalanced;
    return {
      name: f.name,
      description: f.desc,
      passed,
      difference: res.reconciliation.difference,
      summaryAccumulated: res.accumulatedDepreciation,
      scheduleTotalCharge: res.reconciliation.scheduleTotalCharge,
      closingNbv: res.netBookValue,
    };
  });

  const allPassed = results.every((r) => r.passed);
  return { allPassed, results };
}
