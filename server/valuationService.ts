import { getActiveDb, getActiveDialect } from './database/providerRegistry.ts';
import { getSqliteDatabaseSync } from './database/sqliteConnection.ts';
import { DatabaseProviderUnavailableError, ITransactionContext } from './database/types.ts';
import {
  DepreciationResult,
  SegmentedFinancialProfile,
  computeSegmentedDepreciation,
  roundToMinor,
} from './depreciationEngine.ts';

export interface ValuationDisposalRow {
  id: number;
  asset_id: number;
  disposal_number?: string | null;
  disposal_type?: string | null;
  disposal_date: string;
  status?: string | null;
  gross_book_value?: string | number | null;
  accumulated_depreciation?: string | number | null;
  net_book_value?: string | number | null;
  sale_proceeds?: string | number | null;
  disposal_expenses?: string | number | null;
  profit_loss_amount?: string | number | null;
}

export interface ValuationAdjustmentRow {
  id: number;
  close_id: number;
  company_id: number;
  financial_book_id?: number | null;
  asset_id: number;
  adjustment_type: string;
  signed_amount: string | number;
  reason?: string | null;
  status: string;
  created_by_user_id?: number;
  approved_by_user_id?: number | null;
  created_at?: string;
  approved_at?: string | null;
  fiscal_year?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  close_status?: string | null;
}

export interface ValuationContext {
  profilesByAssetId: Map<number, any[]>;
  disposalsByAssetId: Map<number, ValuationDisposalRow>;
  adjustmentsByAssetId: Map<number, ValuationAdjustmentRow[]>;
}

/**
 * ANSI SQL (SQLite + Microsoft SQL Server compatible) LEFT JOIN selecting AT MOST ONE
 * primary financial profile row per asset (latest revision of the company's primary financial book,
 * falling back to the lowest financial_book_id).
 * Prevents Cartesian row duplication when an asset holds profiles across multiple financial books.
 */
export const PRIMARY_BOOK_PROFILE_JOIN_SQL = `
      LEFT JOIN asset_financial_profiles p ON p.id = (
        SELECT MAX(p2.id)
        FROM asset_financial_profiles p2
        WHERE p2.asset_id = a.id
          AND p2.financial_book_id = COALESCE(
            (
              SELECT MIN(p3.financial_book_id)
              FROM asset_financial_profiles p3
              JOIN financial_books fb3 ON fb3.id = p3.financial_book_id
              WHERE p3.asset_id = a.id AND fb3.is_primary = 1
            ),
            (
              SELECT MIN(p3b.financial_book_id)
              FROM asset_financial_profiles p3b
              WHERE p3b.asset_id = a.id
            )
          )
          AND p2.profile_revision = (
            SELECT MAX(p4.profile_revision)
            FROM asset_financial_profiles p4
            WHERE p4.asset_id = a.id
              AND p4.financial_book_id = p2.financial_book_id
          )
      )`;

export interface ResolveAssetValuationOptions {
  profiles?: any[];
  activeProfile?: any | null;
  disposal?: ValuationDisposalRow | null;
  adjustments?: ValuationAdjustmentRow[];
  financialBookId?: number | null;
  overrideMethod?: 'SLM' | 'WDV';
  includeComparisons?: boolean;
}

export interface ResolvedAssetValuation {
  asOfDate: string;
  effectiveCalculationDate: string;
  acquisitionCost: number;
  depreciableCost: number;
  residualValue: number;
  bookMethod: 'SLM' | 'WDV';
  usefulLifeMonths: number | null;
  capitalizationDate: string | null;
  inServiceDate: string | null;
  expectedLifeEndDate: string | null;
  effectiveProfile?: any | null;
  isDisposedAsOf: boolean;
  disposalDate: string | null;
  disposalType: string | null;
  disposalNumber: string | null;
  netBookValueAtDisposal: number | null;
  accumulatedDepreciation: number;
  netBookValue: number;
  remainingLifeMonths: number;
  isFullyDepreciated: boolean;
  approvedAdjustmentsTotal: number;
  appliedAdjustments: ValuationAdjustmentRow[];
  allAdjustments: ValuationAdjustmentRow[];
  disposal: ValuationDisposalRow | null;
  calculation: DepreciationResult | null;
  slmResult: DepreciationResult | null;
  wdvResult: DepreciationResult | null;
}

function normalizeDateOnly(value: string | null | undefined, fallback?: string): string {
  if (typeof value === 'string' && value.trim().length >= 10) {
    return value.trim().slice(0, 10);
  }
  return fallback ?? new Date().toISOString().split('T')[0];
}

function resolveProfileEffectiveFrom(profileRow: any): string {
  const capDate = normalizeDateOnly(profileRow?.capitalization_date, '');
  const rawEff =
    typeof profileRow?.effective_from === 'string' && profileRow.effective_from.trim().length >= 10
      ? profileRow.effective_from.trim().slice(0, 10)
      : '';
  const revNum = Number(profileRow?.profile_revision) || 1;

  if (!rawEff) {
    return capDate ? `${capDate.slice(0, 7)}-01` : '';
  }
  if (/^\d{4}-\d{2}-01$/.test(rawEff)) {
    return rawEff;
  }
  // Legacy baseline revision rows seeded with mid-month capitalization_date map to their capitalization month start
  if (revNum === 1 && /^\d{4}-\d{2}-\d{2}$/.test(rawEff)) {
    return `${rawEff.slice(0, 7)}-01`;
  }
  return rawEff;
}

