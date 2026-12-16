// Shared helpers for registerDisposalBuybackRoutes (moved unchanged from disposalBuybackRoutes.ts; audit A-14).

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { buildUpsertSql } from '../../database/dialectSql.ts';
import { ITransactionContext } from '../../database/types.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import {
  requireAuth,
} from '../../middleware/authMiddleware.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../../utils/exportHelpers.ts';
import QRCode from 'qrcode';
import { roundToMinor } from '../../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../../valuationService.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from '../../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../../services/auditLedgerService.ts';

export class DisposalValidationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ==========================================
// 4. ASSET DISPOSALS & DECOMMISSIONING
// ==========================================

export function canViewBuybackOverrideAudit(user?: AuthenticatedUser | null): boolean {
  return hasPermissionInScope(user, 'buyback.policies.manage', { allowSiteScopedWithinCompany: true }) ||
    hasPermissionInScope(user, 'audit.logs.read', { allowSiteScopedWithinCompany: true });
}

export function serializeDisposalRecordForUser(row: any, allowOverrideAudit: boolean) {
  let calculatedOfferPrice: number | null = null;
  if (row.disposal_type === 'BUYBACK') {
    if (row.override_after_json) {
      try {
        const parsed = JSON.parse(row.override_after_json);
        if (typeof parsed.calculatedOfferPrice === 'number') {
          calculatedOfferPrice = parsed.calculatedOfferPrice;
        }
      } catch {}
    }
    if (
      calculatedOfferPrice === null &&
      row.capitalized_cost_snapshot !== null &&
      row.buyback_rate_pct !== null
    ) {
      calculatedOfferPrice = roundToMinor(
        (Number(row.capitalized_cost_snapshot) || 0) * ((Number(row.buyback_rate_pct) || 0) / 100)
      );
    }
  }

  const priceOverridden = Boolean(row.override_reason || row.overridden_at);
  const {
    override_after_json: _ignoredAfterJson,
    override_reason,
    overridden_at,
    overridden_by_user_id,
    overridden_by_name,
    ...rest
  } = row;

  if (allowOverrideAudit) {
    return {
      ...rest,
      override_reason,
      overridden_at,
      overridden_by_user_id,
      overridden_by_name,
      calculated_offer_price: calculatedOfferPrice,
      price_overridden: priceOverridden,
    };
  }

  return {
    ...rest,
    calculated_offer_price: calculatedOfferPrice,
    price_overridden: priceOverridden,
  };
}

// Export Disposals Excel (.xlsx) & CSV
export async function getDisposalsExportData(req: Request) {
  const activeDb = getActiveDb();
  const currentUser: AuthenticatedUser = req.user!;
  const allowOverrideAudit = canViewBuybackOverrideAudit(currentUser);
  const { company_id, financial_book_id, asset_domain } = req.query;
  const domainFilter =
    typeof asset_domain === 'string' && (asset_domain.toUpperCase() === 'ITAM' || asset_domain.toUpperCase() === 'EAM')
      ? asset_domain.toUpperCase()
      : null;
  const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
  let selectedBook: any = null;
  if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
    const parsedBook = Number(financial_book_id);
    if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
      throw new HttpError(400, 'Invalid financial_book_id parameter.');
    }
    const bookRow = await activeDb.queryOne<any>(
      'SELECT id, company_id, book_code, book_name, book_type, is_primary FROM financial_books WHERE id = ?',
      [parsedBook]
    );
    if (!bookRow) {
      throw new HttpError(404, 'Financial book not found.');
    }
    assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
    if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
      throw new HttpError(403, 'Financial book does not belong to requested company.');
    }
    selectedBook = bookRow;
  }

  let query = `
    SELECT d.*,
           a.asset_number, a.asset_tag, a.name as asset_name,
           a.serial_number, a.manufacturer, a.model,
           cat.name as category_name,
           s.name as site_name,
           c.name as company_name,
           u.display_name as recorded_by_name,
           ov.reason as override_reason,
           ov.occurred_at as overridden_at,
           ov.actor_user_id as overridden_by_user_id,
           ov.after_json as override_after_json,
           ovu.display_name as overridden_by_name
    FROM asset_disposals d
    JOIN assets a ON a.id = d.asset_id
    JOIN companies c ON c.id = d.company_id
    JOIN asset_categories cat ON cat.id = a.category_id
    LEFT JOIN sites s ON s.id = a.site_id
    JOIN users u ON u.id = d.recorded_by_user_id
    LEFT JOIN audit_logs ov ON ov.id = (
      SELECT MAX(al.id) FROM audit_logs al
      WHERE al.target_type = 'ASSET_DISPOSAL'
        AND al.target_id = d.id
        AND al.event_type = 'BUYBACK_PRICE_OVERRIDDEN'
    )
    LEFT JOIN users ovu ON ovu.id = ov.actor_user_id
    WHERE 1=1
  `;
  const params: any[] = [];
  if (scopedCompanyId !== null) {
    query += ' AND d.company_id = ?';
    params.push(scopedCompanyId);
  }
  if (domainFilter) {
    query += " AND COALESCE(a.asset_domain, 'ITAM') = ?";
    params.push(domainFilter);
  }
  query += ' ORDER BY d.id DESC';
  const rows = await activeDb.queryAll<any>(query, params);

  let bookEntryByDisposalId = new Map<number, any>();
  if (selectedBook && rows.length > 0) {
    const ids = rows.map((r) => Number(r.id));
    const placeholders = ids.map(() => '?').join(',');
    const bookEntries = await activeDb.queryAll<any>(
      `SELECT * FROM asset_disposal_book_entries
       WHERE financial_book_id = ? AND disposal_id IN (${placeholders})`,
      [Number(selectedBook.id), ...ids]
    );
    for (const be of bookEntries) {
      bookEntryByDisposalId.set(Number(be.disposal_id), be);
    }
  }

  return rows.map((raw) => {
    const r = serializeDisposalRecordForUser(raw, allowOverrideAudit);
    const be = selectedBook ? bookEntryByDisposalId.get(Number(r.id)) : null;
    return {
      'Disposal Number': r.disposal_number,
      'Disposal Date': r.disposal_date,
      ...(selectedBook
        ? {
            'Financial Book Code': selectedBook.book_code,
            'Financial Book Name': selectedBook.book_name,
            'Book Posting Reference': be?.posting_reference || '',
          }
        : {}),
      'Asset Number': r.asset_number,
      'Asset Tag': r.asset_tag || '',
      'Asset Name': r.asset_name,
      'Category': r.category_name,
      'Site': r.site_name || '',
      'Disposal Type': r.disposal_type,
      'Gross Book Value': Number(be ? be.gross_book_value : r.gross_book_value) || 0,
      'Accumulated Depreciation': Number(be ? be.accumulated_depreciation : r.accumulated_depreciation) || 0,
      'Net Book Value': Number(be ? be.net_book_value : r.net_book_value) || 0,
      'Calculated Offer Price':
        r.disposal_type === 'BUYBACK'
          ? r.calculated_offer_price ?? (Number(r.sale_proceeds) || 0)
          : '',
      'Sale Proceeds': Number(be ? be.sale_proceeds : r.sale_proceeds) || 0,
      'Price Overridden': r.price_overridden ? 'Yes' : 'No',
      ...(allowOverrideAudit
        ? {
            'Override Reason': r.override_reason || '',
            'Overridden By': r.overridden_by_name || '',
            'Overridden At': r.overridden_at || '',
          }
        : {}),
      'Disposal Expenses': Number(be ? be.disposal_expenses : r.disposal_expenses) || 0,
      'Net Gain / Loss': Number(be ? be.profit_loss_amount : r.profit_loss_amount) || 0,
      'Currency': (be?.currency_code) || r.currency_code,
      'Buyer / Vendor': r.buyer_or_vendor_name || '',
      'Invoice Ref': r.invoice_reference || '',
      'Certificate No': r.certificate_number || '',
      'Status': r.status,
      'Reason': r.reason || '',
      'Recorded By': r.recorded_by_name,
    };
  });
}

