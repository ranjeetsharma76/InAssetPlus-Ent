/**
 * Shared Lifecycle, Coverage & Alert Policy Engine
 * Single canonical source of truth used by:
 * - Backend Unified Alert Engine (server/services/alertEngine.ts)
 * - Asset Age & Lifecycle Planning (src/pages/AssetAgeLifecycleView.tsx)
 * - ITAM Executive Dashboard (src/components/itam/ItamOverviewTab.tsx)
 * - Global Header / Hub Alert Summaries
 */

export type UsefulLifeSource =
  | 'OPERATIONAL'
  | 'ACCOUNTING_CLASS_DEFAULT'
  | 'FINANCIAL_PROFILE_FALLBACK'
  | 'SYSTEM_DEFAULT';

export type LifecyclePolicyStatus =
  | 'LEASED_CONTRACT'
  | 'EOL_OVERDUE'
  | 'EOL_IMMINENT'
  | 'EOL_UPCOMING'
  | 'PRIME';

export type AgeCohortId = 'UNDER_1' | '1_TO_3' | '3_TO_5' | 'OVER_5';

export type AlertSeverityLevel = 'CRITICAL' | 'WARNING' | 'UPCOMING';

export interface LifecyclePolicyInput {
  acquisition_date?: string | null;
  capitalization_date?: string | null;
  created_at?: string | null;
  operational_useful_life_months?: number | string | null;
  class_useful_life?: number | string | null;
  useful_life_months?: number | string | null;
  profile_useful_life?: number | string | null;
  ownership_type?: string | null;
}

export interface LifecycleEvaluationResult {
  isLeasedOrRented: boolean;
  acquisitionDate: string;
  usefulLifeMonths: number;
  usefulLifeSource: UsefulLifeSource;
  lifeSourceLabel: string;
  eolDate: string;
  daysToEol: number;
  elapsedMonths: number;
  elapsedPercent: number;
  ageYears: number;
  ageCohort: AgeCohortId;
  lifecycleStatus: LifecyclePolicyStatus;
  lifecycleBandLabel: string;
  eolSeverity: AlertSeverityLevel | null;
}

export const ALERT_POLICY_THRESHOLDS = {
  EOL_IMMINENT_DAYS: 60,
  EOL_IMMINENT_ELAPSED_PCT: 85,
  EOL_UPCOMING_DAYS: 120,
  AMC_RENEWAL_DUE_DAYS: 30,
  AMC_UPCOMING_DAYS: 60,
  WARRANTY_EXPIRING_DAYS: 30,
  WARRANTY_LAPSED_LOOKBACK_DAYS: 60,
  CONTRACT_EXPIRING_DAYS: 60,
  CONTRACT_NOTICE_WINDOW_DAYS: 30,
  CONTRACT_NOTICE_URGENT_DAYS: 15,
  CONTRACT_NOTICE_CRITICAL_DAYS: 5,
  PM_STANDARD_INTERVAL_DAYS: 180,
  PM_DUE_WINDOW_DAYS: 20,
  PM_CRITICAL_WINDOW_DAYS: 5,
} as const;

export const DEFAULT_ALERT_SLA_HOURS: Record<AlertSeverityLevel, number> = {
  CRITICAL: 24,
  WARNING: 72,
  UPCOMING: 168,
};