/**
 * Fail-closed guard for legacy synchronous SQLite valuation fallbacks.
 * NEVER permits silent SQLite access when a non-SQLite database provider (e.g., SQL Server) is active.
 */
function requireLegacySqliteSyncDb(callerName: string) {
  const dialect = getActiveDialect();
  if (dialect !== 'sqlite') {
    throw new DatabaseProviderUnavailableError(
      `Legacy synchronous SQLite fallback in ${callerName}() is forbidden while '${dialect}' is active. Hydrate context via loadValuationContextForAssetsAsync() and pass profiles, disposal, and adjustments explicitly.`,
      dialect
    );
  }
  return getSqliteDatabaseSync();
}

/**
 * @deprecated Legacy synchronous SQLite-only loader retained strictly for backwards-compatible
 * SQLite unit tests. Ordinary application code must use `loadValuationContextForAssetsAsync()`.
 */
export function loadValuationContextForAssets(assetIds: number[]): ValuationContext {
  const uniqueIds = Array.from(
    new Set(assetIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))
  );

  const profilesByAssetId = new Map<number, any[]>();
  const disposalsByAssetId = new Map<number, ValuationDisposalRow>();
  const adjustmentsByAssetId = new Map<number, ValuationAdjustmentRow[]>();

  if (uniqueIds.length === 0) {
    return { profilesByAssetId, disposalsByAssetId, adjustmentsByAssetId };
  }

  const sqliteDb = requireLegacySqliteSyncDb('loadValuationContextForAssets');
  const placeholders = uniqueIds.map(() => '?').join(',');

  const profileRows = sqliteDb
    .prepare(
      `SELECT *
       FROM asset_financial_profiles
       WHERE asset_id IN (${placeholders})
       ORDER BY effective_from ASC, profile_revision ASC`
    )
    .all(...uniqueIds) as any[];

  for (const row of profileRows) {
    const aid = Number(row.asset_id);
    const list = profilesByAssetId.get(aid) || [];
    list.push(row);
    profilesByAssetId.set(aid, list);
  }

  const disposalRows = sqliteDb
    .prepare(
      `SELECT id, asset_id, disposal_number, disposal_type, disposal_date, status,
              gross_book_value, accumulated_depreciation, net_book_value,
              sale_proceeds, disposal_expenses, profit_loss_amount
       FROM asset_disposals
       WHERE asset_id IN (${placeholders})
         AND COALESCE(status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
       ORDER BY disposal_date ASC, id DESC`
    )
    .all(...uniqueIds) as unknown as ValuationDisposalRow[];

  for (const row of disposalRows) {
    const aid = Number(row.asset_id);
    if (!disposalsByAssetId.has(aid)) {
      disposalsByAssetId.set(aid, row);
    }
  }

  const adjustmentRows = sqliteDb
    .prepare(
      `SELECT fa.*, fyc.fiscal_year, fyc.period_start, fyc.period_end, fyc.status as close_status
       FROM financial_adjustments fa
       LEFT JOIN financial_year_closes fyc ON fyc.id = fa.close_id
       WHERE fa.asset_id IN (${placeholders})
       ORDER BY fa.id ASC`
    )
    .all(...uniqueIds) as unknown as ValuationAdjustmentRow[];

  for (const row of adjustmentRows) {
    const aid = Number(row.asset_id);
    const list = adjustmentsByAssetId.get(aid) || [];
    list.push(row);
    adjustmentsByAssetId.set(aid, list);
  }

  return { profilesByAssetId, disposalsByAssetId, adjustmentsByAssetId };
}

/**
 * Provider-independent async loader for valuation context (SQLite & Microsoft SQL Server).
 * Chunks IN-list parameters to 500 IDs per batch to stay well under SQL Server's 2,100-parameter limit.
 * Optionally enforces explicit `companyId` scoping across all three financial tables.
 */
