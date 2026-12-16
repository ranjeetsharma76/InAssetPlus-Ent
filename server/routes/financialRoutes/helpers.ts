// Shared helpers for registerFinancialRoutes (moved unchanged from financialRoutes.ts; audit A-14).

import { Express, Request, Response } from 'express';
import ExcelJS from 'exceljs';
import { getActiveDb } from '../../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import { requireAuth } from '../../middleware/authMiddleware.ts';
import {
  escapeCsv,
  appendAutoSizedExcelSheet,
  sendExcelWorkbook,
  sendCsvFile,
} from '../../utils/exportHelpers.ts';
import { runGoldenFixturesTest, roundToMinor } from '../../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../../valuationService.ts';
import { assertPermissionInScope } from '../../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../../services/auditLedgerService.ts';

// ==========================================
// 4.0 FINANCIAL BOOKS MANAGEMENT (MULTI-BOOK)
// ==========================================

export const VALID_BOOK_TYPES = new Set([
  'STATUTORY',
  'INCOME_TAX',
  'MANAGEMENT',
  'IFRS',
  'US_GAAP',
  'CUSTOM',
]);

export async function loadFinancialBookUsageCounts(activeDb: ReturnType<typeof getActiveDb>, bookId: number) {
  const [profiles, closes, snapshots, adjustments, batches, disposalEntries] = await Promise.all([
    activeDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM asset_financial_profiles WHERE financial_book_id = ?', [bookId]),
    activeDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM financial_year_closes WHERE financial_book_id = ?', [bookId]),
    activeDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM financial_close_snapshots WHERE financial_book_id = ?', [bookId]),
    activeDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM financial_adjustments WHERE financial_book_id = ?', [bookId]),
    activeDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM posting_batches WHERE financial_book_id = ?', [bookId]),
    activeDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM asset_disposal_book_entries WHERE financial_book_id = ?', [bookId]).catch(() => ({ cnt: 0 })),
  ]);
  const profileCount = Number(profiles?.cnt ?? 0);
  const closeCount = Number(closes?.cnt ?? 0);
  const snapshotCount = Number(snapshots?.cnt ?? 0);
  const adjustmentCount = Number(adjustments?.cnt ?? 0);
  const postingBatchCount = Number(batches?.cnt ?? 0);
  const disposalEntryCount = Number(disposalEntries?.cnt ?? 0);
  return {
    profile_count: profileCount,
    close_count: closeCount,
    snapshot_count: snapshotCount,
    adjustment_count: adjustmentCount,
    posting_batch_count: postingBatchCount,
    disposal_entry_count: disposalEntryCount,
    has_historical_records:
      profileCount + closeCount + snapshotCount + adjustmentCount + postingBatchCount + disposalEntryCount > 0,
  };
}