export const VALID_DISPOSAL_TYPES = new Set(['SALE', 'SCRAP', 'WRITE_OFF', 'DONATION', 'LOST_THEFT', 'BUYBACK']);

export const BUYBACK_ELIGIBLE_CATEGORY_CODES = new Set([
  'LAPTOP',
  'LAPTOPS',
  'WORKSTATION',
  'WORKSTATIONS',
  'MONITOR',
  'MONITORS',
]);

export function isBuybackEligibleCategory(categoryCode?: string | null, categoryName?: string | null): boolean {
  const code = String(categoryCode || '').trim().toUpperCase();
  const name = String(categoryName || '').trim().toUpperCase();
  if (BUYBACK_ELIGIBLE_CATEGORY_CODES.has(code)) {
    return true;
  }
  if (/\b(ACCESSOR|STAND|CABLE|BAG|DOCK|MOUNT|ADAPTER|CHARGER)\b/.test(name)) {
    return false;
  }
  return /\b(LAPTOPS?|WORKSTATIONS?|MONITORS?)\b/.test(name);
}

export function parseStrictYmd(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return trimmed;
}

export function parseStrictNonNegativeAmount(
  value: unknown,
  fieldName: string
): { ok: true; provided: boolean; value: number } | { ok: false; error: string } {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return { ok: true, provided: false, value: 0 };
  }
  if (typeof value === 'boolean') {
    return { ok: false, error: `${fieldName} must be a valid non-negative number` };
  }
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${fieldName} must be a finite non-negative number` };
  }
  return { ok: true, provided: true, value: roundToMinor(num) };
}

export async function executeAssetDisposal(currentUser: AuthenticatedUser, body: any) {
  const activeDb = getActiveDb();
  const {
    asset_id,
    disposal_type,
    disposal_date,
    sale_proceeds,
    disposal_expenses = '0.00',
    buyer_or_vendor_name,
    invoice_reference,
    certificate_number,
    reason,
    notes,
    override_reason,
    price_override_reason,
    currency_code: requestedCurrencyCode,
    book_fx_rates: requestedBookFxRates,
  } = body || {};

  if (!asset_id || !disposal_type || !disposal_date) {
    return { status: 400, error: 'Asset, disposal type, and disposal date are required' };
  }
  const assetIdNum = Number(asset_id);
  if (!Number.isInteger(assetIdNum) || assetIdNum <= 0) {
    return { status: 400, error: 'Invalid asset_id' };
  }
  if (!VALID_DISPOSAL_TYPES.has(String(disposal_type))) {
    return { status: 400, error: `Invalid disposal type: ${disposal_type}` };
  }

  const validDisposalDate = parseStrictYmd(disposal_date);
  if (!validDisposalDate) {
    return { status: 400, error: 'A valid disposal_date in strict YYYY-MM-DD format is required' };
  }

  const parsedExpenses = parseStrictNonNegativeAmount(disposal_expenses, 'disposal_expenses');
  if (!parsedExpenses.ok) {
    return { status: 400, error: parsedExpenses.error };
  }
  const parsedProceeds = parseStrictNonNegativeAmount(sale_proceeds, 'sale_proceeds');
  if (!parsedProceeds.ok) {
    return { status: 400, error: parsedProceeds.error };
  }

  try {
    const hasBookEntriesTable = await activeDb.tableExists('asset_disposal_book_entries');
    const hasGlEntriesTable = await activeDb.tableExists('asset_disposal_gl_entries');
    const data = await activeDb.withTransaction(async (tx) => {
      const asset = await tx.queryOne<any>(`
        SELECT a.*, cat.code as category_code, cat.name as category_name, cat.eligible_for_buyback,
               p.capitalization_date, p.in_service_date, p.capitalization_basis, p.depreciable_cost
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE a.id = ?
      `, [assetIdNum]);

      if (!asset) {
        throw new DisposalValidationError(404, 'Asset not found');
      }

      try {
        assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });
      } catch (err: any) {
        if (err instanceof HttpError) {
          throw new DisposalValidationError(err.status, err.message);
        }
        throw new DisposalValidationError(403, 'Forbidden: Asset belongs to another legal entity');
      }

      const company = await tx.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [asset.company_id]);
      if (!company || !company.code) {
        throw new DisposalValidationError(400, 'Invalid or missing legal entity company record for asset');
      }

      if (asset.status === 'DISPOSED') {
        throw new DisposalValidationError(400, 'Asset has already been decommissioned and disposed');
      }

      const existingActiveDisposal = await tx.queryOne<{ id: number; disposal_number: string }>(`
        SELECT id, disposal_number FROM asset_disposals
        WHERE asset_id = ? AND COALESCE(status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
        ORDER BY id DESC
        LIMIT 1
      `, [asset.id]);
      if (existingActiveDisposal) {
        throw new DisposalValidationError(
          400,
          `Duplicate Disposal Rejected: Asset already has an active disposal record (${existingActiveDisposal.disposal_number})`
        );
      }

      // Fetch full valuation context (profiles across ALL books, adjustments) inside transaction
      const txValuationCtx = await loadValuationContextForAssetsAsync([Number(asset.id)], tx, {
        companyId: Number(asset.company_id),
      });
      const assetProfiles = txValuationCtx.profilesByAssetId.get(Number(asset.id)) ?? [];
      const assetAdjustments = txValuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [];

      // Identify all applicable financial books for this asset (every book with a profile, plus primary book)
      const companyBooks = await tx.queryAll<any>(
        `SELECT * FROM financial_books
         WHERE company_id = ?
         ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END ASC, id ASC`,
        [asset.company_id]
      );
      const profileBookIdSet = new Set(assetProfiles.map((p) => Number(p.financial_book_id)));
      const affectedBooks = companyBooks.filter((b) => profileBookIdSet.has(Number(b.id)));
      const primaryBook =
        companyBooks.find((b) => Number(b.is_primary) === 1) ||
        affectedBooks[0] ||
        companyBooks[0] ||
        null;
      const booksForDisposal = affectedBooks.length > 0 ? affectedBooks : primaryBook ? [primaryBook] : [];

      // Enforce Locked Fiscal Period Guard across ALL affected financial books inside transaction!
      const checkBookIds = Array.from(
        new Set([
          ...booksForDisposal.map((b) => Number(b.id)),
          ...(primaryBook ? [Number(primaryBook.id)] : []),
        ])
      );
      if (checkBookIds.length > 0) {
        const bookPlaceholders = checkBookIds.map(() => '?').join(',');
        const lockedClose = await tx.queryOne<{
          fiscal_year: string;
          financial_book_id: number;
          book_code?: string;
          book_name?: string;
        }>(
          `SELECT fyc.fiscal_year, fyc.financial_book_id, fb.book_code, fb.book_name
           FROM financial_year_closes fyc
           LEFT JOIN financial_books fb ON fb.id = fyc.financial_book_id
           WHERE fyc.company_id = ?
             AND fyc.financial_book_id IN (${bookPlaceholders})
             AND fyc.status = 'APPROVED'
             AND ? >= fyc.period_start AND ? <= fyc.period_end
           ORDER BY fyc.id DESC
           LIMIT 1`,
          [asset.company_id, ...checkBookIds, validDisposalDate, validDisposalDate]
        );
        if (lockedClose) {
          const bookLabel = lockedClose.book_code
            ? `${lockedClose.book_code} (${lockedClose.book_name})`
            : `Book #${lockedClose.financial_book_id}`;
          throw new DisposalValidationError(
            400,
            `Period Lock Violation: Fiscal Year ${lockedClose.fiscal_year} in financial book ${bookLabel} is APPROVED and locked. Cannot record a disposal dated ${validDisposalDate} in a closed period unless reopened by Finance.`
          );
        }
      }

      // Resolve authoritative Stage 1E / 2A segmented valuation at validDisposalDate for PRIMARY book
      const primaryBookId = primaryBook ? Number(primaryBook.id) : null;
      const primaryBookProfiles = primaryBookId
        ? assetProfiles.filter((p) => Number(p.financial_book_id) === primaryBookId)
        : assetProfiles;
      const primaryBookAdjustments = primaryBookId
        ? assetAdjustments.filter((adj) => Number(adj.financial_book_id ?? primaryBookId) === primaryBookId)
        : assetAdjustments;

      const valuation = resolveAssetValuationAsOf(asset, validDisposalDate, {
        profiles: primaryBookProfiles.length > 0 ? primaryBookProfiles : assetProfiles,
        disposal: null,
        adjustments: primaryBookAdjustments,
        financialBookId: primaryBookProfiles.length > 0 ? primaryBookId : null,
      });
      const effectiveProfileOnDisposal =
        valuation.effectiveProfile ??
        primaryBookProfiles[primaryBookProfiles.length - 1] ??
        assetProfiles[assetProfiles.length - 1] ??
        null;

      const capDateStr = parseStrictYmd(effectiveProfileOnDisposal?.capitalization_date ?? asset.capitalization_date);
      const acqDateStr = parseStrictYmd(asset.acquisition_date);
      const floorCapDate = capDateStr || acqDateStr;
      if (floorCapDate && validDisposalDate < floorCapDate) {
        throw new DisposalValidationError(
          400,
          `Invalid Disposal Date: disposal_date (${validDisposalDate}) cannot precede the asset capitalization date (${floorCapDate}).`
        );
      }

      const effectiveAssetForBuyback = effectiveProfileOnDisposal
        ? {
            ...asset,
            capitalization_date: effectiveProfileOnDisposal.capitalization_date ?? asset.capitalization_date,
            in_service_date: effectiveProfileOnDisposal.in_service_date ?? asset.in_service_date,
            capitalization_basis: effectiveProfileOnDisposal.capitalization_basis ?? asset.capitalization_basis,
            depreciable_cost: effectiveProfileOnDisposal.depreciable_cost ?? asset.depreciable_cost,
          }
        : asset;

      // Evaluate buyback eligibility & Finance override controls if disposal method is BUYBACK
      let buybackPolicyId: number | null = null;
      let buybackRatePct: number | null = null;
      let assetAgeYears: number | null = null;
      let assetAgeMonths: number | null = null;
      let capitalizedCostSnapshot: string | null = null;
      let calculatedOfferPrice: number | null = null;
      let isPriceOverridden = false;
      let resolvedOverrideReason: string | null = null;
      let proceedsNum = parsedProceeds.value;
      let evalBracketLabel = '';

      if (disposal_type === 'BUYBACK') {
        if (String(asset.asset_domain || 'ITAM').toUpperCase() === 'EAM') {
          throw new DisposalValidationError(
            400,
            'Employee Buyback retirement is strictly limited to ITAM assets; EAM industrial/facility assets cannot be retired via Buyback.'
          );
        }
        const evalResult = await evaluateBuybackEligibility(effectiveAssetForBuyback, validDisposalDate, undefined, tx);
        if (!evalResult.isEligible) {
          throw new DisposalValidationError(
            400,
            `Asset is not eligible for buyback retirement: ${evalResult.statusMessage}`
          );
        }

        buybackPolicyId = evalResult.policyId;
        buybackRatePct = evalResult.ratePct;
        assetAgeYears = evalResult.ageYears;
        assetAgeMonths = evalResult.ageMonths;
        capitalizedCostSnapshot = evalResult.capitalizedCost.toFixed(2);
        calculatedOfferPrice = roundToMinor(evalResult.offerPrice);
        evalBracketLabel = evalResult.bracketLabel;

        if (!parsedProceeds.provided) {
          proceedsNum = calculatedOfferPrice;
        } else {
          const diff = Math.abs(parsedProceeds.value - calculatedOfferPrice);
          if (diff > 0.001) {
            if (!hasPermissionInScope(currentUser, 'buyback.policies.manage', { companyId: asset.company_id, requiresCompanyWide: true })) {
              throw new DisposalValidationError(
                403,
                'Unauthorized Override: Missing buyback.policies.manage permission to override the calculated employee buyback offer price.'
              );
            }
            const rawOverrideReason = String(override_reason ?? price_override_reason ?? '').trim();
            if (!rawOverrideReason) {
              throw new DisposalValidationError(
                400,
                'Override Reason Required: Overriding the calculated buyback offer price requires a mandatory override_reason.'
              );
            }
            isPriceOverridden = true;
            resolvedOverrideReason = rawOverrideReason;
            proceedsNum = parsedProceeds.value;
          } else {
            proceedsNum = calculatedOfferPrice;
          }
        }
      }

      const resolvedReason =
        (reason && String(reason).trim()) ||
        (disposal_type === 'BUYBACK'
          ? `Employee IT Asset Buyback retirement (${evalBracketLabel} @ ${(buybackRatePct ?? 0).toFixed(1)}%)`
          : '');

      if (!resolvedReason) {
        throw new DisposalValidationError(400, 'A disposal reason is required');
      }

      const transactionCurrency = String(
        requestedCurrencyCode || asset.currency_code || 'INR'
      )
        .trim()
        .toUpperCase();
      const fxRatesMap: Record<string, any> =
        requestedBookFxRates && typeof requestedBookFxRates === 'object' && !Array.isArray(requestedBookFxRates)
          ? requestedBookFxRates
          : {};

      const primaryBookForHeader =
        booksForDisposal.find((b) => Number(b.is_primary) === 1) || booksForDisposal[0] || null;
      const headerCurrency = String(
        primaryBookForHeader?.currency_code || asset.currency_code || transactionCurrency || 'INR'
      )
        .trim()
        .toUpperCase();

      let headerFxRate = 1;
      if (headerCurrency !== transactionCurrency) {
        const rawHeaderRate = primaryBookForHeader
          ? fxRatesMap[String(primaryBookForHeader.id)] ?? fxRatesMap[primaryBookForHeader.book_code]
          : undefined;
        const parsedHeaderRate =
          typeof rawHeaderRate === 'object' && rawHeaderRate !== null
            ? Number(rawHeaderRate.fx_rate ?? rawHeaderRate.rate)
            : Number(rawHeaderRate);
        if (!Number.isFinite(parsedHeaderRate) || parsedHeaderRate <= 0) {
          throw new DisposalValidationError(
            422,
            `Currency mismatch between primary disposal currency (${headerCurrency}) and disposal transaction currency (${transactionCurrency}). Supply an explicit positive FX rate in book_fx_rates.`
          );
        }
        headerFxRate = parsedHeaderRate;
      }

      const grossCost = roundToMinor(valuation.netBookValue + valuation.accumulatedDepreciation);
      const accDep = roundToMinor(valuation.accumulatedDepreciation);
      const nbv = roundToMinor(valuation.netBookValue);

      const expensesNum = parsedExpenses.value;
      const headerProceeds = roundToMinor(proceedsNum * headerFxRate);
      const headerExpenses = roundToMinor(expensesNum * headerFxRate);
      const profitLoss = roundToMinor(headerProceeds - headerExpenses - nbv);
      const now = new Date().toISOString();

      const seqRow = await tx.queryOne<{ last_value: number }>(
        "SELECT last_value FROM asset_number_sequences WHERE company_id = ? AND sequence_name = 'DISPOSAL'",
        [asset.company_id]
      );
      const nextSeq = (seqRow ? Number(seqRow.last_value) : 0) + 1;
      const seqUpsert = buildUpsertSql(tx.dialect, {
        table: 'asset_number_sequences',
        columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
        conflictColumns: ['company_id', 'sequence_name'],
        updateColumns: ['last_value', 'updated_at'],
      });
      await tx.execute(
        seqUpsert.sql,
        seqUpsert.buildParams({
          company_id: asset.company_id,
          sequence_name: 'DISPOSAL',
          last_value: nextSeq,
          updated_at: now,
        })
      );

      const disposalNumber = `DSP-${company.code}-${String(nextSeq).padStart(6, '0')}`;

      // CGST Act Sec 18(6) & Rule 44(6): Capital Goods ITC Reversal (5% per quarter over 60 months) vs Output GST
      const gstRatePct = Math.min(
        28,
        Math.max(0, Number(body?.gst_rate_pct ?? asset.gst_rate_pct ?? 18) || 0)
      );
      const hsnCode = body?.hsn_code ? String(body.hsn_code).trim().slice(0, 32) : (asset.hsn_code ?? null);
      const itcClaimed =
        String(asset.itc_eligibility || 'ELIGIBLE').toUpperCase() === 'ELIGIBLE'
          ? Math.max(0, Number(body?.itc_claimed_override ?? asset.itc_claimed_amount ?? 0) || 0)
          : 0;
      const gstOutputAmount =
        disposal_type === 'SALE' || disposal_type === 'SCRAP' || disposal_type === 'BUYBACK'
          ? roundToMinor(headerProceeds * (gstRatePct / 100))
          : 0;
      let gstItcReversal = 0;
      if (itcClaimed > 0 && floorCapDate) {
        const startDt = new Date(`${floorCapDate}T00:00:00Z`);
        const endDt = new Date(`${validDisposalDate}T00:00:00Z`);
        const monthsUsed =
          (endDt.getUTCFullYear() - startDt.getUTCFullYear()) * 12 +
          (endDt.getUTCMonth() - startDt.getUTCMonth()) +
          1;
        const quartersUsed = Math.max(1, Math.ceil(Math.max(1, monthsUsed) / 3));
        const remainingPct = Math.max(0, 1 - quartersUsed * 0.05); // 5% per quarter for 20 quarters (60 months)
        gstItcReversal = roundToMinor(itcClaimed * remainingPct);
      }
      const gstPayableAmount = roundToMinor(Math.max(gstOutputAmount, gstItcReversal));

      const disposalId = await tx.executeInsert(`
        INSERT INTO asset_disposals (
          company_id, asset_id, disposal_number, disposal_type, disposal_date,
          gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
          profit_loss_amount, currency_code, buyer_or_vendor_name, invoice_reference, certificate_number,
          reason, notes, status, recorded_by_user_id, created_at, updated_at,
          buyback_policy_id, buyback_rate_pct, asset_age_years, asset_age_months, capitalized_cost_snapshot,
          hsn_code, gst_rate_pct, gst_output_amount, gst_itc_reversal_sec18_6, gst_payable_amount
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECORDED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        asset.company_id, asset.id, disposalNumber, disposal_type, validDisposalDate,
        grossCost.toFixed(2), accDep.toFixed(2), nbv.toFixed(2), headerProceeds.toFixed(2), headerExpenses.toFixed(2),
        profitLoss.toFixed(2), headerCurrency, buyer_or_vendor_name || null,
        invoice_reference || null, certificate_number || null, resolvedReason, notes || null,
        currentUser.id, now, now,
        buybackPolicyId, buybackRatePct, assetAgeYears, assetAgeMonths, capitalizedCostSnapshot,
        hsnCode, gstRatePct, gstOutputAmount, gstItcReversal, gstPayableAmount,
      ]);
      if (!disposalId) {
        throw new Error('Failed to create asset disposal record');
      }

      const bookDisposalEntries: Array<{
        id: number;
        financial_book_id: number;
        book_code: string;
        book_name: string;
        book_type: string;
        is_primary: boolean;
        currency_code: string;
        source_currency_code: string;
        fx_rate_applied: number;
        gross_book_value: number;
        accumulated_depreciation: number;
        net_book_value: number;
        sale_proceeds: number;
        disposal_expenses: number;
        profit_loss_amount: number;
        posting_reference: string;
        posting_status: string;
        gl_line_count: number;
        gl_total_debit: number;
        gl_total_credit: number;
        gl_balanced: boolean;
      }> = [];

      if (booksForDisposal.length > 0 && hasBookEntriesTable) {
        for (const book of booksForDisposal) {
          const bId = Number(book.id);
          const bProfiles = assetProfiles.filter((p) => Number(p.financial_book_id) === bId);
          const bAdjustments = assetAdjustments.filter(
            (adj) => Number(adj.financial_book_id ?? bId) === bId
          );
          const bVal = resolveAssetValuationAsOf(asset, validDisposalDate, {
            profiles: bProfiles,
            disposal: null,
            adjustments: bAdjustments,
            financialBookId: bId,
          });

          const bookCurrency = String(book.currency_code || asset.currency_code || 'INR')
            .trim()
            .toUpperCase();
          const effectiveProfileCurrency = String(
            bVal.effectiveProfile?.currency_code || bookCurrency
          )
            .trim()
            .toUpperCase();

          // Fail closed if profile currency disagrees with its own financial book currency
          if (bProfiles.length > 0 && effectiveProfileCurrency !== bookCurrency) {
            throw new DisposalValidationError(
              422,
              `Currency integrity violation on financial book "${book.book_code}": profile currency (${effectiveProfileCurrency}) does not match book currency (${bookCurrency}). Disposal aborted to prevent cross-currency corruption.`
            );
          }

          // Fail closed if disposal transaction currency differs from book currency unless an explicit valid FX rate is supplied
          let fxRate = 1;
          if (bookCurrency !== transactionCurrency) {
            const rawRate = fxRatesMap[String(bId)] ?? fxRatesMap[book.book_code];
            const parsedRate =
              typeof rawRate === 'object' && rawRate !== null
                ? Number(rawRate.fx_rate ?? rawRate.rate)
                : Number(rawRate);
            if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
              throw new DisposalValidationError(
                422,
                `Currency mismatch on financial book "${book.book_code}" (${bookCurrency}) vs disposal transaction currency (${transactionCurrency}). Supply an explicit positive FX rate in book_fx_rates["${bId}"] (1 ${transactionCurrency} -> ${bookCurrency}); amounts will not be relabelled across currencies.`
              );
            }
            fxRate = parsedRate;
          }

          const bookProceeds = roundToMinor(proceedsNum * fxRate);
          const bookExpenses = roundToMinor(expensesNum * fxRate);
          const bAccDep = roundToMinor(bVal.accumulatedDepreciation);
          const bNbv = roundToMinor(bVal.netBookValue);
          // Gross carrying value in THIS book's functional currency (reconciles 1:1 with GL derecognition lines)
          const bGross = roundToMinor(bNbv + bAccDep);
          const bProfitLoss = roundToMinor(bookProceeds - bookExpenses - bNbv);
          const bProfileId = bVal.effectiveProfile?.id
            ? Number(bVal.effectiveProfile.id)
            : bProfiles[bProfiles.length - 1]?.id
            ? Number(bProfiles[bProfiles.length - 1].id)
            : null;
          const postingRef = `DSP-POST-${disposalNumber}-${book.book_code}`;

          // Construct genuine balanced double-entry GL journal lines in bookCurrency
          const glLines: Array<{
            account_code: string;
            account_name: string;
            description: string;
            debit: number;
            credit: number;
          }> = [];

          if (bAccDep > 0) {
            glLines.push({
              account_code: '1510',
              account_name: 'Accumulated Depreciation — Fixed Assets',
              description: `Derecognize accumulated depreciation for ${asset.asset_number} (${book.book_code})`,
              debit: bAccDep,
              credit: 0,
            });
          }
          if (bookProceeds > 0) {
            glLines.push({
              account_code: '1100',
              account_name: 'Disposal Proceeds Receivable / Clearing',
              description: `Disposal proceeds for ${asset.asset_number} (${disposalNumber}, ${book.book_code})`,
              debit: bookProceeds,
              credit: 0,
            });
          }
          if (bProfitLoss < 0) {
            glLines.push({
              account_code: '6210',
              account_name: 'Loss on Disposal of Fixed Asset',
              description: `Book loss on disposal of ${asset.asset_number} (${book.book_code})`,
              debit: roundToMinor(Math.abs(bProfitLoss)),
              credit: 0,
            });
          }
          if (bGross > 0) {
            glLines.push({
              account_code: '1500',
              account_name: 'Fixed Asset Gross Carrying Cost',
              description: `Derecognize gross carrying cost of ${asset.asset_number} (${book.book_code})`,
              debit: 0,
              credit: bGross,
            });
          }
          if (bookExpenses > 0) {
            glLines.push({
              account_code: '2120',
              account_name: 'Disposal Expenses Payable / Clearing',
              description: `Disposal expenses for ${asset.asset_number} (${disposalNumber}, ${book.book_code})`,
              debit: 0,
              credit: bookExpenses,
            });
          }
          if (bProfitLoss > 0) {
            glLines.push({
              account_code: '4210',
              account_name: 'Gain on Disposal of Fixed Asset',
              description: `Book gain on disposal of ${asset.asset_number} (${book.book_code})`,
              debit: 0,
              credit: bProfitLoss,
            });
          }

          // If zero-cost/zero-proceeds derecognition, record explicit balanced zero-value memo journal pair
          if (glLines.length === 0) {
            glLines.push(
              {
                account_code: '1510',
                account_name: 'Accumulated Depreciation — Fixed Assets',
                description: `Zero-value derecognition memo debit for ${asset.asset_number} (${book.book_code})`,
                debit: 0,
                credit: 0,
              },
              {
                account_code: '1500',
                account_name: 'Fixed Asset Gross Carrying Cost',
                description: `Zero-value derecognition memo credit for ${asset.asset_number} (${book.book_code})`,
                debit: 0,
                credit: 0,
              }
            );
          }

          const totalDebit = roundToMinor(glLines.reduce((s, l) => s + l.debit, 0));
          const totalCredit = roundToMinor(glLines.reduce((s, l) => s + l.credit, 0));
          if (totalDebit !== totalCredit) {
            throw new DisposalValidationError(
              500,
              `Disposal GL balance invariant violated for book "${book.book_code}": debits (${totalDebit.toFixed(2)}) != credits (${totalCredit.toFixed(2)}). Transaction rolled back.`
            );
          }

          const postingStatus = hasGlEntriesTable ? 'POSTED' : 'PENDING_POSTING';

          const entryId = await tx.executeInsert(
            hasGlEntriesTable
              ? `INSERT INTO asset_disposal_book_entries (
                   disposal_id, company_id, asset_id, financial_book_id, profile_id,
                   gross_book_value, accumulated_depreciation, net_book_value,
                   sale_proceeds, disposal_expenses, profit_loss_amount,
                   currency_code, source_currency_code, fx_rate_applied,
                   posting_status, posting_reference, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              : `INSERT INTO asset_disposal_book_entries (
                   disposal_id, company_id, asset_id, financial_book_id, profile_id,
                   gross_book_value, accumulated_depreciation, net_book_value,
                   sale_proceeds, disposal_expenses, profit_loss_amount,
                   currency_code, posting_status, posting_reference, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            hasGlEntriesTable
              ? [
                  disposalId,
                  asset.company_id,
                  asset.id,
                  bId,
                  bProfileId,
                  bGross.toFixed(2),
                  bAccDep.toFixed(2),
                  bNbv.toFixed(2),
                  bookProceeds.toFixed(2),
                  bookExpenses.toFixed(2),
                  bProfitLoss.toFixed(2),
                  bookCurrency,
                  transactionCurrency,
                  String(fxRate),
                  postingStatus,
                  postingRef,
                  now,
                  now,
                ]
              : [
                  disposalId,
                  asset.company_id,
                  asset.id,
                  bId,
                  bProfileId,
                  bGross.toFixed(2),
                  bAccDep.toFixed(2),
                  bNbv.toFixed(2),
                  bookProceeds.toFixed(2),
                  bookExpenses.toFixed(2),
                  bProfitLoss.toFixed(2),
                  bookCurrency,
                  postingStatus,
                  postingRef,
                  now,
                  now,
                ]
          );

          const resolvedEntryId = Number(entryId ?? 0);
          if (hasGlEntriesTable) {
            for (let idx = 0; idx < glLines.length; idx++) {
              const line = glLines[idx];
              await tx.execute(
                `INSERT INTO asset_disposal_gl_entries (
                   disposal_book_entry_id, disposal_id, company_id, financial_book_id, asset_id,
                   line_number, account_code, account_name, description,
                   debit_amount, credit_amount, currency_code, posting_reference,
                   entry_status, created_by_user_id, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?)`,
                [
                  resolvedEntryId,
                  disposalId,
                  asset.company_id,
                  bId,
                  asset.id,
                  idx + 1,
                  line.account_code,
                  line.account_name,
                  line.description,
                  line.debit.toFixed(2),
                  line.credit.toFixed(2),
                  bookCurrency,
                  postingRef,
                  currentUser.id,
                  now,
                ]
              );
            }
          }

          bookDisposalEntries.push({
            id: resolvedEntryId,
            financial_book_id: bId,
            book_code: book.book_code,
            book_name: book.book_name,
            book_type: book.book_type,
            is_primary: Number(book.is_primary) === 1,
            currency_code: bookCurrency,
            source_currency_code: transactionCurrency,
            fx_rate_applied: fxRate,
            gross_book_value: bGross,
            accumulated_depreciation: bAccDep,
            net_book_value: bNbv,
            sale_proceeds: bookProceeds,
            disposal_expenses: bookExpenses,
            profit_loss_amount: bProfitLoss,
            posting_reference: postingRef,
            posting_status: postingStatus,
            gl_line_count: hasGlEntriesTable ? glLines.length : 0,
            gl_total_debit: totalDebit,
            gl_total_credit: totalCredit,
            gl_balanced: hasGlEntriesTable && totalDebit === totalCredit,
          });
        }
      }

      const newCondition = disposal_type === 'BUYBACK' ? (asset.condition_code || 'GOOD') : 'SCRAP';

      const updateAssetRes = await tx.execute(`
        UPDATE assets SET
          status = 'DISPOSED',
          condition_code = ?,
          assigned_employee_id = NULL,
          updated_at = ?,
          updated_by_user_id = ?
        WHERE id = ? AND status != 'DISPOSED'
      `, [newCondition, now, currentUser.id, asset.id]);

      if (updateAssetRes.rowsAffected !== 1) {
        throw new Error('Asset status changed concurrently during disposal');
      }

      if (asset.assigned_employee_id) {
        await tx.execute(`
          INSERT INTO asset_custody_events (
            company_id, asset_id, event_type, from_employee_id, to_employee_id,
            effective_at, return_condition, notes, actor_user_id, created_at
          ) VALUES (?, ?, 'RETURN', ?, NULL, ?, ?, ?, ?, ?)
        `, [
          asset.company_id,
          asset.id,
          asset.assigned_employee_id,
          validDisposalDate,
          newCondition,
          disposal_type === 'BUYBACK'
            ? 'Custody ended upon Employee IT Asset Buyback retirement'
            : 'Custody ended upon asset disposal/decommissioning',
          currentUser.id,
          now,
        ]);
      }

      await appendAuditLog(tx, {
        companyId: Number(asset.company_id),
        siteId: asset.site_id ? Number(asset.site_id) : null,
        targetType: 'ASSET',
        targetId: Number(asset.id),
        eventType: 'ASSET_DISPOSED',
        actorUserId: currentUser.id,
        occurredAt: now,
        after: {
          disposalId,
          disposalNumber,
          disposalType: disposal_type,
          disposalDate: validDisposalDate,
          grossAcquisitionCost: grossCost,
          depreciableCost: valuation.depreciableCost,
          accumulatedDepreciation: accDep,
          netBookValue: nbv,
          approvedAdjustmentsTotal: valuation.approvedAdjustmentsTotal,
          saleProceeds: proceedsNum,
          calculatedOfferPrice,
          priceOverridden: isPriceOverridden,
          overrideReason: resolvedOverrideReason,
          overriddenByUserId: isPriceOverridden ? currentUser.id : null,
          overriddenAt: isPriceOverridden ? now : null,
          profitLoss,
          buybackRatePct,
          bookDisposalEntries,
        },
        reason: `Decommissioned & retired: ${disposalNumber} (${disposal_type}). Proceeds: ${proceedsNum}, Net Gain/Loss: ${profitLoss} (${bookDisposalEntries.length || 1} financial book(s))`,
      });

      if (isPriceOverridden && resolvedOverrideReason) {
        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET_DISPOSAL',
          targetId: Number(disposalId),
          eventType: 'BUYBACK_PRICE_OVERRIDDEN',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: {
            calculatedOfferPrice,
            buybackPolicyId,
            buybackRatePct,
            capitalizedCostSnapshot,
          },
          after: {
            disposalId,
            disposalNumber,
            assetId: asset.id,
            assetNumber: asset.asset_number,
            calculatedOfferPrice,
            finalSaleProceeds: proceedsNum,
            overrideDelta: roundToMinor(proceedsNum - (calculatedOfferPrice ?? 0)),
            overrideReason: resolvedOverrideReason,
            overridingUserId: currentUser.id,
            overridingUsername: currentUser.username,
            overridingRole: currentUser.role_code,
            overriddenAt: now,
          },
          reason: resolvedOverrideReason,
        });
      }

      return {
        success: true,
        id: disposalId,
        disposalNumber,
        disposalType: disposal_type,
        disposalDate: validDisposalDate,
        grossBookValue: grossCost,
        accumulatedDepreciation: accDep,
        netBookValue: nbv,
        profitLoss,
        saleProceeds: proceedsNum,
        calculatedOfferPrice,
        priceOverridden: isPriceOverridden,
        overrideReason: resolvedOverrideReason,
        overriddenBy: isPriceOverridden ? currentUser.display_name : null,
        overriddenAt: isPriceOverridden ? now : null,
        buybackRatePct,
        bookEntries: bookDisposalEntries,
      };
    });

    return { status: 201, data };
  } catch (err: any) {
    if (err instanceof DisposalValidationError) {
      return { status: err.status, error: err.message };
    }
    if (err instanceof HttpError) {
      return { status: err.status, error: err.message };
    }
    return { status: 500, error: `Disposal failed: ${err.message}` };
  }
}

export async function buildEmployeeClearanceExport(req: Request) {
  const activeDb = getActiveDb();
  const currentUser: AuthenticatedUser = req.user!;
  const empId = Number(req.params.id);
  const domainFilter =
    req.query.asset_domain === 'ITAM' || req.query.asset_domain === 'EAM'
      ? String(req.query.asset_domain)
      : null;
  const asOf =
    typeof req.query.as_of_date === 'string' && req.query.as_of_date.trim()
      ? req.query.as_of_date.trim().slice(0, 10)
      : new Date().toISOString().split('T')[0];

  const employee = await activeDb.queryOne<any>(`
    SELECT e.*, c.name as company_name, d.name as department_name, s.name as site_name
    FROM employees e
    JOIN companies c ON c.id = e.company_id
    LEFT JOIN departments d ON d.id = e.department_id
    LEFT JOIN sites s ON s.id = e.site_id
    WHERE e.id = ?
  `, [empId]);

  if (!employee) {
    throw new HttpError(404, 'Employee not found');
  }
  assertTenantAccess(currentUser, employee.company_id, 'employee');

  let assetSql = `
    SELECT a.*, cat.name as category_name, s.name as site_name
    FROM assets a
    JOIN asset_categories cat ON cat.id = a.category_id
    JOIN sites s ON s.id = a.site_id
    WHERE a.assigned_employee_id = ? AND a.status != 'DISPOSED'
  `;
  const assetParams: any[] = [empId];
  if (domainFilter) {
    assetSql += ' AND a.asset_domain = ?';
    assetParams.push(domainFilter);
  }
  assetSql += ' ORDER BY a.name ASC';

  const assets = await activeDb.queryAll<any>(assetSql, assetParams);
  const valuationCtx = await loadValuationContextForAssetsAsync(assets.map((a) => Number(a.id)), activeDb);

  const enrichedAssets = assets.map((a) => {
    const profiles = valuationCtx.profilesByAssetId.get(Number(a.id)) ?? [];
    const valuation = resolveAssetValuationAsOf(a, asOf, {
      profiles,
      disposal: valuationCtx.disposalsByAssetId.get(Number(a.id)) ?? null,
      adjustments: valuationCtx.adjustmentsByAssetId.get(Number(a.id)) ?? [],
    });
    return {
      ...a,
      net_book_value: roundToMinor(Number(valuation.netBookValue ?? a.acquisition_cost) || 0),
    };
  });

  const cleanName = (employee.display_name || 'employee').replace(/[^a-zA-Z0-9_-]/g, '_');
  const domainSuffix = domainFilter ? `_${domainFilter}` : '';
  return {
    employee,
    asOf,
    domainFilter,
    assets: enrichedAssets,
    filenameBase: `Clearance_${employee.employee_number}_${cleanName}${domainSuffix}_${asOf}`,
  };
}

// ==========================================
// EMPLOYEE IT ASSET BUYBACK & CONFIGURABLE POLICY (LIFECYCLE + DISPOSAL)
// ==========================================

export function normalizeYmd(dateInput?: string | null): string {
  if (!dateInput) return new Date().toISOString().split('T')[0];
  const m = String(dateInput).match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const parsed = new Date(dateInput);
  if (isNaN(parsed.getTime())) return new Date().toISOString().split('T')[0];
  return parsed.toISOString().split('T')[0];
}

export function addExactMonthsToYmd(ymd: string, monthsToAdd: number): string {
  const [yStr, mStr, dStr] = ymd.split('-');
  const y = Number(yStr);
  const m = Number(mStr) - 1; // 0-indexed
  const d = Number(dStr);
  const targetTotalMonths = y * 12 + m + monthsToAdd;
  const targetY = Math.floor(targetTotalMonths / 12);
  const targetM = targetTotalMonths % 12;
  const maxDaysInTargetMonth = new Date(Date.UTC(targetY, targetM + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, maxDaysInTargetMonth);
  return `${targetY}-${String(targetM + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

export function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().split('T')[0];
}

export async function resolveActiveBuybackPolicy(
  companyId: number,
  asOfDateStr?: string,
  dbCtx?: ITransactionContext
) {
  const activeDb = dbCtx ?? getActiveDb();
  const targetYmd = normalizeYmd(asOfDateStr);

  // Match policy effective on targetYmd (newest effective_from <= targetYmd within effective window)
  let pol = await activeDb.queryOne<any>(`
    SELECT p.*, u.display_name as created_by_name
    FROM buyback_policies p
    LEFT JOIN users u ON u.id = p.created_by_user_id
    WHERE p.company_id = ?
      AND p.is_active = 1
      AND p.effective_from <= ?
      AND (p.effective_to IS NULL OR p.effective_to >= ?)
    ORDER BY p.effective_from DESC, p.id DESC
    LIMIT 1
  `, [companyId, targetYmd, targetYmd]);

  if (!pol) {
    pol = await activeDb.queryOne<any>(`
      SELECT p.*, u.display_name as created_by_name
      FROM buyback_policies p
      LEFT JOIN users u ON u.id = p.created_by_user_id
      WHERE p.company_id = ? AND p.is_active = 1
      ORDER BY p.effective_from ASC, p.id DESC
      LIMIT 1
    `, [companyId]);
  }

  if (!pol && companyId !== 1) {
    pol = await activeDb.queryOne<any>(`
      SELECT p.*, u.display_name as created_by_name
      FROM buyback_policies p
      LEFT JOIN users u ON u.id = p.created_by_user_id
      WHERE p.company_id = 1 AND p.is_active = 1
      ORDER BY p.effective_from DESC, p.id DESC
      LIMIT 1
    `);
  }

  return pol || {
    id: null,
    company_id: companyId,
    policy_name: 'Approved Employee IT Asset Buyback Policy',
    min_age_years: 5.0,
    mid_tier_max_years: 6.0,
    tier_5_to_6_pct: 7.5,
    tier_over_6_pct: 5.0,
    effective_from: '2024-04-01',
    effective_to: null,
    is_active: 1,
    change_reason: 'Default system policy',
    created_by_name: 'System',
  };
}

// Helper: Calendar-accurate Buyback Eligibility & Configurable Policy Valuation
export async function evaluateBuybackEligibility(
  asset: any,
  asOfDateStr?: string,
  policyOverride?: any,
  dbCtx?: ITransactionContext
) {
  const asOfYmd = parseStrictYmd(asOfDateStr) || normalizeYmd(asOfDateStr);
  const policy = policyOverride || (await resolveActiveBuybackPolicy(Number(asset.company_id || 1), asOfYmd, dbCtx));
  const minAgeYears = Number(policy.min_age_years ?? 5.0);
  const midMaxYears = Number(policy.mid_tier_max_years ?? 6.0);
  const tier5To6Pct = Number(policy.tier_5_to_6_pct ?? 7.5);
  const tierOver6Pct = Number(policy.tier_over_6_pct ?? 5.0);

  // Strict 3-category policy: Laptops, Workstations, Monitors ONLY (asset-level overrides cannot bypass)
  const isEligibleCategory = isBuybackEligibleCategory(asset.category_code, asset.category_name);

  // Check both asset.capitalization_type and active profile capitalization_basis
  const capBasis = String(asset.capitalization_basis || asset.capitalization_type || 'CAPITALIZED')
    .trim()
    .toUpperCase();
  const isCapitalized =
    capBasis !== 'EXPENSED' &&
    String(asset.capitalization_type || 'CAPITALIZED').trim().toUpperCase() !== 'EXPENSED';

  // Capitalization info & original acquisition cost validation
  const capYmd = parseStrictYmd(asset.capitalization_date);
  const rawAcqCost = Number(asset.acquisition_cost);
  const hasValidAcqCost =
    asset.acquisition_cost !== null &&
    asset.acquisition_cost !== undefined &&
    String(asset.acquisition_cost).trim() !== '' &&
    Number.isFinite(rawAcqCost) &&
    rawAcqCost > 0;
  const hasValidCapitalization = Boolean(capYmd) && hasValidAcqCost;
  const capitalizedCost = hasValidAcqCost ? roundToMinor(rawAcqCost) : 0;

  let ageMonths = 0;
  let ageYears = 0;
  if (capYmd) {
    const [ay, am, ad] = capYmd.split('-').map(Number);
    const [cy, cm, cd] = asOfYmd.split('-').map(Number);
    if (asOfYmd >= capYmd) {
      ageMonths = (cy - ay) * 12 + (cm - am);
      if (cd < ad) ageMonths -= 1;
      ageMonths = Math.max(0, ageMonths);
      const acqUtc = Date.UTC(ay, am - 1, ad);
      const asOfUtc = Date.UTC(cy, cm - 1, cd);
      const elapsedDays = Math.max(0, Math.floor((asOfUtc - acqUtc) / 86400000));
      ageYears = roundToMinor(elapsedDays / 365.25);
    }
  }

  let isEligibleAge = false;
  let ratePct = 0;
  let bracketCode:
    | 'INELIGIBLE_CATEGORY'
    | 'INELIGIBLE_EXPENSED'
    | 'INVALID_CAPITALIZATION'
    | 'BELOW_MIN_AGE'
    | 'TIER_5_TO_6'
    | 'TIER_OVER_6' = 'BELOW_MIN_AGE';
  let bracketLabel = `< ${minAgeYears} Years (Ineligible)`;
  let statusMessage = '';

  if (!isEligibleCategory) {
    bracketCode = 'INELIGIBLE_CATEGORY';
    bracketLabel = 'Category Not Eligible';
    statusMessage = 'Employee buyback is strictly limited to Laptop, Workstation, and Monitor asset categories.';
  } else if (!isCapitalized) {
    bracketCode = 'INELIGIBLE_EXPENSED';
    bracketLabel = 'Expensed (Non-Capitalized)';
    statusMessage = 'Expensed assets are not eligible for employee buyback.';
  } else if (!hasValidCapitalization || !capYmd) {
    bracketCode = 'INVALID_CAPITALIZATION';
    bracketLabel = 'Invalid Capitalization Data';
    statusMessage = 'Asset is missing valid capitalization date or positive original capitalized acquisition cost.';
  } else {
    const minThresholdYmd = addExactMonthsToYmd(capYmd, Math.round(minAgeYears * 12));
    const midMaxThresholdYmd = addExactMonthsToYmd(capYmd, Math.round(midMaxYears * 12));

    if (asOfYmd < capYmd) {
      bracketCode = 'BELOW_MIN_AGE';
      bracketLabel = `< ${minAgeYears} Years (Not Eligible)`;
      statusMessage = `Evaluation date (${asOfYmd}) is earlier than capitalization date (${capYmd}). Eligible from ${minThresholdYmd}.`;
    } else if (asOfYmd < minThresholdYmd) {
      bracketCode = 'BELOW_MIN_AGE';
      bracketLabel = `< ${minAgeYears} Years (Not Eligible)`;
      statusMessage = `Asset age (${ageYears.toFixed(2)} yrs / ${ageMonths} mos) is under ${minAgeYears} years. Eligible from ${minThresholdYmd}.`;
    } else if (asOfYmd <= midMaxThresholdYmd) {
      isEligibleAge = true;
      ratePct = tier5To6Pct;
      bracketCode = 'TIER_5_TO_6';
      bracketLabel = `${minAgeYears} to ${midMaxYears} Years Inclusive`;
      statusMessage = `Eligible under ${minAgeYears}–${midMaxYears} yr inclusive policy (${ratePct}% of original capitalized acquisition cost).`;
    } else {
      isEligibleAge = true;
      ratePct = tierOver6Pct;
      bracketCode = 'TIER_OVER_6';
      bracketLabel = `More than ${midMaxYears} Years`;
      statusMessage = `Eligible under >${midMaxYears} yr policy (${ratePct}% of original capitalized acquisition cost).`;
    }
  }

  const valuationPercentage = ratePct / 100;
  const offerPrice =
    isEligibleAge && isEligibleCategory && isCapitalized && hasValidCapitalization
      ? roundToMinor(capitalizedCost * valuationPercentage)
      : 0;

  const isEligible =
    isEligibleCategory &&
    isCapitalized &&
    hasValidCapitalization &&
    isEligibleAge &&
    asset.status !== 'DISPOSED';

  return {
    isEligible,
    isEligibleCategory,
    isCapitalized,
    isEligibleAge,
    bracketCode,
    bracketLabel,
    capitalizedCost,
    capitalizationDate: capYmd || '',
    ageMonths,
    ageYears,
    ratePct,
    valuationPercentage,
    valuationPercentFormatted: `${ratePct.toFixed(1)}%`,
    offerPrice,
    policyId: policy.id ?? null,
    policyName: policy.policy_name || 'Approved Employee IT Asset Buyback Policy',
    policyEffectiveFrom: policy.effective_from || '2024-04-01',
    statusMessage,
  };
}