export async function loadValuationContextForAssetsAsync(
  assetIds: number[],
  provider?: ITransactionContext,
  options?: { companyId?: number | null; financialBookId?: number | null }
): Promise<ValuationContext> {
  const uniqueIds = Array.from(
    new Set(assetIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))
  );

  const profilesByAssetId = new Map<number, any[]>();
  const disposalsByAssetId = new Map<number, ValuationDisposalRow>();
  const adjustmentsByAssetId = new Map<number, ValuationAdjustmentRow[]>();

  if (uniqueIds.length === 0) {
    return { profilesByAssetId, disposalsByAssetId, adjustmentsByAssetId };
  }

  const activeDb = provider ?? getActiveDb();
  const scopedCompanyId =
    options?.companyId !== undefined && options?.companyId !== null && Number.isFinite(Number(options.companyId))
      ? Number(options.companyId)
      : null;
  const scopedBookId =
    options?.financialBookId !== undefined &&
    options?.financialBookId !== null &&
    Number.isFinite(Number(options.financialBookId)) &&
    Number(options.financialBookId) > 0
      ? Number(options.financialBookId)
      : null;
  const CHUNK_SIZE = 500;

  for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const baseParams = scopedCompanyId !== null ? [...chunk, scopedCompanyId] : chunk;
    const companyFilter = scopedCompanyId !== null ? ' AND company_id = ?' : '';
    const faCompanyFilter = scopedCompanyId !== null ? ' AND fa.company_id = ?' : '';

    const profileParams = scopedBookId !== null ? [...baseParams, scopedBookId] : baseParams;
    const profileBookFilter = scopedBookId !== null ? ' AND financial_book_id = ?' : '';
    const faBookFilter = scopedBookId !== null ? ' AND fa.financial_book_id = ?' : '';

    const profileRows = await activeDb.queryAll<any>(
      `SELECT afp.*, fb.book_code, fb.book_name, fb.book_type, fb.is_primary AS book_is_primary
       FROM asset_financial_profiles afp
       LEFT JOIN financial_books fb ON fb.id = afp.financial_book_id
       WHERE afp.asset_id IN (${placeholders})${scopedCompanyId !== null ? ' AND afp.company_id = ?' : ''}${scopedBookId !== null ? ' AND afp.financial_book_id = ?' : ''}
       ORDER BY CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END ASC, afp.financial_book_id ASC, afp.effective_from ASC, afp.profile_revision ASC`,
      profileParams
    );
    for (const row of profileRows) {
      const aid = Number(row.asset_id);
      const list = profilesByAssetId.get(aid) || [];
      list.push(row);
      profilesByAssetId.set(aid, list);
    }

    const disposalRows =
      scopedBookId !== null
        ? await activeDb.queryAll<ValuationDisposalRow>(
            `SELECT d.id, d.asset_id, d.disposal_number, d.disposal_type, d.disposal_date, d.status,
                    COALESCE(be.gross_book_value, d.gross_book_value) AS gross_book_value,
                    COALESCE(be.accumulated_depreciation, d.accumulated_depreciation) AS accumulated_depreciation,
                    COALESCE(be.net_book_value, d.net_book_value) AS net_book_value,
                    COALESCE(be.sale_proceeds, d.sale_proceeds) AS sale_proceeds,
                    COALESCE(be.disposal_expenses, d.disposal_expenses) AS disposal_expenses,
                    COALESCE(be.profit_loss_amount, d.profit_loss_amount) AS profit_loss_amount
             FROM asset_disposals d
             LEFT JOIN asset_disposal_book_entries be
               ON be.disposal_id = d.id AND be.financial_book_id = ?
             WHERE d.asset_id IN (${placeholders})${scopedCompanyId !== null ? ' AND d.company_id = ?' : ''}
               AND COALESCE(d.status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
             ORDER BY d.disposal_date ASC, d.id DESC`,
            [scopedBookId, ...baseParams]
          )
        : await activeDb.queryAll<ValuationDisposalRow>(
            `SELECT id, asset_id, disposal_number, disposal_type, disposal_date, status,
                    gross_book_value, accumulated_depreciation, net_book_value,
                    sale_proceeds, disposal_expenses, profit_loss_amount
             FROM asset_disposals
             WHERE asset_id IN (${placeholders})${companyFilter}
               AND COALESCE(status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
             ORDER BY disposal_date ASC, id DESC`,
            baseParams
          );
    for (const row of disposalRows) {
      const aid = Number(row.asset_id);
      if (!disposalsByAssetId.has(aid)) {
        disposalsByAssetId.set(aid, row);
      }
    }

    const adjustmentRows = await activeDb.queryAll<ValuationAdjustmentRow>(
      `SELECT fa.*, fyc.fiscal_year, fyc.period_start, fyc.period_end, fyc.status as close_status
       FROM financial_adjustments fa
       LEFT JOIN financial_year_closes fyc ON fyc.id = fa.close_id
       WHERE fa.asset_id IN (${placeholders})${faCompanyFilter}${faBookFilter}
       ORDER BY fa.id ASC`,
      profileParams
    );
    for (const row of adjustmentRows) {
      const aid = Number(row.asset_id);
      const list = adjustmentsByAssetId.get(aid) || [];
      list.push(row);
      adjustmentsByAssetId.set(aid, list);
    }
  }

  return { profilesByAssetId, disposalsByAssetId, adjustmentsByAssetId };
}