export async function computeIncomeTaxDepreciationReport(req: Request) {
  const currentUser: AuthenticatedUser = req.user!;
  const { company_id, as_of_date, financial_book_id } = req.query;
  const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
  const activeDb = getActiveDb();

  let requestedBookId: number | null = null;
  if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
    const parsedBook = Number(financial_book_id);
    if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
      throw new HttpError(400, 'Invalid financial_book_id parameter.');
    }
    const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
      'SELECT id, company_id FROM financial_books WHERE id = ?',
      [parsedBook]
    );
    if (!bookRow) {
      throw new HttpError(404, 'Financial book not found.');
    }
    assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
    if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
      throw new HttpError(403, 'Financial book does not belong to requested company.');
    }
    requestedBookId = parsedBook;
  }

  const asOf =
    typeof as_of_date === 'string' && as_of_date.trim().length >= 10
      ? as_of_date.trim().slice(0, 10)
      : new Date().toISOString().split('T')[0];
  const [asOfYearNum, asOfMonthNum] = asOf.split('-').map((n) => parseInt(n, 10));
  // Indian Fiscal Year: starts April 1, ends March 31
  const fyStartYear = asOfMonthNum >= 4 ? asOfYearNum : asOfYearNum - 1;
  const fyStartDate = `${fyStartYear}-04-01`;
  const fyEndDate = `${fyStartYear + 1}-03-31`;

    const getIndianFyStartYear = (ymd: string): number => {
      const parts = String(ymd || '').slice(0, 10).split('-').map((n) => parseInt(n, 10));
      if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
        return fyStartYear;
      }
      return parts[1] >= 4 ? parts[0] : parts[0] - 1;
    };

    const computeInclusiveDaysInFy = (putToUseYmd: string, targetFyStartYear: number): number => {
      const startMs = Date.parse(`${putToUseYmd.slice(0, 10)}T00:00:00Z`);
      const endMs = Date.parse(`${targetFyStartYear + 1}-03-31T00:00:00Z`);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return 0;
      // Inclusive of put-to-use date (e.g., Oct 3 to Mar 31 in a non-leap FY = 180 days -> full rate)
      return Math.floor((endMs - startMs) / 86400000) + 1;
    };

    // Fetch all active blocks
    const blocks = await activeDb.queryAll<any>(
      'SELECT * FROM income_tax_blocks WHERE is_active = 1 ORDER BY statutory_rate DESC'
    );
    const defaultTaxBlockId = blocks[0]?.id ?? null;

    // Fetch companies in scope so blocks are NEVER merged across separate legal entities.
    const companiesInScope =
      scopedCompanyId !== null
        ? await activeDb.queryAll<any>(
            "SELECT id, code, name, COALESCE(tax_regime, '115BAA') as tax_regime, COALESCE(effective_tax_rate, 0.2517) as effective_tax_rate FROM companies WHERE id = ? ORDER BY id ASC",
            [scopedCompanyId]
          )
        : await activeDb.queryAll<any>(
            "SELECT id, code, name, COALESCE(tax_regime, '115BAA') as tax_regime, COALESCE(effective_tax_rate, 0.2517) as effective_tax_rate FROM companies ORDER BY id ASC"
          );
    const companyById = new Map<
      number,
      { id: number; code: string; name: string; tax_regime: string; effective_tax_rate: number }
    >();
    for (const c of companiesInScope) {
      const effRate = Number(c.effective_tax_rate);
      companyById.set(Number(c.id), {
        id: Number(c.id),
        code: String(c.code || `CO-${c.id}`),
        name: String(c.name || `Entity #${c.id}`),
        tax_regime: String(c.tax_regime || '115BAA'),
        effective_tax_rate: Number.isFinite(effRate) && effRate > 0 ? effRate : 0.2517,
      });
    }

    // Load company-specific Income Tax rate overrides (income_tax_rate_rules) active during FY
    const rateOverrideMap = new Map<string, number>();
    try {
      const ruleRows = await activeDb.queryAll<any>(
        `SELECT company_id, block_id, tax_rate, effective_from, effective_to
         FROM income_tax_rate_rules
         WHERE is_active = 1
           AND effective_from <= ?
           AND (effective_to IS NULL OR effective_to = '' OR effective_to >= ?)
         ORDER BY effective_from DESC, id DESC`,
        [fyEndDate, fyStartDate]
      );
      for (const r of ruleRows) {
        const key = `${Number(r.company_id)}:${Number(r.block_id)}`;
        if (!rateOverrideMap.has(key)) {
          rateOverrideMap.set(key, Number(r.tax_rate));
        }
      }
    } catch {
      // Table optional before Wave 6B migrations
    }

    // Include all assets (active AND disposed) with profiles so historical block roll-forward
    // and Section 43(6)(c) disposal moneys-payable deductions are calculated accurately per legal entity.
    let assetSql = `
      SELECT a.id, a.company_id, comp.code as company_code, comp.name as company_name,
             a.site_id, s.name as site_name,
             a.department_id, dep.name as department_name,
             a.name, a.asset_number, a.serial_number, a.status, a.acquisition_cost, a.acquisition_date,
             COALESCE(a.asset_domain, 'ITAM') as asset_domain,
             a.category_id, cat.name as category_name, cat.tax_block_id,
             tb.id as block_id, tb.block_code, tb.block_name, tb.statutory_rate,
             p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
             p.capitalization_date, p.in_service_date, p.capitalization_basis,
             p.depreciation_start_convention, p.depreciation_rounding, p.currency_code
      FROM assets a
      JOIN asset_categories cat ON cat.id = a.category_id
      LEFT JOIN companies comp ON comp.id = a.company_id
      LEFT JOIN sites s ON s.id = a.site_id
      LEFT JOIN departments dep ON dep.id = a.department_id
      LEFT JOIN income_tax_blocks tb ON tb.id = COALESCE(cat.tax_block_id, ?)
      ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
      WHERE p.id IS NOT NULL
    `;
    const assetParams: any[] = [defaultTaxBlockId];
    if (scopedCompanyId !== null) {
      assetSql += ' AND a.company_id = ?';
      assetParams.push(scopedCompanyId);
    }
    const assets = await activeDb.queryAll<any>(assetSql, assetParams);
    const valuationCtx = await loadValuationContextForAssetsAsync(
      assets.map((a) => Number(a.id)),
      activeDb,
      { companyId: scopedCompanyId, financialBookId: requestedBookId }
    );

    interface BlockAssetWorkItem {
      raw: any;
      cost: number;
      taxCostBasisSource: 'ASSET_ACQUISITION_COST' | 'EARLIEST_PROFILE_COST';
      putToUseDate: string;
      acqFyStartYear: number;
      disposalDate: string | null;
      disposalFyStartYear: number | null;
      moneysPayable: number;
      bookNbv: number;
    }

    interface CompanyBlockBucket {
      companyId: number;
      companyCode: string;
      companyName: string;
      block: any;
      items: BlockAssetWorkItem[];
    }

    // Strictly isolate Indian Income Tax Section 32 blocks by (company_id, block_id).
    // Separate legal entities are separate assessees and MUST NEVER share block WDV or disposal offsets.
    const blockBuckets = new Map<string, CompanyBlockBucket>();
    const ensureCompanyBlockBucket = (companyId: number, block: any): CompanyBlockBucket => {
      const key = `${companyId}:${Number(block.id)}`;
      let existing = blockBuckets.get(key);
      if (!existing) {
        const comp = companyById.get(companyId) ?? {
          id: companyId,
          code: `CO-${companyId}`,
          name: `Entity #${companyId}`,
          tax_regime: '115BAA',
          effective_tax_rate: 0.2517,
        };
        existing = {
          companyId,
          companyCode: comp.code,
          companyName: comp.name,
          block,
          items: [],
        };
        blockBuckets.set(key, existing);
      }
      return existing;
    };

    // Pre-seed all active tax blocks when scoped to a single company so empty statutory blocks still appear.
    if (scopedCompanyId !== null) {
      for (const b of blocks) {
        ensureCompanyBlockBucket(scopedCompanyId, b);
      }
    }

    const blockById = new Map<number, any>();
    for (const b of blocks) {
      blockById.set(Number(b.id), b);
    }

    for (const a of assets) {
      const companyId = Number(a.company_id);
      const blockId = Number(a.block_id || blocks[0]?.id);
      const block = blockById.get(blockId);
      if (!block || !Number.isFinite(companyId) || companyId <= 0) continue;

      if (!companyById.has(companyId)) {
        companyById.set(companyId, {
          id: companyId,
          code: String(a.company_code || `CO-${companyId}`),
          name: String(a.company_name || `Entity #${companyId}`),
          tax_regime: '115BAA',
          effective_tax_rate: 0.2517,
        });
      }
      const bucket = ensureCompanyBlockBucket(companyId, block);

      const assetProfiles =
        valuationCtx.profilesByAssetId.get(Number(a.id)) ??
        (requestedBookId === null && a.capitalization_date && a.useful_life_months ? [a] : []);
      if (assetProfiles.length === 0) continue;

      const disposal = valuationCtx.disposalsByAssetId.get(Number(a.id)) ?? null;
      const valuation = resolveAssetValuationAsOf(a, asOf, {
        profiles: assetProfiles,
        disposal,
        adjustments: valuationCtx.adjustmentsByAssetId.get(Number(a.id)) ?? [],
        financialBookId: requestedBookId,
      });

      // Sort profile history chronologically (earliest revision first) so book-only policy revisions
      // or subsequent book revaluations NEVER distort historical Section 43(1) tax actual cost or put-to-use FY.
      const sortedProfiles = [...assetProfiles].sort((p1, p2) => {
        const revDiff = Number(p1.profile_revision ?? 1) - Number(p2.profile_revision ?? 1);
        if (revDiff !== 0) return revDiff;
        return Number(p1.id ?? 0) - Number(p2.id ?? 0);
      });
      const earliestProfile = sortedProfiles[0] ?? null;

      const putToUseDate = String(
        earliestProfile?.in_service_date ||
          earliestProfile?.capitalization_date ||
          a.acquisition_date ||
          valuation.inServiceDate ||
          valuation.capitalizationDate ||
          fyStartDate
      ).slice(0, 10);

      // Exclude assets put to use strictly AFTER the target fiscal year end
      if (putToUseDate > fyEndDate) continue;

      // Section 43(1) actual cost basis: prefer original recorded acquisition_cost on the asset;
      // fall back to earliest profile Rev 1 depreciable_cost (never a later book-only revision/revaluation).
      const rawAcqCost = Number(a.acquisition_cost ?? 0);
      const earliestProfileCost = Number(earliestProfile?.depreciable_cost ?? valuation.depreciableCost ?? 0);
      const taxActualCost =
        Number.isFinite(rawAcqCost) && rawAcqCost > 0
          ? roundToMinor(rawAcqCost)
          : roundToMinor(Math.max(0, earliestProfileCost));
      const taxCostBasisSource: 'ASSET_ACQUISITION_COST' | 'EARLIEST_PROFILE_COST' =
        Number.isFinite(rawAcqCost) && rawAcqCost > 0
          ? 'ASSET_ACQUISITION_COST'
          : 'EARLIEST_PROFILE_COST';

      const acqFy = getIndianFyStartYear(putToUseDate);
      const disposalDate = disposal?.disposal_date ? String(disposal.disposal_date).slice(0, 10) : null;
      const disposalFy = disposalDate ? getIndianFyStartYear(disposalDate) : null;
      const moneysPayable = disposal
        ? roundToMinor(Math.max(0, Number(disposal.sale_proceeds || 0)))
        : 0;

      bucket.items.push({
        raw: a,
        cost: taxActualCost,
        taxCostBasisSource,
        putToUseDate,
        acqFyStartYear: acqFy,
        disposalDate,
        disposalFyStartYear: disposalFy,
        moneysPayable,
        bookNbv: valuation.netBookValue,
      });
    }

    // Deterministic ordering: company_id ASC, statutory_rate DESC, block_id ASC
    const sortedBuckets = Array.from(blockBuckets.values()).sort((a, b) => {
      if (a.companyId !== b.companyId) return a.companyId - b.companyId;
      const rateDiff = (Number(b.block.statutory_rate) || 0) - (Number(a.block.statutory_rate) || 0);
      if (rateDiff !== 0) return rateDiff;
      return Number(a.block.id) - Number(b.block.id);
    });

    let grandTotalOpeningWdv = 0;
    let grandTotalCost = 0;
    let grandTotalDisposalsMoneysPayable = 0;
    let grandTotalTaxDepr = 0;
    let grandTotalAddDep32_1_iia = 0;
    let grandTotalTaxWdv = 0;
    let grandTotalBookNbv = 0;
    let grandTotalTimingDiff = 0;
    let grandTotalDeferredTax = 0;
    let grandTotalStcgSec50 = 0;
    let grandTotalStclSec50 = 0;

    const blockSummaries = sortedBuckets.map(({ companyId, companyCode, companyName, block, items }) => {
      const overrideRate = rateOverrideMap.get(`${companyId}:${Number(block.id)}`);
      const statutoryRate =
        overrideRate !== undefined && Number.isFinite(overrideRate) && overrideRate >= 0
          ? overrideRate
          : Number(block.statutory_rate) || 0;
      const companyMeta = companyById.get(companyId);
      const corpTaxRegime = companyMeta?.tax_regime || '115BAA';
      const corpTaxRate = companyMeta?.effective_tax_rate ?? 0.2517;
      const allowsAdditionalDep = corpTaxRegime === 'NORMAL_25' || corpTaxRegime === 'NORMAL_30' || corpTaxRegime === 'NORMAL';
      const isManufacturingPmBlock = String(block.block_code || '').includes('PLANT_MACHINERY');

      // 1. Deterministic year-by-year Section 32 & Section 43(6)(c) roll-forward for prior FYs
      //    strictly within THIS legal entity's block.
      const earliestFy = items.reduce(
        (minYear, it) => Math.min(minYear, it.acqFyStartYear),
        fyStartYear
      );

      let rolledOpeningWdv = 0;
      for (let y = earliestFy; y < fyStartYear; y++) {
        let yAddGt180 = 0;
        let yAddLt180 = 0;
        let yMoneysPayable = 0;
        let activeAssetsAtYearEnd = 0;

        for (const it of items) {
          if (it.acqFyStartYear === y) {
            const days = computeInclusiveDaysInFy(it.putToUseDate, y);
            if (days < 180) yAddLt180 += it.cost;
            else yAddGt180 += it.cost;
          }
          if (it.disposalFyStartYear !== null && it.disposalFyStartYear === y) {
            yMoneysPayable += it.moneysPayable;
          }
          if (it.acqFyStartYear <= y && (it.disposalFyStartYear === null || it.disposalFyStartYear > y)) {
            activeAssetsAtYearEnd++;
          }
        }

        const fullRatePool = rolledOpeningWdv + yAddGt180;
        const fullRateBase = Math.max(0, fullRatePool - yMoneysPayable);
        const excessProceeds = Math.max(0, yMoneysPayable - fullRatePool);
        const halfRateBase = Math.max(0, yAddLt180 - excessProceeds);

        if (activeAssetsAtYearEnd === 0) {
          // Section 50(2): block ceases to exist when all assets in the block are transferred
          rolledOpeningWdv = 0;
        } else {
          const yDepr = roundToMinor(fullRateBase * statutoryRate + halfRateBase * (statutoryRate * 0.5));
          rolledOpeningWdv = roundToMinor(Math.max(0, fullRateBase + halfRateBase - yDepr));
        }
      }

      // 2. Current Fiscal Year Section 32 + Section 43(6)(c) + Section 50 block computation
      let additionsMoreThan180 = 0;
      let additionsLessThan180 = 0;
      let currentFyMoneysPayable = 0;
      let activeAssetsAtTargetFyEnd = 0;
      let blockTotalCost = 0;
      let blockTotalBookNbv = 0;
      const assetScheduleRows: any[] = [];

      for (const it of items) {
        // Skip assets already disposed in a prior FY (they already affected prior-year roll-forward opening WDV)
        if (it.disposalFyStartYear !== null && it.disposalFyStartYear < fyStartYear) {
          continue;
        }

        const isCurrentFYAddition = it.acqFyStartYear === fyStartYear;
        const isDisposedInCurrentFY = it.disposalFyStartYear === fyStartYear;
        const daysInFY = isCurrentFYAddition
          ? computeInclusiveDaysInFy(it.putToUseDate, fyStartYear)
          : 365;
        const isLessThan180 = isCurrentFYAddition && daysInFY < 180;
        const effectiveTaxRate = isLessThan180 ? statutoryRate * 0.5 : statutoryRate;

        if (isCurrentFYAddition) {
          if (isLessThan180) additionsLessThan180 += it.cost;
          else additionsMoreThan180 += it.cost;
        }
        if (isDisposedInCurrentFY) {
          currentFyMoneysPayable += it.moneysPayable;
        } else {
          activeAssetsAtTargetFyEnd++;
        }

        // Illustrative per-asset compounded prior-year tax WDV (block-level WDV remains statutory basis)
        let assetOpeningWdv = 0;
        if (!isCurrentFYAddition) {
          let running = it.cost;
          for (let y = it.acqFyStartYear; y < fyStartYear; y++) {
            const rateForYear =
              y === it.acqFyStartYear && computeInclusiveDaysInFy(it.putToUseDate, y) < 180
                ? statutoryRate * 0.5
                : statutoryRate;
            running = roundToMinor(Math.max(0, running - roundToMinor(running * rateForYear)));
          }
          assetOpeningWdv = running;
        }

        const assetTaxBase = isDisposedInCurrentFY
          ? Math.max(0, (isCurrentFYAddition ? it.cost : assetOpeningWdv) - it.moneysPayable)
          : isCurrentFYAddition
          ? it.cost
          : assetOpeningWdv;
        const assetTaxDepr = isDisposedInCurrentFY ? 0 : roundToMinor(assetTaxBase * effectiveTaxRate);
        const assetClosingTaxWdv = isDisposedInCurrentFY
          ? 0
          : roundToMinor(Math.max(0, assetTaxBase - assetTaxDepr));
        const timingDiff = roundToMinor(it.bookNbv - assetClosingTaxWdv);

        if (!isDisposedInCurrentFY) {
          blockTotalCost += it.cost;
          blockTotalBookNbv += it.bookNbv;
        }

        const a = it.raw;
        assetScheduleRows.push({
          asset_id: a.id,
          asset_number: a.asset_number,
          name: a.name,
          company_id: a.company_id,
          company_code: a.company_code || companyCode,
          company_name: a.company_name || companyName,
          site_id: a.site_id || null,
          site_name: a.site_name || 'Unassigned Site',
          department_id: a.department_id || null,
          department_name: a.department_name || 'Unassigned Dept',
          category_id: a.category_id,
          category_name: a.category_name || 'Uncategorized',
          block_id: block.id,
          block_code: block.block_code,
          block_name: block.block_name,
          acquisition_date: a.acquisition_date || it.putToUseDate,
          date_put_to_use: it.putToUseDate,
          tax_cost_basis_source: it.taxCostBasisSource,
          is_current_fy_addition: isCurrentFYAddition,
          is_disposed_in_fy: isDisposedInCurrentFY,
          disposal_date: it.disposalDate,
          disposal_moneys_payable: isDisposedInCurrentFY ? it.moneysPayable : 0,
          tax_opening_wdv: assetOpeningWdv,
          addition_gt_180: isCurrentFYAddition && !isLessThan180 ? it.cost : 0,
          addition_lt_180: isCurrentFYAddition && isLessThan180 ? it.cost : 0,
          cost: it.cost,
          days_in_service_fy: daysInFY,
          half_year_rule_applied: isLessThan180,
          statutory_rate: statutoryRate,
          effective_tax_rate: effectiveTaxRate,
          tax_depreciation: assetTaxDepr,
          tax_closing_wdv: assetClosingTaxWdv,
          book_nbv: it.bookNbv,
          timing_difference: timingDiff,
          deferred_tax_impact: roundToMinor(timingDiff * corpTaxRate),
          corp_tax_rate_pct: Number((corpTaxRate * 100).toFixed(2)),
          tax_wdv_attribution_note: 'Pro-rata attribution; statutory Sec 43(6)(c) WDV is maintained at Block level.',
        });
      }

      const openingWdv = roundToMinor(rolledOpeningWdv);
      const addGt180 = roundToMinor(additionsMoreThan180);
      const addLt180 = roundToMinor(additionsLessThan180);
      const moneysPayable = roundToMinor(currentFyMoneysPayable);

      const totalAvailableBeforeDisposal = roundToMinor(openingWdv + addGt180 + addLt180);
      const hadDisposalsInCurrentFy = assetScheduleRows.some((r) => r.is_disposed_in_fy);
      const blockCeasedSec50_2 =
        activeAssetsAtTargetFyEnd === 0 &&
        hadDisposalsInCurrentFy &&
        (totalAvailableBeforeDisposal > 0 || moneysPayable > 0);

      const stcgSec50 =
        moneysPayable > totalAvailableBeforeDisposal
          ? roundToMinor(moneysPayable - totalAvailableBeforeDisposal)
          : 0;
      const stclSec50 =
        blockCeasedSec50_2 && totalAvailableBeforeDisposal > moneysPayable
          ? roundToMinor(totalAvailableBeforeDisposal - moneysPayable)
          : 0;

      const fullRatePool = openingWdv + addGt180;
      const fullRateBase = Math.max(0, fullRatePool - moneysPayable);
      const excessProceeds = Math.max(0, moneysPayable - fullRatePool);
      const halfRateBase = Math.max(0, addLt180 - excessProceeds);

      let blockTaxDepr = 0;
      let blockAddDep32_1_iia = 0;
      let blockClosingWdv = 0;
      if (activeAssetsAtTargetFyEnd > 0) {
        blockTaxDepr = roundToMinor(fullRateBase * statutoryRate + halfRateBase * (statutoryRate * 0.5));
        // Section 32(1)(iia): Additional Depreciation (20% full year / 10% <180d) on newly installed P&M under Normal tax regime
        if (allowsAdditionalDep && isManufacturingPmBlock) {
          const eligibleGt180 = Math.min(fullRateBase, addGt180);
          const eligibleLt180 = Math.min(halfRateBase, addLt180);
          blockAddDep32_1_iia = roundToMinor(eligibleGt180 * 0.20 + eligibleLt180 * 0.10);
        }
        blockClosingWdv = roundToMinor(
          Math.max(0, fullRateBase + halfRateBase - blockTaxDepr - blockAddDep32_1_iia)
        );
      }

      const blockBookNbv = roundToMinor(blockTotalBookNbv);
      const blockTimingDiff = roundToMinor(blockBookNbv - blockClosingWdv);
      const blockDeferredTax = roundToMinor(blockTimingDiff * corpTaxRate);

      grandTotalOpeningWdv += openingWdv;
      grandTotalCost += blockTotalCost;
      grandTotalDisposalsMoneysPayable += moneysPayable;
      grandTotalTaxDepr += blockTaxDepr;
      grandTotalAddDep32_1_iia += blockAddDep32_1_iia;
      grandTotalTaxWdv += blockClosingWdv;
      grandTotalBookNbv += blockBookNbv;
      grandTotalTimingDiff += blockTimingDiff;
      grandTotalDeferredTax += blockDeferredTax;
      grandTotalStcgSec50 += stcgSec50;
      grandTotalStclSec50 += stclSec50;

      return {
        company_id: companyId,
        company_code: companyCode,
        company_name: companyName,
        tax_regime: corpTaxRegime,
        effective_tax_rate: corpTaxRate,
        block_id: block.id,
        block_code: block.block_code,
        block_name: block.block_name,
        statutory_rate: statutoryRate,
        statutory_rate_percent: `${(statutoryRate * 100).toFixed(0)}%`,
        opening_wdv: openingWdv,
        additions_gt_180: addGt180,
        additions_lt_180: addLt180,
        disposals_moneys_payable: moneysPayable,
        block_ceased_sec50_2: blockCeasedSec50_2,
        short_term_capital_gain_sec50: stcgSec50,
        short_term_capital_loss_sec50: stclSec50,
        total_cost: roundToMinor(blockTotalCost),
        total_tax_depreciation: blockTaxDepr,
        additional_depreciation_32_1_iia: blockAddDep32_1_iia,
        total_allowable_tax_depreciation: roundToMinor(blockTaxDepr + blockAddDep32_1_iia),
        closing_tax_wdv: blockClosingWdv,
        total_book_nbv: blockBookNbv,
        book_vs_tax_diff: blockTimingDiff,
        estimated_deferred_tax: blockDeferredTax,
        asset_count: assetScheduleRows.filter((r) => !r.is_disposed_in_fy).length,
        disposed_in_fy_count: assetScheduleRows.filter((r) => r.is_disposed_in_fy).length,
        assets: assetScheduleRows,
      };
    });

    // Group block summaries cleanly per legal entity so multi-entity admin views remain entity-isolated
    const companyScheduleMap = new Map<
      number,
      {
        company_id: number;
        company_code: string;
        company_name: string;
        totals: {
          openingWdv: number;
          totalCost: number;
          disposalsMoneysPayable: number;
          taxDepreciation: number;
          taxWdv: number;
          bookNbv: number;
          timingDifference: number;
          shortTermCapitalGainSec50: number;
          shortTermCapitalLossSec50: number;
        };
        blocks: typeof blockSummaries;
      }
    >();
    for (const blk of blockSummaries) {
      let cs = companyScheduleMap.get(blk.company_id);
      if (!cs) {
        cs = {
          company_id: blk.company_id,
          company_code: blk.company_code,
          company_name: blk.company_name,
          totals: {
            openingWdv: 0,
            totalCost: 0,
            disposalsMoneysPayable: 0,
            taxDepreciation: 0,
            taxWdv: 0,
            bookNbv: 0,
            timingDifference: 0,
            shortTermCapitalGainSec50: 0,
            shortTermCapitalLossSec50: 0,
          },
          blocks: [],
        };
        companyScheduleMap.set(blk.company_id, cs);
      }
      cs.totals.openingWdv = roundToMinor(cs.totals.openingWdv + blk.opening_wdv);
      cs.totals.totalCost = roundToMinor(cs.totals.totalCost + blk.total_cost);
      cs.totals.disposalsMoneysPayable = roundToMinor(
        cs.totals.disposalsMoneysPayable + blk.disposals_moneys_payable
      );
      cs.totals.taxDepreciation = roundToMinor(cs.totals.taxDepreciation + blk.total_tax_depreciation);
      cs.totals.taxWdv = roundToMinor(cs.totals.taxWdv + blk.closing_tax_wdv);
      cs.totals.bookNbv = roundToMinor(cs.totals.bookNbv + blk.total_book_nbv);
      cs.totals.timingDifference = roundToMinor(cs.totals.timingDifference + blk.book_vs_tax_diff);
      cs.totals.shortTermCapitalGainSec50 = roundToMinor(
        cs.totals.shortTermCapitalGainSec50 + blk.short_term_capital_gain_sec50
      );
      cs.totals.shortTermCapitalLossSec50 = roundToMinor(
        cs.totals.shortTermCapitalLossSec50 + blk.short_term_capital_loss_sec50
      );
      cs.blocks.push(blk);
    }

    const unsupportedScenarios = [
      'Pre-system or external ERP opening block WDV overrides (opening WDV is rolled forward strictly from assets recorded in AssetPlus).',
      'Section 32(1)(iia) additional depreciation on newly acquired manufacturing plant & machinery.',
      'Section 43A foreign-exchange fluctuation adjustments to actual cost of imported assets.',
      'GST input tax credit (ITC) reversals, government subsidy/grant cost reductions (Explanation 10 to Section 43(1)), or Section 40A(3) cash-payment disallowances.',
      'Slump-sale, amalgamation, demerger, or succession block WDV allocations under Section 50B / 6th Proviso to Section 32(1).',
      'Unabsorbed depreciation carry-forward / set-off schedules under Section 32(2) and tax-return (ITR/Form 3CD) e-filing exports.',
    ];

  return {
    asOfDate: asOf,
    fiscalYear: `${fyStartYear}-${String(fyStartYear + 1).slice(-2)}`,
    fyStartDate,
    fyEndDate,
    scopedCompanyId,
    entityIsolationMode: 'PER_LEGAL_ENTITY',
    methodologyNote:
      'Tax depreciation is computed independently per legal entity (company_id) via deterministic year-by-year Indian Income Tax Act Section 32, Section 43(6)(c), and Section 50(1)/(2) block-of-assets roll-forward anchored to original asset acquisition cost (Section 43(1)) and earliest put-to-use date (inclusive 180-day half-year boundary). Book-only depreciation policy revisions or book revaluations do not mutate tax cost basis. Review unsupportedScenarios before statutory tax filing.',
    unsupportedScenarios,
    grandTotals: {
      openingWdv: roundToMinor(grandTotalOpeningWdv),
      totalCost: roundToMinor(grandTotalCost),
      disposalsMoneysPayable: roundToMinor(grandTotalDisposalsMoneysPayable),
      taxDepreciation: roundToMinor(grandTotalTaxDepr),
      additionalDepreciation32_1_iia: roundToMinor(grandTotalAddDep32_1_iia),
      taxWdv: roundToMinor(grandTotalTaxWdv),
      bookNbv: roundToMinor(grandTotalBookNbv),
      timingDifference: roundToMinor(grandTotalTimingDiff),
      shortTermCapitalGainSec50: roundToMinor(grandTotalStcgSec50),
      shortTermCapitalLossSec50: roundToMinor(grandTotalStclSec50),
      estimatedDeferredTaxLiability: roundToMinor(grandTotalDeferredTax),
      effectiveTaxRatePct:
        companiesInScope.length === 1
          ? Number(((companyById.get(Number(companiesInScope[0].id))?.effective_tax_rate ?? 0.2517) * 100).toFixed(2))
          : 25.17,
      taxRegime:
        companiesInScope.length === 1
          ? companyById.get(Number(companiesInScope[0].id))?.tax_regime || '115BAA'
          : 'MIXED',
    },
    companySchedules: Array.from(companyScheduleMap.values()),
    blocks: blockSummaries,
  };
}

