// Routes 02-financials-posting-batches of registerFinancialRoutes (moved unchanged from financialRoutes.ts; audit A-14).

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
import {
  VALID_BOOK_TYPES,
  loadFinancialBookUsageCounts,
  computeIncomeTaxDepreciationReport,
  getFinancialRegisterExportData,
  getScheduleExportData,
} from './helpers.ts';

export function registerFinancialPart2(app: Express) {
  // Book-Scoped GL Posting Batches & Reconciliation Feed
  app.get('/api/financials/posting-batches', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      let requestedBookId: number | null = null;
      if (req.query.financial_book_id !== undefined && String(req.query.financial_book_id).trim() !== '') {
        const parsedBook = Number(req.query.financial_book_id);
        if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id parameter.' });
        }
        const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM financial_books WHERE id = ?',
          [parsedBook]
        );
        if (!bookRow) {
          return res.status(404).json({ error: 'Financial book not found.' });
        }
        assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
        if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
          return res.status(403).json({ error: 'Financial book does not belong to requested company.' });
        }
        requestedBookId = parsedBook;
      }

      let sql = `
        SELECT pb.*, fyc.fiscal_year, fyc.period_start, fyc.period_end, fyc.status AS close_status,
               c.name AS company_name, c.code AS company_code,
               fb.book_code, fb.book_name, fb.book_type, fb.is_primary AS book_is_primary,
               u1.display_name AS created_by_name, u2.display_name AS approved_by_name,
               COALESCE(agg.line_count, 0) AS line_count,
               COALESCE(agg.total_debit, 0) AS total_debit,
               COALESCE(agg.total_credit, 0) AS total_credit
        FROM posting_batches pb
        JOIN financial_year_closes fyc ON fyc.id = pb.close_id
        JOIN companies c ON c.id = pb.company_id
        LEFT JOIN financial_books fb ON fb.id = pb.financial_book_id
        LEFT JOIN users u1 ON u1.id = pb.created_by_user_id
        LEFT JOIN users u2 ON u2.id = pb.approved_by_user_id
        LEFT JOIN (
          SELECT posting_batch_id,
                 COUNT(*) AS line_count,
                 COALESCE(SUM(CAST(debit_amount AS DECIMAL(18, 4))), 0) AS total_debit,
                 COALESCE(SUM(CAST(credit_amount AS DECIMAL(18, 4))), 0) AS total_credit
          FROM posting_batch_lines
          GROUP BY posting_batch_id
        ) agg ON agg.posting_batch_id = pb.id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND pb.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (requestedBookId !== null) {
        sql += ' AND pb.financial_book_id = ?';
        params.push(requestedBookId);
      }
      sql += ' ORDER BY pb.id DESC';
      const batches = await activeDb.queryAll<any>(sql, params);

      let totalDebitMinor = 0n;
      let totalCreditMinor = 0n;
      for (const b of batches) {
        const d = roundToMinor(Number(b.total_debit) || 0);
        const c = roundToMinor(Number(b.total_credit) || 0);
        b.total_debit = d;
        b.total_credit = c;
        b.line_count = Number(b.line_count) || 0;
        totalDebitMinor += BigInt(Math.round(d * 100));
        totalCreditMinor += BigInt(Math.round(c * 100));
      }
      const totalDebit = Number(totalDebitMinor) / 100;
      const totalCredit = Number(totalCreditMinor) / 100;

      res.json({
        batches,
        summary: {
          batchCount: batches.length,
          totalDebit,
          totalCredit,
          isBalanced: totalDebitMinor === totalCreditMinor,
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch posting batches');
    }
  });

  // ==========================================
  // 4. FINANCIAL MANAGEMENT & DEPRECIATION ENGINE
  // ==========================================

  // Live calculation endpoint for single asset at any asOfDate
  app.get('/api/financials/asset/:id/calculation', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const assetId = Number(req.params.id);
      const { as_of_date, method, financial_book_id } = req.query;
      const activeDb = getActiveDb();

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      let requestedBookId: number | null = null;
      if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
        const parsedBook = Number(financial_book_id);
        if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id parameter.' });
        }
        const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM financial_books WHERE id = ?',
          [parsedBook]
        );
        if (!bookRow) {
          return res.status(404).json({ error: 'Financial book not found.' });
        }
        if (Number(bookRow.company_id) !== Number(asset.company_id)) {
          return res.status(403).json({ error: 'Financial book does not belong to asset legal entity.' });
        }
        requestedBookId = parsedBook;
      }

      const valuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
        companyId: Number(asset.company_id),
        financialBookId: requestedBookId,
      });
      const profiles = valuationCtx.profilesByAssetId.get(assetId) ?? [];

      if (profiles.length === 0) {
        return res.status(404).json({
          error: `Financial profile missing for asset ${asset.asset_number}${requestedBookId ? ` in financial book #${requestedBookId}` : ''}. Please configure a financial policy before running depreciation calculations.`,
          code: 'FINANCIAL_PROFILE_MISSING',
          assetId: asset.id,
          assetNumber: asset.asset_number,
          financialBookId: requestedBookId,
          hasProfile: false,
        });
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
        includeComparisons: true,
      });
      const activeProfile = valuation.effectiveProfile ?? profiles[profiles.length - 1];

    res.json({
      activeProfile,
      calculation: valuation.calculation,
      slmComparison: valuation.slmResult,
      wdvComparison: valuation.wdvResult,
      adjustments: valuation.allAdjustments,
      disposal: valuation.disposal,
      valuation: {
        asOfDate: valuation.asOfDate,
        effectiveCalculationDate: valuation.effectiveCalculationDate,
        acquisitionCost: valuation.acquisitionCost,
        depreciableCost: valuation.depreciableCost,
        accumulatedDepreciation: valuation.accumulatedDepreciation,
        netBookValue: valuation.netBookValue,
        approvedAdjustmentsTotal: valuation.approvedAdjustmentsTotal,
        isDisposedAsOf: valuation.isDisposedAsOf,
        disposalDate: valuation.disposalDate,
        disposalType: valuation.disposalType,
        netBookValueAtDisposal: valuation.netBookValueAtDisposal,
        expectedLifeEndDate: valuation.expectedLifeEndDate,
      },
      asOfDate: asOf,
    });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to calculate depreciation');
    }
  });

  // Change financial profile / set new book method (FR-G-004, FR-E-009)
  app.put('/api/financials/asset/:id/profile', async (req: Request, res: Response) => {
    try {
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'financial.profiles.revise', {
        requiresCompanyWide: true,
      });

      const activeDb = getActiveDb();
      const rawRequestedBookId = req.body?.financial_book_id ?? req.query?.financial_book_id;
      let targetBookId: number | null = null;
      if (rawRequestedBookId !== undefined && rawRequestedBookId !== null && String(rawRequestedBookId).trim() !== '') {
        const parsedBook = Number(rawRequestedBookId);
        if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id.' });
        }
        targetBookId = parsedBook;
      }

      const assetRow = await activeDb.queryOne<{ id: number; company_id: number; status: string }>(
        'SELECT id, company_id, status FROM assets WHERE id = ?',
        [assetId]
      );
      if (!assetRow) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, assetRow.company_id, 'asset');
      if (assetRow.status === 'DISPOSED' || assetRow.status === 'WRITTEN_OFF') {
        return res.status(409).json({
          error: `Cannot revise financial depreciation profile of an asset in ${assetRow.status} status.`,
        });
      }

      if (targetBookId) {
        const bookRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM financial_books WHERE id = ?',
          [targetBookId]
        );
        if (!bookRow || Number(bookRow.company_id) !== Number(assetRow.company_id)) {
          return res.status(403).json({
            error: 'Financial book does not belong to the asset legal entity.',
          });
        }
      }

      const latestProfile = targetBookId
        ? await activeDb.queryOne<any>(
            `SELECT afp.* FROM asset_financial_profiles afp
             JOIN financial_books fb ON fb.id = afp.financial_book_id AND fb.company_id = afp.company_id
             WHERE afp.asset_id = ? AND afp.financial_book_id = ? AND afp.company_id = ?
             ORDER BY afp.profile_revision DESC LIMIT 1`,
            [assetId, targetBookId, assetRow.company_id]
          )
        : await activeDb.queryOne<any>(
            `SELECT afp.* FROM asset_financial_profiles afp
             JOIN financial_books fb ON fb.id = afp.financial_book_id AND fb.company_id = afp.company_id
             WHERE afp.asset_id = ? AND afp.company_id = ?
             ORDER BY CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END ASC, afp.financial_book_id ASC, afp.profile_revision DESC
             LIMIT 1`,
            [assetId, assetRow.company_id]
          );

      if (!latestProfile) {
        return res.status(404).json({ error: 'Company-owned financial profile not found for this asset and book.' });
      }
      assertTenantAccess(currentUser, latestProfile.company_id, 'financial profile');

      const {
        book_method = latestProfile.book_method,
        book_wdv_rate = latestProfile.book_wdv_rate,
        depreciable_cost = latestProfile.depreciable_cost,
        residual_value = latestProfile.residual_value,
        useful_life_months = latestProfile.useful_life_months,
        capitalization_date = latestProfile.capitalization_date,
        in_service_date = latestProfile.in_service_date,
        capitalization_basis = latestProfile.capitalization_basis,
        depreciation_start_convention = latestProfile.depreciation_start_convention,
        depreciation_rounding = latestProfile.depreciation_rounding,
        effective_from,
        change_reason,
      } = req.body ?? {};

      if (typeof change_reason !== 'string' || change_reason.trim().length === 0) {
        return res.status(400).json({ error: 'A justification/change reason is required for financial policy updates.' });
      }

      const depCostNum = Number(depreciable_cost);
      const residualNum = Number(residual_value);
      const lifeMonthsNum = Number(useful_life_months);
      if (!Number.isFinite(depCostNum) || depCostNum < 0) {
        return res.status(400).json({ error: 'Depreciable cost must be a valid non-negative number.' });
      }
      if (!Number.isFinite(residualNum) || residualNum < 0) {
        return res.status(400).json({ error: 'Residual value must be a valid non-negative number.' });
      }
      if (depCostNum < residualNum) {
        return res.status(400).json({ error: 'Depreciable cost cannot be less than residual value.' });
      }
      if (!Number.isFinite(lifeMonthsNum) || lifeMonthsNum < 1) {
        return res.status(400).json({ error: 'Useful life (months) must be at least 1.' });
      }
      if (book_method !== 'SLM' && book_method !== 'WDV') {
        return res.status(400).json({ error: 'Book method must be SLM or WDV.' });
      }
      const resolvedWdvRate = book_wdv_rate !== null && book_wdv_rate !== undefined && String(book_wdv_rate).trim() !== ''
        ? Number(book_wdv_rate)
        : 0.40;
      if (book_method === 'WDV' && (!Number.isFinite(resolvedWdvRate) || resolvedWdvRate <= 0 || resolvedWdvRate >= 1)) {
        return res.status(400).json({ error: 'WDV rate must be between 0.01 and 0.99.' });
      }

      const now = new Date().toISOString();

      // Validate optional effective_from (default: first day of current calendar month; explicit must be strict YYYY-MM-01)
      let resolvedEffectiveFrom: string;
      if (
        effective_from === undefined ||
        effective_from === null ||
        (typeof effective_from === 'string' && effective_from.trim() === '')
      ) {
        resolvedEffectiveFrom = `${now.slice(0, 7)}-01`;
      } else {
        if (typeof effective_from !== 'string') {
          return res.status(400).json({ error: 'effective_from must be a valid YYYY-MM-01 date string.' });
        }
        const effMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(effective_from);
        if (!effMatch) {
          return res.status(400).json({
            error: `Invalid effective_from "${effective_from}". Effective date must follow strict YYYY-MM-01 format.`,
          });
        }
        const effYear = Number(effMatch[1]);
        const effMonth = Number(effMatch[2]);
        const effDay = Number(effMatch[3]);
        const effUtc = new Date(Date.UTC(effYear, effMonth - 1, effDay));
        const isValidCalendarDate =
          effYear >= 1900 &&
          effUtc.getUTCFullYear() === effYear &&
          effUtc.getUTCMonth() === effMonth - 1 &&
          effUtc.getUTCDate() === effDay;
        if (!isValidCalendarDate) {
          return res.status(400).json({
            error: `Invalid calendar date "${effective_from}" for effective_from.`,
          });
        }
        if (effDay !== 1) {
          return res.status(400).json({
            error: `Mid-month effective_from "${effective_from}" is not allowed. Effective dates must fall on the first day of a calendar month (YYYY-MM-01).`,
          });
        }
        resolvedEffectiveFrom = effective_from;
      }

      const resolvedCapDate =
        capitalization_date && String(capitalization_date).trim()
          ? String(capitalization_date).trim()
          : latestProfile.capitalization_date;
      const resolvedInServiceDate =
        in_service_date && String(in_service_date).trim()
          ? String(in_service_date).trim()
          : latestProfile.in_service_date || resolvedCapDate;

      // Atomically validate concurrency invariants, period locks, and allocate next revision inside one transaction
      const nextRevision = await activeDb.withTransaction(async (tx) => {
        const currentLatest = await tx.queryOne<any>(
          `SELECT * FROM asset_financial_profiles
           WHERE asset_id = ? AND financial_book_id = ? AND company_id = ?
           ORDER BY profile_revision DESC LIMIT 1`,
          [assetId, latestProfile.financial_book_id, assetRow.company_id]
        );
        if (!currentLatest) {
          throw new HttpError(404, 'Financial profile no longer exists.');
        }

        const latestEffectiveRow = await tx.queryOne<{ max_effective_from: string | null }>(
          'SELECT MAX(effective_from) as max_effective_from FROM asset_financial_profiles WHERE asset_id = ? AND financial_book_id = ?',
          [assetId, currentLatest.financial_book_id]
        );
        const latestExistingEffective = String(
          latestEffectiveRow?.max_effective_from || currentLatest.effective_from || ''
        ).slice(0, 10);
        if (latestExistingEffective && resolvedEffectiveFrom < latestExistingEffective) {
          throw new HttpError(
            400,
            `Backdated revision rejected: effective_from ${resolvedEffectiveFrom} cannot be earlier than the latest existing revision effective_from (${latestExistingEffective}).`
          );
        }

        const lockedEffectiveClose = await tx.queryOne<{ fiscal_year: string; period_start: string; period_end: string }>(
          `SELECT fiscal_year, period_start, period_end
           FROM financial_year_closes
           WHERE company_id = ?
             AND financial_book_id = ?
             AND status = 'APPROVED'
             AND ? <= period_end
           ORDER BY period_end DESC
           LIMIT 1`,
          [currentLatest.company_id, currentLatest.financial_book_id, resolvedEffectiveFrom]
        );
        if (lockedEffectiveClose) {
          throw new HttpError(
            400,
            `Period Lock Violation: Fiscal Year ${lockedEffectiveClose.fiscal_year} is APPROVED and locked through ${lockedEffectiveClose.period_end}. Policy revision effective date ${resolvedEffectiveFrom} cannot fall on or before an approved close unless the financial year is formally reopened.`
          );
        }

        if (resolvedCapDate !== currentLatest.capitalization_date) {
          const lockedClose = await tx.queryOne<{ fiscal_year: string }>(
            `SELECT fiscal_year FROM financial_year_closes
             WHERE company_id = ? AND financial_book_id = ? AND status = 'APPROVED' AND ? >= period_start AND ? <= period_end
             ORDER BY period_end DESC
             LIMIT 1`,
            [currentLatest.company_id, currentLatest.financial_book_id, resolvedCapDate, resolvedCapDate]
          );
          if (lockedClose) {
            throw new HttpError(
              400,
              `Period Lock Violation: Fiscal Year ${lockedClose.fiscal_year} is APPROVED and locked. Cannot move capitalization date into a closed period.`
            );
          }
        }

        const allocatedRevision = Number(currentLatest.profile_revision) + 1;
        await tx.execute(
          `INSERT INTO asset_financial_profiles (
            company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
            capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
            book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
            effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?
          )`,
          [
            currentLatest.company_id,
            assetId,
            currentLatest.financial_book_id,
            allocatedRevision,
            resolvedCapDate,
            resolvedInServiceDate,
            capitalization_basis,
            depCostNum.toFixed(2),
            currentLatest.currency_code,
            residualNum.toFixed(2),
            lifeMonthsNum,
            book_method,
            book_method === 'WDV' ? String(resolvedWdvRate) : null,
            book_method === 'WDV' ? 'NOMINAL_ANNUAL_DIV_12' : null,
            depreciation_start_convention,
            depreciation_rounding,
            resolvedEffectiveFrom,
            change_reason.trim(),
            currentUser.id,
            now,
            currentUser.id,
            now,
          ]
        );

        await appendAuditLog(tx, {
          companyId: Number(currentLatest.company_id),
          targetType: 'FINANCIAL_PROFILE',
          targetId: assetId,
          eventType: 'PROFILE_REVISION_CREATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: {
            method: currentLatest.book_method,
            book_wdv_rate: currentLatest.book_wdv_rate,
            depreciable_cost: currentLatest.depreciable_cost,
            residual_value: currentLatest.residual_value,
            useful_life_months: currentLatest.useful_life_months,
            capitalization_date: currentLatest.capitalization_date,
            in_service_date: currentLatest.in_service_date,
            effective_from: currentLatest.effective_from,
            revision: currentLatest.profile_revision,
          },
          after: {
            method: book_method,
            book_wdv_rate: book_method === 'WDV' ? String(resolvedWdvRate) : null,
            depreciable_cost: depCostNum.toFixed(2),
            residual_value: residualNum.toFixed(2),
            useful_life_months: lifeMonthsNum,
            capitalization_date: resolvedCapDate,
            in_service_date: resolvedInServiceDate,
            effective_from: resolvedEffectiveFrom,
            revision: allocatedRevision,
          },
          reason: change_reason.trim(),
        });
        return allocatedRevision;
      });

      res.json({ success: true, profileRevision: nextRevision, effectiveFrom: resolvedEffectiveFrom });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update financial profile');
    }
  });
}