function buildSegmentedEngineProfile(
  asset: any,
  profileRow: any,
  acquisitionCost: number
): SegmentedFinancialProfile | null {
  if (!profileRow || !profileRow.capitalization_date || !profileRow.useful_life_months) {
    return null;
  }

  const depreciableCost =
    profileRow.depreciable_cost !== null && profileRow.depreciable_cost !== undefined
      ? roundToMinor(Number(profileRow.depreciable_cost))
      : acquisitionCost;

  const profileRevision =
    profileRow.profile_revision !== null &&
    profileRow.profile_revision !== undefined &&
    Number.isFinite(Number(profileRow.profile_revision))
      ? Number(profileRow.profile_revision)
      : 1;

  const isDepApplicable =
    profileRow.is_dep_applicable === undefined || profileRow.is_dep_applicable === null
      ? undefined
      : profileRow.is_dep_applicable === false ||
        profileRow.is_dep_applicable === 0 ||
        profileRow.is_dep_applicable === '0'
      ? false
      : Boolean(profileRow.is_dep_applicable);

  return {
    assetId: Number(asset.id ?? profileRow.asset_id),
    profileRevision,
    effectiveFrom: resolveProfileEffectiveFrom(profileRow),
    capitalizationDate: String(profileRow.capitalization_date).slice(0, 10),
    inServiceDate: profileRow.in_service_date ? String(profileRow.in_service_date).slice(0, 10) : null,
    capitalizationBasis:
      (profileRow.capitalization_basis || asset.capitalization_type || 'CAPITALIZED') === 'EXPENSED'
        ? 'EXPENSED'
        : 'CAPITALIZED',
    ...(isDepApplicable !== undefined ? { isDepApplicable } : {}),
    depreciableCost,
    residualValue: roundToMinor(Number(profileRow.residual_value) || 0),
    usefulLifeMonths: Math.max(1, Number(profileRow.useful_life_months)),
    bookMethod: profileRow.book_method === 'WDV' ? 'WDV' : 'SLM',
    bookWdvRate:
      profileRow.book_wdv_rate !== null &&
      profileRow.book_wdv_rate !== undefined &&
      String(profileRow.book_wdv_rate).trim() !== ''
        ? Number(profileRow.book_wdv_rate)
        : 0.40,
    depreciationStartConvention: profileRow.depreciation_start_convention || 'NEXT_MONTH',
    depreciationRounding: profileRow.depreciation_rounding || 'PER_PERIOD',
    ...(profileRow.opening_accumulated_depreciation !== undefined &&
    profileRow.opening_accumulated_depreciation !== null &&
    String(profileRow.opening_balance_status || 'APPROVED').toUpperCase() !== 'DRAFT'
      ? { openingAccumulatedDepreciation: Number(profileRow.opening_accumulated_depreciation) || 0 }
      : {}),
    ...((profileRow.opening_balance_effective_date !== undefined && profileRow.opening_balance_effective_date !== null) ||
    profileRow.opening_balance_as_of !== undefined
      ? {
          openingBalanceAsOf:
            String(profileRow.opening_balance_status || 'APPROVED').toUpperCase() !== 'DRAFT'
              ? (profileRow.opening_balance_effective_date || profileRow.opening_balance_as_of
                  ? String(profileRow.opening_balance_effective_date || profileRow.opening_balance_as_of).slice(0, 10)
                  : null)
              : null,
        }
      : {}),
    ...(profileRow.remaining_useful_life_months !== undefined &&
    profileRow.remaining_useful_life_months !== null &&
    String(profileRow.opening_balance_status || 'APPROVED').toUpperCase() !== 'DRAFT'
      ? { remainingUsefulLifeMonths: Number(profileRow.remaining_useful_life_months) }
      : {}),
    ...(profileRow.expected_life_end_date !== undefined
      ? { expectedLifeEndDate: profileRow.expected_life_end_date ? String(profileRow.expected_life_end_date).slice(0, 10) : null }
      : {}),
    currencyCode: profileRow.currency_code || asset.currency_code || 'INR',
    ...(profileRow.minor_unit !== undefined && profileRow.minor_unit !== null
      ? { minorUnit: Number(profileRow.minor_unit) }
      : {}),
  };
}

function patchDepreciationResult(
  raw: DepreciationResult | null,
  params: {
    asOfDate: string;
    acquisitionCost: number;
    depreciableCost: number;
    approvedAdjustmentsTotal: number;
    isDisposedAsOf: boolean;
  }
): DepreciationResult | null {
  if (!raw) return null;

  const adjustedPreCutoffNbv = Math.max(
    0,
    roundToMinor(raw.netBookValue + params.approvedAdjustmentsTotal)
  );
  const carryingNbv = params.isDisposedAsOf ? 0 : adjustedPreCutoffNbv;

  // Keep engine-level reconciliation strictly independent of adjustments and disposal carrying value
  return {
    ...raw,
    asOfDate: params.asOfDate,
    acquisitionCost: params.acquisitionCost,
    depreciableCost: params.depreciableCost,
    netBookValue: carryingNbv,
    remainingLifeMonths: params.isDisposedAsOf ? 0 : raw.remainingLifeMonths,
    isFullyDepreciated: params.isDisposedAsOf ? false : raw.isFullyDepreciated,
    reconciliation: {
      ...raw.reconciliation,
    },
  };
}