export async function getFinancialRegisterExportData(req: Request) {
  const currentUser: AuthenticatedUser = req.user!;
  const { company_id, as_of_date, financial_book_id } = req.query;
  const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
  const activeDb = getActiveDb();

  let requestedBookId: number | null = null;
  if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
    const parsedBook = Number(financial_book_id);
    if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
      throw new HttpError(400, 'Invalid financial_book_id parameter.');
    }
    const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
      'SELECT id, company_id FROM financial_books WHERE id = ?',
      [parsedBook]
    );
    if (!bookRow) {
      throw new HttpError(404, 'Financial book not found.');
    }
    assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
    if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
      throw new HttpError(403, 'Financial book does not belong to requested company.');
    }
    requestedBookId = parsedBook;
  }

  const asOf =
    typeof as_of_date === 'string' && as_of_date.trim()
      ? as_of_date.trim().slice(0, 10)
      : new Date().toISOString().split('T')[0];

  let sql = `
    SELECT a.id, a.asset_number, a.name, a.acquisition_date, a.acquisition_cost, a.status,
           a.capitalization_type, a.currency_code,
           cat.name as category_name, s.name as site_name,
           e.display_name as custodian, p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value,
           p.useful_life_months, p.capitalization_date, p.in_service_date, p.capitalization_basis,
           p.depreciation_start_convention, p.depreciation_rounding
    FROM assets a
    JOIN asset_categories cat ON cat.id = a.category_id
    JOIN sites s ON s.id = a.site_id
    LEFT JOIN employees e ON e.id = a.assigned_employee_id
    ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
    WHERE 1=1
  `;
  const params: any[] = [];
  if (scopedCompanyId !== null) {
    sql += ' AND a.company_id = ?';
    params.push(scopedCompanyId);
  }
  sql += ' ORDER BY a.id ASC';
  const rows = await activeDb.queryAll<any>(sql, params);
  const valuationCtx = await loadValuationContextForAssetsAsync(
    rows.map((r) => Number(r.id)),
    activeDb,
    { companyId: scopedCompanyId, financialBookId: requestedBookId }
  );

  const exportRows: any[] = [];
  for (const r of rows) {
    const assetProfiles = requestedBookId
      ? valuationCtx.profilesByAssetId.get(Number(r.id)) ?? []
      : valuationCtx.profilesByAssetId.get(Number(r.id)) ??
        (r.capitalization_date && r.useful_life_months ? [r] : []);
    if (requestedBookId && assetProfiles.length === 0) {
      continue;
    }
    const valuation = resolveAssetValuationAsOf(r, asOf, {
      profiles: assetProfiles,
      disposal: valuationCtx.disposalsByAssetId.get(Number(r.id)) ?? null,
      adjustments: valuationCtx.adjustmentsByAssetId.get(Number(r.id)) ?? [],
      financialBookId: requestedBookId,
    });

    if (valuation.isDisposedAsOf) {
      continue;
    }

    exportRows.push({
      'Asset Number': r.asset_number,
      'Asset Name': r.name,
      'Category': r.category_name,
      'Location / Site': r.site_name,
      'Custodian': r.custodian || 'Unassigned',
      'Acquisition Date': r.acquisition_date || '',
      'Capitalization Date': valuation.capitalizationDate || '',
      'Date Put To Use': valuation.inServiceDate || valuation.capitalizationDate || '',
      'Book Method': valuation.bookMethod,
      'Acquisition Cost': valuation.acquisitionCost,
      'Depreciable Cost': valuation.depreciableCost,
      'Residual Value': valuation.residualValue,
      'Useful Life (Months)': valuation.usefulLifeMonths ?? '',
      'Approved Adjustments': valuation.approvedAdjustmentsTotal,
      'Accumulated Depreciation': valuation.accumulatedDepreciation,
      'Net Book Value': valuation.netBookValue,
      'Valuation Date': asOf,
    });
  }

  return { asOf, rows: exportRows };
}