function parseIsoDayMs(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const clean = String(dateStr).trim().slice(0, 10);
  const parsed = new Date(`${clean}T00:00:00Z`).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeAsOfDate(asOfDate?: string | null): string {
  if (asOfDate) {
    const clean = String(asOfDate).trim().slice(0, 10);
    const ms = parseIsoDayMs(clean);
    if (ms !== null) return new Date(ms).toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export function computeDaysBetween(fromDateIso: string, toDateIso: string): number {
  const fromMs = parseIsoDayMs(fromDateIso);
  const toMs = parseIsoDayMs(toDateIso);
  if (fromMs === null || toMs === null) return 0;
  return Math.ceil((toMs - fromMs) / (1000 * 60 * 60 * 24));
}

export function resolveUsefulLife(input: LifecyclePolicyInput): {
  usefulLifeMonths: number;
  usefulLifeSource: UsefulLifeSource;
  lifeSourceLabel: string;
} {
  const opLife = Number(input.operational_useful_life_months) > 0 ? Number(input.operational_useful_life_months) : null;
  const classLife = Number(input.class_useful_life) > 0 ? Number(input.class_useful_life) : null;
  const finLifeRaw = input.profile_useful_life ?? input.useful_life_months;
  const finLife = Number(finLifeRaw) > 0 ? Number(finLifeRaw) : null;

  if (opLife) {
    return {
      usefulLifeMonths: opLife,
      usefulLifeSource: 'OPERATIONAL',
      lifeSourceLabel: `${opLife}-month operational lifecycle`,
    };
  }
  if (classLife) {
    return {
      usefulLifeMonths: classLife,
      usefulLifeSource: 'ACCOUNTING_CLASS_DEFAULT',
      lifeSourceLabel: `${classLife}-month asset class default lifecycle`,
    };
  }
  if (finLife) {
    return {
      usefulLifeMonths: finLife,
      usefulLifeSource: 'FINANCIAL_PROFILE_FALLBACK',
      lifeSourceLabel: `${finLife}-month financial useful life fallback`,
    };
  }
  return {
    usefulLifeMonths: 36,
    usefulLifeSource: 'SYSTEM_DEFAULT',
    lifeSourceLabel: '36-month default lifecycle',
  };
}

export function computeAgeCohort(ageYears: number): AgeCohortId {
  if (ageYears < 1) return 'UNDER_1';
  if (ageYears < 3) return '1_TO_3';
  if (ageYears < 5) return '3_TO_5';
  return 'OVER_5';
}

/**
 * Evaluates an asset's operational lifecycle & age cohort using one canonical policy.
 * Leased/Rented assets are explicitly marked LEASED_CONTRACT so they do not trigger
 * owned CapEx EOL alerts (they are governed by Lease Return / Renewal contract alerts).
 */
export function evaluateAssetLifecycle(
  input: LifecyclePolicyInput,
  asOfDate?: string | null
): LifecycleEvaluationResult {
  const safeAsOf = normalizeAsOfDate(asOfDate);
  const asOfMs = parseIsoDayMs(safeAsOf) ?? Date.now();

  const rawAcq =
    input.acquisition_date ||
    input.capitalization_date ||
    (input.created_at ? String(input.created_at).slice(0, 10) : null) ||
    '2025-04-01';
  const acqMs = parseIsoDayMs(rawAcq) ?? (parseIsoDayMs('2025-04-01') as number);
  const acqDateObj = new Date(acqMs);
  const acquisitionDate = acqDateObj.toISOString().slice(0, 10);

  const { usefulLifeMonths, usefulLifeSource, lifeSourceLabel } = resolveUsefulLife(input);

  const eolDateObj = new Date(acqMs);
  eolDateObj.setUTCMonth(eolDateObj.getUTCMonth() + usefulLifeMonths);
  const eolDate = eolDateObj.toISOString().slice(0, 10);

  const daysToEol = Math.ceil((eolDateObj.getTime() - asOfMs) / (1000 * 60 * 60 * 24));
  const totalMs = Math.max(1, eolDateObj.getTime() - acqMs);
  const elapsedMs = asOfMs - acqMs;
  const elapsedPercent = Math.max(0, Math.round((elapsedMs / totalMs) * 100));
  const elapsedMonths = Math.max(0, Math.round(elapsedMs / (1000 * 60 * 60 * 24 * 30.4375)));
  const ageDays = Math.max(0, Math.floor(elapsedMs / (1000 * 60 * 60 * 24)));
  const ageYears = Number((ageDays / 365.25).toFixed(1));
  const ageCohort = computeAgeCohort(ageDays / 365.25);

  const ownership = String(input.ownership_type || 'OWNED').toUpperCase();
  const isLeasedOrRented = ownership === 'LEASED' || ownership === 'RENTED';

  if (isLeasedOrRented) {
    return {
      isLeasedOrRented: true,
      acquisitionDate,
      usefulLifeMonths,
      usefulLifeSource,
      lifeSourceLabel,
      eolDate,
      daysToEol,
      elapsedMonths,
      elapsedPercent,
      ageYears,
      ageCohort,
      lifecycleStatus: 'LEASED_CONTRACT',
      lifecycleBandLabel: 'Leased — Contract Governed',
      eolSeverity: null,
    };
  }

  if (daysToEol <= 0 || elapsedPercent >= 100) {
    return {
      isLeasedOrRented: false,
      acquisitionDate,
      usefulLifeMonths,
      usefulLifeSource,
      lifeSourceLabel,
      eolDate,
      daysToEol,
      elapsedMonths,
      elapsedPercent,
      ageYears,
      ageCohort,
      lifecycleStatus: 'EOL_OVERDUE',
      lifecycleBandLabel: 'EOL Exceeded',
      eolSeverity: 'CRITICAL',
    };
  }

  if (
    daysToEol <= ALERT_POLICY_THRESHOLDS.EOL_IMMINENT_DAYS ||
    elapsedPercent >= ALERT_POLICY_THRESHOLDS.EOL_IMMINENT_ELAPSED_PCT
  ) {
    return {
      isLeasedOrRented: false,
      acquisitionDate,
      usefulLifeMonths,
      usefulLifeSource,
      lifeSourceLabel,
      eolDate,
      daysToEol,
      elapsedMonths,
      elapsedPercent,
      ageYears,
      ageCohort,
      lifecycleStatus: 'EOL_IMMINENT',
      lifecycleBandLabel: 'EOL Imminent',
      eolSeverity: 'WARNING',
    };
  }

  if (daysToEol <= ALERT_POLICY_THRESHOLDS.EOL_UPCOMING_DAYS) {
    return {
      isLeasedOrRented: false,
      acquisitionDate,
      usefulLifeMonths,
      usefulLifeSource,
      lifeSourceLabel,
      eolDate,
      daysToEol,
      elapsedMonths,
      elapsedPercent,
      ageYears,
      ageCohort,
      lifecycleStatus: 'EOL_UPCOMING',
      lifecycleBandLabel: 'Refresh Horizon',
      eolSeverity: 'UPCOMING',
    };
  }

  return {
    isLeasedOrRented: false,
    acquisitionDate,
    usefulLifeMonths,
    usefulLifeSource,
    lifeSourceLabel,
    eolDate,
    daysToEol,
    elapsedMonths,
    elapsedPercent,
    ageYears,
    ageCohort,
    lifecycleStatus: 'PRIME',
    lifecycleBandLabel: 'Active Prime',
    eolSeverity: null,
  };
}

export function getSlaHoursForSeverity(severity: AlertSeverityLevel): number {
  return DEFAULT_ALERT_SLA_HOURS[severity] ?? 72;
}