export function resolveAssetValuationAsOf(
  asset: any,
  asOfDateInput?: string | null,
  options: ResolveAssetValuationOptions = {}
): ResolvedAssetValuation {
  const assetId = Number(asset.id);
  const asOfDate = normalizeDateOnly(asOfDateInput);

  // 1. Resolve active disposal row first so effective calculation date respects disposal cutoff
  let disposalRow: ValuationDisposalRow | null = null;
  if (options.disposal !== undefined) {
    disposalRow = options.disposal;
  } else if (Number.isFinite(assetId) && assetId > 0) {
    disposalRow =
      (requireLegacySqliteSyncDb('resolveAssetValuationAsOf:disposal')
        .prepare(
          `SELECT id, asset_id, disposal_number, disposal_type, disposal_date, status,
                  gross_book_value, accumulated_depreciation, net_book_value,
                  sale_proceeds, disposal_expenses, profit_loss_amount
           FROM asset_disposals
           WHERE asset_id = ?
             AND COALESCE(status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
           ORDER BY disposal_date ASC, id DESC
           LIMIT 1`
        )
        .get(assetId) as ValuationDisposalRow | undefined) || null;
  }

  const disposalDate = disposalRow?.disposal_date
    ? normalizeDateOnly(disposalRow.disposal_date)
    : null;
  const isDisposedAsOf = Boolean(
    (disposalDate && disposalDate <= asOfDate) || (!disposalDate && asset.status === 'DISPOSED')
  );
  const effectiveCalculationDate =
    isDisposedAsOf && disposalDate && disposalDate < asOfDate ? disposalDate : asOfDate;

  // 2. Load ordered financial profile revisions (batch-provided when available, or guarded legacy sync fallback)
  let rawProfiles: any[] = [];
  if (options.profiles !== undefined) {
    rawProfiles = Array.isArray(options.profiles) ? [...options.profiles] : [];
  } else if (options.activeProfile !== undefined) {
    rawProfiles = options.activeProfile ? [options.activeProfile] : [];
  } else if (Number.isFinite(assetId) && assetId > 0) {
    rawProfiles = requireLegacySqliteSyncDb('resolveAssetValuationAsOf:profiles')
      .prepare(
        `SELECT * FROM asset_financial_profiles
         WHERE asset_id = ?
         ORDER BY effective_from ASC, profile_revision ASC`
      )
      .all(assetId) as any[];
    if (
      rawProfiles.length === 0 &&
      asset &&
      Object.prototype.hasOwnProperty.call(asset, 'capitalization_date') &&
      Object.prototype.hasOwnProperty.call(asset, 'useful_life_months') &&
      asset.capitalization_date &&
      asset.useful_life_months
    ) {
      rawProfiles = [asset];
    }
  } else if (
    asset &&
    Object.prototype.hasOwnProperty.call(asset, 'capitalization_date') &&
    Object.prototype.hasOwnProperty.call(asset, 'useful_life_months') &&
    asset.capitalization_date &&
    asset.useful_life_months
  ) {
    rawProfiles = [asset];
  }

  // Multi-book safety isolation: NEVER merge revisions from different financial books into one segmented calculation.
  const explicitBookId =
    options.financialBookId !== undefined &&
    options.financialBookId !== null &&
    Number.isFinite(Number(options.financialBookId)) &&
    Number(options.financialBookId) > 0
      ? Number(options.financialBookId)
      : null;

  let resolvedBookId: number | null = explicitBookId;
  if (explicitBookId !== null) {
    rawProfiles = rawProfiles.filter(
      (p) => p?.financial_book_id !== undefined && p?.financial_book_id !== null && Number(p.financial_book_id) === explicitBookId
    );
  } else {
    const distinctBookIds = Array.from(
      new Set(
        rawProfiles
          .map((p) => Number(p?.financial_book_id))
          .filter((bid) => Number.isFinite(bid) && bid > 0)
      )
    ).sort((a, b) => a - b);
    if (distinctBookIds.length >= 1) {
      resolvedBookId = distinctBookIds[0];
      if (distinctBookIds.length > 1) {
        rawProfiles = rawProfiles.filter((p) => Number(p?.financial_book_id) === resolvedBookId);
      }
    }
  }

  // Distinct gross acquisition cost from assets.acquisition_cost
  const acquisitionCost = roundToMinor(Number(asset.acquisition_cost) || 0);

  // Convert and sort revisions chronologically by effectiveFrom ASC, profileRevision ASC
  const validEngineProfiles = rawProfiles
    .map((row) => ({
      row,
      engineProfile: buildSegmentedEngineProfile(asset, row, acquisitionCost),
    }))
    .filter(
      (entry): entry is { row: any; engineProfile: SegmentedFinancialProfile } =>
        entry.engineProfile !== null
    )
    .sort((a, b) => {
      if (a.engineProfile.effectiveFrom !== b.engineProfile.effectiveFrom) {
        return a.engineProfile.effectiveFrom.localeCompare(b.engineProfile.effectiveFrom);
      }
      return Number(a.engineProfile.profileRevision) - Number(b.engineProfile.profileRevision);
    });

  // Historical as-of-date calculations use only revisions effective by effectiveCalculationDate
  let applicableEntries = validEngineProfiles.filter(
    (entry) => entry.engineProfile.effectiveFrom <= effectiveCalculationDate
  );
  if (applicableEntries.length === 0 && validEngineProfiles.length > 0) {
    const earliestEff = validEngineProfiles[0].engineProfile.effectiveFrom;
    applicableEntries = validEngineProfiles.filter(
      (entry) => entry.engineProfile.effectiveFrom === earliestEff
    );
  }

  const selectedEntry =
    applicableEntries.length > 0 ? applicableEntries[applicableEntries.length - 1] : null;
  const profileRow = selectedEntry?.row ?? null;
  const activeEngineProfile = selectedEntry?.engineProfile ?? null;
  const segmentedProfiles = applicableEntries.map((entry) => entry.engineProfile);

  // 3. Resolve adjustments rows
  let rawAdjustments: ValuationAdjustmentRow[] = [];
  if (options.adjustments !== undefined) {
    rawAdjustments = options.adjustments;
  } else if (Number.isFinite(assetId) && assetId > 0) {
    rawAdjustments = requireLegacySqliteSyncDb('resolveAssetValuationAsOf:adjustments')
      .prepare(
        `SELECT fa.*, fyc.fiscal_year, fyc.period_start, fyc.period_end, fyc.status as close_status
         FROM financial_adjustments fa
         LEFT JOIN financial_year_closes fyc ON fyc.id = fa.close_id
         WHERE fa.asset_id = ?
         ORDER BY fa.id ASC`
      )
      .all(assetId) as unknown as ValuationAdjustmentRow[];
  }

  // Isolate adjustments strictly to the resolved financial book when book IDs are present
  if (resolvedBookId !== null) {
    rawAdjustments = rawAdjustments.filter((adj) => {
      if (adj.financial_book_id === undefined || adj.financial_book_id === null) return true;
      return Number(adj.financial_book_id) === resolvedBookId;
    });
  }

  // Deduplicate adjustments by id
  const seenAdjustmentIds = new Set<number>();
  const dedupedAsc: ValuationAdjustmentRow[] = [];
  for (const adj of rawAdjustments) {
    const adjId = Number(adj.id);
    if (Number.isFinite(adjId) && seenAdjustmentIds.has(adjId)) {
      continue;
    }
    if (Number.isFinite(adjId)) {
      seenAdjustmentIds.add(adjId);
    }
    dedupedAsc.push(adj);
  }
  dedupedAsc.sort((a, b) => Number(a.id) - Number(b.id));
  const allAdjustments = [...dedupedAsc].sort((a, b) => Number(b.id) - Number(a.id));

  // 4. Distinct depreciable cost sourced from the effective financial profile
  const depreciableCost = activeEngineProfile
    ? activeEngineProfile.depreciableCost
    : profileRow && profileRow.depreciable_cost !== null && profileRow.depreciable_cost !== undefined
    ? roundToMinor(Number(profileRow.depreciable_cost))
    : acquisitionCost;

  // 5. Filter strictly APPROVED adjustments whose close period_end <= effectiveCalculationDate
  const appliedAdjustments = dedupedAsc.filter((adj) => {
    if (adj.status !== 'APPROVED') return false;
    if (!adj.period_end) return false;
    const periodEnd = normalizeDateOnly(adj.period_end, '');
    return Boolean(periodEnd && periodEnd <= effectiveCalculationDate);
  });

  const approvedAdjustmentsTotal = roundToMinor(
    appliedAdjustments.reduce((sum, adj) => sum + (Number(adj.signed_amount) || 0), 0)
  );

  // 6. Compute depreciation via authoritative segmented engine at effectiveCalculationDate
  const bookMethod: 'SLM' | 'WDV' =
    activeEngineProfile?.bookMethod ?? (asset.book_method === 'WDV' ? 'WDV' : 'SLM');

  let rawCalc: DepreciationResult | null = null;
  let rawSlm: DepreciationResult | null = null;
  let rawWdv: DepreciationResult | null = null;

  if (segmentedProfiles.length > 0) {
    if (options.includeComparisons) {
      rawSlm = computeSegmentedDepreciation(segmentedProfiles, effectiveCalculationDate, 'SLM');
      rawWdv = computeSegmentedDepreciation(segmentedProfiles, effectiveCalculationDate, 'WDV');
      if (options.overrideMethod === 'SLM') {
        rawCalc = rawSlm;
      } else if (options.overrideMethod === 'WDV') {
        rawCalc = rawWdv;
      } else {
        // Honor segment-specific method transitions when no global method override is requested
        rawCalc =
          segmentedProfiles.length === 1
            ? bookMethod === 'WDV'
              ? rawWdv
              : rawSlm
            : computeSegmentedDepreciation(segmentedProfiles, effectiveCalculationDate);
      }
    } else {
      rawCalc = computeSegmentedDepreciation(
        segmentedProfiles,
        effectiveCalculationDate,
        options.overrideMethod
      );
    }
  }

  const patchParams = {
    asOfDate,
    acquisitionCost,
    depreciableCost,
    approvedAdjustmentsTotal,
    isDisposedAsOf,
  };

  const calculation = patchDepreciationResult(rawCalc, patchParams);
  const slmResult = options.includeComparisons
    ? patchDepreciationResult(rawSlm, patchParams)
    : null;
  const wdvResult = options.includeComparisons
    ? patchDepreciationResult(rawWdv, patchParams)
    : null;

  const accumulatedDepreciation = rawCalc ? rawCalc.accumulatedDepreciation : 0;
  const preCutoffNbv = rawCalc
    ? Math.max(0, roundToMinor(rawCalc.netBookValue + approvedAdjustmentsTotal))
    : Math.max(0, roundToMinor(depreciableCost + approvedAdjustmentsTotal));

  const netBookValue = isDisposedAsOf ? 0 : preCutoffNbv;
  const netBookValueAtDisposal = isDisposedAsOf ? preCutoffNbv : null;

  return {
    asOfDate,
    effectiveCalculationDate,
    acquisitionCost,
    depreciableCost,
    residualValue: activeEngineProfile
      ? activeEngineProfile.residualValue
      : roundToMinor(Number(profileRow?.residual_value) || 0),
    bookMethod,
    usefulLifeMonths: activeEngineProfile
      ? activeEngineProfile.usefulLifeMonths
      : profileRow?.useful_life_months
      ? Number(profileRow.useful_life_months)
      : null,
    capitalizationDate: activeEngineProfile?.capitalizationDate ?? (profileRow?.capitalization_date || null),
    inServiceDate:
      activeEngineProfile?.inServiceDate ??
      (profileRow?.in_service_date || profileRow?.capitalization_date || null),
    expectedLifeEndDate: calculation?.expectedLifeEndDate ?? null,
    effectiveProfile: profileRow,
    isDisposedAsOf,
    disposalDate,
    disposalType: isDisposedAsOf ? (disposalRow?.disposal_type ?? null) : null,
    disposalNumber: isDisposedAsOf ? (disposalRow?.disposal_number ?? null) : null,
    netBookValueAtDisposal,
    accumulatedDepreciation,
    netBookValue,
    remainingLifeMonths: isDisposedAsOf ? 0 : (calculation?.remainingLifeMonths ?? 0),
    isFullyDepreciated: isDisposedAsOf ? false : (calculation?.isFullyDepreciated ?? false),
    approvedAdjustmentsTotal,
    appliedAdjustments,
    allAdjustments,
    disposal: disposalRow,
    calculation,
    slmResult,
    wdvResult,
  };
}