// Helper for single asset schedule export
export async function getScheduleExportData(req: Request) {
  const currentUser: AuthenticatedUser = req.user!;
  const { asset_id, as_of_date, method, financial_book_id } = req.query;
  const assetId = Number(asset_id);
  const activeDb = getActiveDb();

  const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
  if (!asset) {
    throw new HttpError(404, 'Asset not found');
  }
  assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

  let requestedBookId: number | null = null;
  let selectedBookCode: string | null = null;
  if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
    const parsedBook = Number(financial_book_id);
    if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
      throw new HttpError(400, 'Invalid financial_book_id parameter.');
    }
    const bookRow = await activeDb.queryOne<{ id: number; company_id: number; book_code: string }>(
      'SELECT id, company_id, book_code FROM financial_books WHERE id = ?',
      [parsedBook]
    );
    if (!bookRow) {
      throw new HttpError(404, 'Financial book not found.');
    }
    assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
    if (Number(bookRow.company_id) !== Number(asset.company_id)) {
      throw new HttpError(403, 'Financial book does not belong to asset legal entity.');
    }
    requestedBookId = parsedBook;
    selectedBookCode = bookRow.book_code;
  }

  const valuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
    companyId: Number(asset.company_id),
    financialBookId: requestedBookId,
  });
  const profiles = valuationCtx.profilesByAssetId.get(assetId) ?? [];

  if (profiles.length === 0) {
    throw new HttpError(
      404,
      `Financial profile missing for asset ${asset.asset_number}${selectedBookCode ? ` in financial book ${selectedBookCode}` : ''}. Please configure a financial policy before exporting depreciation schedule.`
    );
  }

  const asOf =
    typeof as_of_date === 'string' && as_of_date.trim()
      ? as_of_date.trim().slice(0, 10)
      : new Date().toISOString().split('T')[0];
  const explicitMethodOverride = method === 'WDV' || method === 'SLM' ? method : undefined;
  const valuation = resolveAssetValuationAsOf(asset, asOf, {
    profiles,
    disposal: valuationCtx.disposalsByAssetId.get(assetId) ?? null,
    adjustments: valuationCtx.adjustmentsByAssetId.get(assetId) ?? [],
    financialBookId: requestedBookId,
    overrideMethod: explicitMethodOverride,
  });

  const rows = (valuation.calculation?.monthlySchedule ?? []).map((p) => ({
    'Period Index': p.periodIndex,
    'Period Label': p.periodLabel,
    'Period Start': p.periodStart,
    'Period End': p.periodEnd,
    'Opening NBV': p.openingNbv,
    'Depreciation Charge': p.charge,
    'Accumulated Depreciation': p.accumulatedDepreciation,
    'Closing NBV': p.closingNbv,
  }));

  const tagOrNum = asset.asset_number || asset.asset_tag || assetId;
  const bookSuffix = selectedBookCode ? `_${selectedBookCode}` : '';
  return {
    filenameBase: `Depreciation_Schedule_${tagOrNum}${bookSuffix}`,
    rows,
  };
}