function dayBeforeIso(isoDate: string): string {
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - 1));
  return dt.toISOString().slice(0, 10);
}

export interface CloseSnapshotValuationInput {
  asset: any;
  periodStart: string;
  periodEnd: string;
  prevClosePeriodEnd?: string | null;
  prevSnapshot?: {
    opening_cost?: string | number | null;
    opening_nbv?: string | number | null;
    period_depreciation?: string | number | null;
    adjustment_amount?: string | number | null;
    accumulated_depreciation?: string | number | null;
    closing_nbv?: string | number | null;
  } | null;
  profiles?: any[];
  disposal?: ValuationDisposalRow | null;
  adjustments?: ValuationAdjustmentRow[];
  financialBookId?: number | null;
}

export interface CloseSnapshotValuationResult {
  included: boolean;
  excludeReason?: string;
  profileId: number;
  method: 'SLM' | 'WDV';
  engineVersion: string;
  acquisitionCost: number;
  depreciableCost: number;
  openingCost: number;
  openingNbv: number;
  periodDepreciation: number;
  adjustmentAmount: number;
  accumulatedDepreciation: number;
  closingNbv: number;
  isDisposedInPeriod: boolean;
  disposalNbvDerecognized: number;
  effectiveCalculationDate: string;
  currencyCode: string;
}

/**
 * Resolves authoritative financial-year close snapshot figures for a single asset
 * using Stage 2A segmented valuation and carrying forward any previous approved
 * close snapshot without modifying historical snapshot records.
 */
export function resolveCloseAssetSnapshotValuation(
  input: CloseSnapshotValuationInput
): CloseSnapshotValuationResult {
  const { asset, periodStart, periodEnd, prevClosePeriodEnd, prevSnapshot } = input;
  const currencyCode = String(asset.currency_code || 'INR');
  const acquisitionCost = roundToMinor(Number(asset.acquisition_cost) || 0);

  let rawProfiles = input.profiles;
  if (rawProfiles === undefined) {
    rawProfiles = requireLegacySqliteSyncDb('resolveCloseAssetSnapshotValuation:profiles')
      .prepare(
        `SELECT * FROM asset_financial_profiles
         WHERE asset_id = ?
         ORDER BY effective_from ASC, profile_revision ASC`
      )
      .all(Number(asset.id)) as any[];
  }

  let disposalRow = input.disposal;
  if (disposalRow === undefined) {
    disposalRow =
      (requireLegacySqliteSyncDb('resolveCloseAssetSnapshotValuation:disposal')
        .prepare(
          `SELECT id, asset_id, disposal_number, disposal_type, disposal_date, status,
                  gross_book_value, accumulated_depreciation, net_book_value,
                  sale_proceeds, disposal_expenses, profit_loss_amount
           FROM asset_disposals
           WHERE asset_id = ?
             AND COALESCE(status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
           ORDER BY disposal_date ASC, id DESC
           LIMIT 1`
        )
        .get(Number(asset.id)) as ValuationDisposalRow | undefined) || null;
  }

  const disposalDate = disposalRow?.disposal_date
    ? normalizeDateOnly(disposalRow.disposal_date)
    : null;

  // Exclude assets already disposed prior to this financial year
  if (disposalDate && disposalDate < periodStart) {
    return {
      included: false,
      excludeReason: 'DISPOSED_PRIOR_PERIOD',
      profileId: 0,
      method: 'SLM',
      engineVersion: '2.0.0-inasset-segmented',
      acquisitionCost,
      depreciableCost: acquisitionCost,
      openingCost: acquisitionCost,
      openingNbv: 0,
      periodDepreciation: 0,
      adjustmentAmount: 0,
      accumulatedDepreciation: 0,
      closingNbv: 0,
      isDisposedInPeriod: false,
      disposalNbvDerecognized: 0,
      effectiveCalculationDate: periodEnd,
      currencyCode,
    };
  }

  const validCapDates = (rawProfiles || [])
    .map((p) => (p?.capitalization_date ? String(p.capitalization_date).slice(0, 10) : ''))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  const earliestCapDate = validCapDates[0] || '';

  if (!earliestCapDate || (earliestCapDate > periodEnd && !prevSnapshot)) {
    return {
      included: false,
      excludeReason: earliestCapDate ? 'NOT_YET_CAPITALIZED' : 'MISSING_PROFILE',
      profileId: 0,
      method: 'SLM',
      engineVersion: '2.0.0-inasset-segmented',
      acquisitionCost,
      depreciableCost: acquisitionCost,
      openingCost: acquisitionCost,
      openingNbv: 0,
      periodDepreciation: 0,
      adjustmentAmount: 0,
      accumulatedDepreciation: 0,
      closingNbv: 0,
      isDisposedInPeriod: false,
      disposalNbvDerecognized: 0,
      effectiveCalculationDate: periodEnd,
      currencyCode,
    };
  }

  const valEnd = resolveAssetValuationAsOf(asset, periodEnd, {
    profiles: rawProfiles,
    disposal: disposalRow,
    adjustments: input.adjustments,
    financialBookId: input.financialBookId,
  });

  if (!valEnd.effectiveProfile) {
    return {
      included: false,
      excludeReason: 'MISSING_PROFILE',
      profileId: 0,
      method: 'SLM',
      engineVersion: '2.0.0-inasset-segmented',
      acquisitionCost,
      depreciableCost: acquisitionCost,
      openingCost: acquisitionCost,
      openingNbv: 0,
      periodDepreciation: 0,
      adjustmentAmount: 0,
      accumulatedDepreciation: 0,
      closingNbv: 0,
      isDisposedInPeriod: false,
      disposalNbvDerecognized: 0,
      effectiveCalculationDate: periodEnd,
      currencyCode,
    };
  }

  const openingRefDate = prevClosePeriodEnd
    ? normalizeDateOnly(prevClosePeriodEnd)
    : dayBeforeIso(periodStart);

  const valPrev =
    earliestCapDate < periodStart
      ? resolveAssetValuationAsOf(asset, openingRefDate, {
          profiles: rawProfiles,
          disposal: disposalRow,
          adjustments: input.adjustments,
          financialBookId: input.financialBookId,
        })
      : null;

  const adjustmentAmount = roundToMinor(
    valEnd.approvedAdjustmentsTotal - (valPrev ? valPrev.approvedAdjustmentsTotal : 0)
  );

  const calcSchedule = valEnd.calculation?.monthlySchedule ?? [];
  const rawPeriodDepreciation = roundToMinor(
    calcSchedule
      .filter((p) => p.periodStart >= periodStart && p.periodStart <= valEnd.effectiveCalculationDate)
      .reduce((sum, p) => sum + p.charge, 0)
  );

  const isDisposedInPeriod = Boolean(
    valEnd.isDisposedAsOf && disposalDate && disposalDate >= periodStart && disposalDate <= periodEnd
  );

  let openingNbv = 0;
  let periodDepreciation = rawPeriodDepreciation;
  let accumulatedDepreciation = valEnd.accumulatedDepreciation;
  let closingNbv = valEnd.netBookValue;

  if (prevSnapshot) {
    openingNbv = roundToMinor(Number(prevSnapshot.closing_nbv) || 0);
    const prevSnapAcc = roundToMinor(Number(prevSnapshot.accumulated_depreciation) || 0);
    const valPrevAcc = valPrev ? valPrev.accumulatedDepreciation : 0;

    if (Math.abs(prevSnapAcc - valPrevAcc) > 0.01) {
      // Carry-forward re-anchoring when a previously approved snapshot balance differs from inception calc
      const validEntries = (rawProfiles || [])
        .map((row) => ({
          row,
          engineProfile: buildSegmentedEngineProfile(asset, row, acquisitionCost),
        }))
        .filter(
          (e): e is { row: any; engineProfile: SegmentedFinancialProfile } =>
            e.engineProfile !== null && e.engineProfile.effectiveFrom <= valEnd.effectiveCalculationDate
        )
        .sort((a, b) => {
          if (a.engineProfile.effectiveFrom !== b.engineProfile.effectiveFrom) {
            return a.engineProfile.effectiveFrom.localeCompare(b.engineProfile.effectiveFrom);
          }
          return Number(a.engineProfile.profileRevision) - Number(b.engineProfile.profileRevision);
        });

      const beforeOrAtStart = validEntries.filter((e) => e.engineProfile.effectiveFrom <= periodStart);
      const afterStart = validEntries.filter((e) => e.engineProfile.effectiveFrom > periodStart);
      const anchorBase =
        beforeOrAtStart.length > 0
          ? beforeOrAtStart[beforeOrAtStart.length - 1].engineProfile
          : validEntries[0]?.engineProfile;

      if (anchorBase) {
        const anchoredProfiles: SegmentedFinancialProfile[] = [
          {
            ...anchorBase,
            effectiveFrom: periodStart,
            openingAccumulatedDepreciation: prevSnapAcc,
            openingBalanceAsOf: openingRefDate,
          },
          ...afterStart.map((e) => e.engineProfile),
        ];
        const anchoredCalc = computeSegmentedDepreciation(anchoredProfiles, valEnd.effectiveCalculationDate);
        periodDepreciation = roundToMinor(
          (anchoredCalc.monthlySchedule ?? [])
            .filter((p) => p.periodStart >= periodStart && p.periodStart <= valEnd.effectiveCalculationDate)
            .reduce((sum, p) => sum + p.charge, 0)
        );
        accumulatedDepreciation = anchoredCalc.accumulatedDepreciation;
        closingNbv = valEnd.isDisposedAsOf
          ? 0
          : Math.max(0, roundToMinor(openingNbv - periodDepreciation + adjustmentAmount));
      }
    }
  } else if (earliestCapDate < periodStart && valPrev) {
    openingNbv = valPrev.netBookValue;
  } else {
    // Acquired / capitalized within this financial year
    const firstSeg = valEnd.calculation?.segments?.[0];
    const firstCost = firstSeg ? firstSeg.depreciableCost : valEnd.depreciableCost;
    const firstOpeningAccum = valEnd.calculation?.openingAccumulatedDepreciation ?? 0;
    openingNbv = roundToMinor(Math.max(0, firstCost - firstOpeningAccum));
  }

  return {
    included: true,
    profileId: Number(valEnd.effectiveProfile.id),
    method: valEnd.bookMethod,
    engineVersion: valEnd.calculation?.engineVersion || '2.0.0-inasset-segmented',
    acquisitionCost,
    depreciableCost: valEnd.depreciableCost,
    openingCost: valEnd.depreciableCost,
    openingNbv,
    periodDepreciation,
    adjustmentAmount,
    accumulatedDepreciation,
    closingNbv,
    isDisposedInPeriod,
    disposalNbvDerecognized: isDisposedInPeriod ? (valEnd.netBookValueAtDisposal ?? 0) : 0,
    effectiveCalculationDate: valEnd.effectiveCalculationDate,
    currencyCode: String(valEnd.effectiveProfile.currency_code || currencyCode),
  };
}

