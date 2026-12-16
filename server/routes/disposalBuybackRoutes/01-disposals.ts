// Routes 01-disposals of registerDisposalBuybackRoutes (moved unchanged from disposalBuybackRoutes.ts; audit A-14).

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
import { withIdempotency } from '../../utils/idempotency.ts';
import {
  canViewBuybackOverrideAudit,
  serializeDisposalRecordForUser,
  getDisposalsExportData,
  VALID_DISPOSAL_TYPES,
  BUYBACK_ELIGIBLE_CATEGORY_CODES,
  isBuybackEligibleCategory,
  parseStrictYmd,
  parseStrictNonNegativeAmount,
  executeAssetDisposal,
  buildEmployeeClearanceExport,
  normalizeYmd,
  addExactMonthsToYmd,
  addDaysYmd,
  resolveActiveBuybackPolicy,
  evaluateBuybackEligibility,
  DisposalValidationError,
} from './helpers.ts';

export function registerDisposalBuybackPart1(app: Express) {
  app.get('/api/disposals', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const allowOverrideAudit = canViewBuybackOverrideAudit(currentUser);
      const { company_id, type, asset_domain, financial_book_id } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const domainFilter = asset_domain === 'ITAM' || asset_domain === 'EAM' ? asset_domain : null;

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
        assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
        if (scopedCompanyId !== null && Number(bookRow.company_id) !== scopedCompanyId) {
          return res.status(403).json({ error: 'Financial book does not belong to requested company.' });
        }
        requestedBookId = parsedBook;
      }

      let query = `
        SELECT d.*,
               a.asset_number, a.asset_tag, a.name as asset_name, a.asset_domain,
               a.serial_number, a.manufacturer, a.model,
               cat.name as category_name, cat.code as category_code,
               s.name as site_name,
               c.name as company_name, c.code as company_code,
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
        WHERE COALESCE(d.status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
      `;
      const params: any[] = [];

      if (scopedCompanyId !== null) {
        query += ' AND d.company_id = ?';
        params.push(scopedCompanyId);
      }

      if (type) {
        query += ' AND d.disposal_type = ?';
        params.push(type);
      }

      if (domainFilter) {
        query += ' AND a.asset_domain = ?';
        params.push(domainFilter);
      }

      query += ' ORDER BY d.id DESC';
      const rawRows = await activeDb.queryAll<any>(query, params);

      // Hydrate per-book disposal entries for all returned disposal events
      const disposalIds = rawRows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id) && id > 0);
      const bookEntriesByDisposalId = new Map<number, any[]>();
      if (disposalIds.length > 0 && (await activeDb.tableExists('asset_disposal_book_entries'))) {
        const placeholders = disposalIds.map(() => '?').join(',');
        const entryRows = await activeDb.queryAll<any>(
          `SELECT be.*, fb.book_code, fb.book_name, fb.book_type, fb.is_primary AS book_is_primary
           FROM asset_disposal_book_entries be
           JOIN financial_books fb ON fb.id = be.financial_book_id
           WHERE be.disposal_id IN (${placeholders})
           ORDER BY CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END ASC, be.financial_book_id ASC`,
          disposalIds
        );
        for (const e of entryRows) {
          const did = Number(e.disposal_id);
          const arr = bookEntriesByDisposalId.get(did) || [];
          arr.push(e);
          bookEntriesByDisposalId.set(did, arr);
        }
      }

      const rows = rawRows.map((r) => {
        const serialized = serializeDisposalRecordForUser(r, allowOverrideAudit);
        const bookEntries = bookEntriesByDisposalId.get(Number(r.id)) || [];
        const selectedEntry = requestedBookId
          ? bookEntries.find((be) => Number(be.financial_book_id) === requestedBookId) || null
          : null;
        return {
          ...serialized,
          ...(selectedEntry
            ? {
                gross_book_value: selectedEntry.gross_book_value,
                accumulated_depreciation: selectedEntry.accumulated_depreciation,
                net_book_value: selectedEntry.net_book_value,
                sale_proceeds: selectedEntry.sale_proceeds,
                disposal_expenses: selectedEntry.disposal_expenses,
                profit_loss_amount: selectedEntry.profit_loss_amount,
                selected_book_code: selectedEntry.book_code,
                selected_book_name: selectedEntry.book_name,
                selected_book_posting_reference: selectedEntry.posting_reference,
              }
            : {}),
          book_entries: bookEntries,
        };
      });

      // Compute summary stats
      let totalGrossValue = 0;
      let totalAccumulatedDep = 0;
      let totalNetBookValue = 0;
      let totalSaleProceeds = 0;
      let totalExpenses = 0;
      let totalProfitLoss = 0;

      for (const r of rows) {
        totalGrossValue += Number(r.gross_book_value) || 0;
        totalAccumulatedDep += Number(r.accumulated_depreciation) || 0;
        totalNetBookValue += Number(r.net_book_value) || 0;
        totalSaleProceeds += Number(r.sale_proceeds) || 0;
        totalExpenses += Number(r.disposal_expenses) || 0;
        totalProfitLoss += Number(r.profit_loss_amount) || 0;
      }

      res.json({
        disposals: rows,
        financialBookId: requestedBookId,
        summary: {
          count: rows.length,
          total_disposals: rows.length,
          totalGrossValue: roundToMinor(totalGrossValue),
          total_gross_book_value: roundToMinor(totalGrossValue),
          totalAccumulatedDep: roundToMinor(totalAccumulatedDep),
          totalNetBookValue: roundToMinor(totalNetBookValue),
          totalSaleProceeds: roundToMinor(totalSaleProceeds),
          total_sale_proceeds: roundToMinor(totalSaleProceeds),
          totalExpenses: roundToMinor(totalExpenses),
          totalProfitLoss: roundToMinor(totalProfitLoss),
          net_profit_loss: roundToMinor(totalProfitLoss),
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch disposals');
    }
  });

  // Preview multi-book disposal impact (carrying value, NBV, gain/loss, currency & period-lock status across all books)
  app.get('/api/disposals/preview/:assetId', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const assetId = Number(req.params.assetId);
      const disposalDate =
        parseStrictYmd(req.query.disposal_date) || new Date().toISOString().split('T')[0];
      const proceedsNum = Math.max(0, Number(req.query.sale_proceeds || 0) || 0);
      const expensesNum = Math.max(0, Number(req.query.disposal_expenses || 0) || 0);

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      const transactionCurrency = String(
        req.query.currency_code || asset.currency_code || 'INR'
      )
        .trim()
        .toUpperCase();

      const valuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
        companyId: Number(asset.company_id),
      });
      const allProfiles = valuationCtx.profilesByAssetId.get(assetId) ?? [];
      const allAdjustments = valuationCtx.adjustmentsByAssetId.get(assetId) ?? [];

      const companyBooks = await activeDb.queryAll<any>(
        `SELECT * FROM financial_books
         WHERE company_id = ?
         ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END ASC, id ASC`,
        [asset.company_id]
      );
      const profileBookIds = new Set(allProfiles.map((p) => Number(p.financial_book_id)));
      const affectedBooks = companyBooks.filter((b) => profileBookIds.has(Number(b.id)));
      const primaryActiveBook =
        companyBooks.find((b) => Number(b.is_primary) === 1) ||
        companyBooks.find((b) => Number(b.is_active) === 1) ||
        companyBooks[0] ||
        null;
      const booksToEvaluate =
        affectedBooks.length > 0 ? affectedBooks : primaryActiveBook ? [primaryActiveBook] : [];

      const perBookPreview = [];
      for (const book of booksToEvaluate) {
        const bId = Number(book.id);
        const bookProfiles = allProfiles.filter((p) => Number(p.financial_book_id) === bId);
        const bookAdjustments = allAdjustments.filter(
          (adj) => Number(adj.financial_book_id ?? bId) === bId
        );
        const val = resolveAssetValuationAsOf(asset, disposalDate, {
          profiles: bookProfiles,
          disposal: null,
          adjustments: bookAdjustments,
          financialBookId: bId,
        });
        const bookCurrency = String(book.currency_code || asset.currency_code || 'INR')
          .trim()
          .toUpperCase();
        const profileCurrency = String(
          val.effectiveProfile?.currency_code || bookCurrency
        )
          .trim()
          .toUpperCase();
        const currencyMismatch = bookCurrency !== transactionCurrency;
        const profileCurrencyMismatch = profileCurrency !== bookCurrency;
        const bookGrossCarrying = roundToMinor(val.netBookValue + val.accumulatedDepreciation);

        const lockedClose = await activeDb.queryOne<{ fiscal_year: string }>(
          `SELECT fiscal_year FROM financial_year_closes
           WHERE company_id = ? AND financial_book_id = ? AND status = 'APPROVED'
             AND ? >= period_start AND ? <= period_end
           ORDER BY id DESC LIMIT 1`,
          [asset.company_id, bId, disposalDate, disposalDate]
        );
        perBookPreview.push({
          financial_book_id: bId,
          book_code: book.book_code,
          book_name: book.book_name,
          book_type: book.book_type,
          is_primary: Number(book.is_primary) === 1,
          currency_code: bookCurrency,
          transaction_currency_code: transactionCurrency,
          currency_mismatch: currencyMismatch,
          profile_currency_mismatch: profileCurrencyMismatch,
          requires_fx_rate: currencyMismatch,
          gross_book_value: bookGrossCarrying,
          accumulated_depreciation: val.accumulatedDepreciation,
          net_book_value: val.netBookValue,
          sale_proceeds: currencyMismatch ? null : roundToMinor(proceedsNum),
          disposal_expenses: currencyMismatch ? null : roundToMinor(expensesNum),
          profit_loss_amount: currencyMismatch
            ? null
            : roundToMinor(proceedsNum - expensesNum - val.netBookValue),
          period_locked: Boolean(lockedClose),
          locked_fiscal_year: lockedClose?.fiscal_year ?? null,
        });
      }

      res.json({
        asset_id: assetId,
        asset_number: asset.asset_number,
        disposal_date: disposalDate,
        transaction_currency_code: transactionCurrency,
        any_book_locked: perBookPreview.some((b) => b.period_locked),
        any_currency_mismatch: perBookPreview.some(
          (b) => b.currency_mismatch || b.profile_currency_mismatch
        ),
        books: perBookPreview,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to preview multi-book disposal impact');
    }
  });

  // Fetch per-book financial entries & balanced double-entry GL postings for a single disposal event
  app.get('/api/disposals/:id/book-entries', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const disposalId = Number(req.params.id);
      const disposal = await activeDb.queryOne<any>('SELECT * FROM asset_disposals WHERE id = ?', [disposalId]);
      if (!disposal) {
        return res.status(404).json({ error: 'Disposal record not found' });
      }
      assertTenantAccess(currentUser, disposal.company_id, 'disposal', { siteId: disposal.site_id });

      const entries = await activeDb.queryAll<any>(
        `SELECT be.*, fb.book_code, fb.book_name, fb.book_type, fb.is_primary AS book_is_primary
         FROM asset_disposal_book_entries be
         JOIN financial_books fb ON fb.id = be.financial_book_id
         WHERE be.disposal_id = ?
         ORDER BY CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END ASC, be.financial_book_id ASC`,
        [disposalId]
      );

      const glByBookEntryId = new Map<number, any[]>();
      if (entries.length > 0 && (await activeDb.tableExists('asset_disposal_gl_entries'))) {
        const glRows = await activeDb.queryAll<any>(
          `SELECT * FROM asset_disposal_gl_entries
           WHERE disposal_id = ?
           ORDER BY disposal_book_entry_id ASC, line_number ASC`,
          [disposalId]
        );
        for (const row of glRows) {
          const eid = Number(row.disposal_book_entry_id);
          const list = glByBookEntryId.get(eid) || [];
          list.push(row);
          glByBookEntryId.set(eid, list);
        }
      }

      const enrichedEntries = entries.map((e) => {
        const glLines = glByBookEntryId.get(Number(e.id)) || [];
        const totalDebit = roundToMinor(
          glLines.reduce((acc, l) => acc + (Number(l.debit_amount) || 0), 0)
        );
        const totalCredit = roundToMinor(
          glLines.reduce((acc, l) => acc + (Number(l.credit_amount) || 0), 0)
        );
        return {
          ...e,
          gl_entries: glLines,
          gl_summary: {
            line_count: glLines.length,
            total_debit: totalDebit,
            total_credit: totalCredit,
            is_balanced: glLines.length > 0 && totalDebit === totalCredit,
          },
        };
      });

      res.json({ disposal, entries: enrichedEntries });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch disposal book entries');
    }
  });

  // Export Disposals as Excel (.xlsx)
  app.get(['/api/disposals/export.xlsx', '/api/disposals/export'], async (req: Request, res: Response) => {
    try {
      const rows = await getDisposalsExportData(req);
      await sendExcelWorkbook(res, 'Asset_Disposals_Register.xlsx', 'Disposals', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export disposals');
    }
  });

  // Export Disposals as CSV
  app.get('/api/disposals/export.csv', async (req: Request, res: Response) => {
    try {
      const rows = await getDisposalsExportData(req);
      if (rows.length === 0) {
        return sendCsvFile(res, 'Asset_Disposals_Register.csv', 'Disposal Number,Date,Asset Number,Asset Tag,Asset Name,Category,Gross Book Value,Net Book Value,Status\n');
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, 'Asset_Disposals_Register.csv', csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export disposals CSV');
    }
  });

  // Record Asset Disposal
  app.post('/api/disposals', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'disposal.execute');

      return await withIdempotency(req, res, 'disposals:create', currentUser.id, async () => {
        const result = await executeAssetDisposal(currentUser, req.body);
        if ('error' in result) {
          return { status: result.status, body: { error: result.error } };
        }
        return { status: result.status, body: result.data };
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to process asset disposal');
    }
  });

  // Employee Allocated Assets & Handover Sheet
  app.get('/api/employees/:id/allocated-assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
      const empId = Number(req.params.id);
      const { as_of_date } = req.query;
      const asOf = typeof as_of_date === 'string' ? as_of_date : new Date().toISOString().split('T')[0];

      const employee = await activeDb.queryOne<any>(`
        SELECT e.*, c.name as company_name, c.code as company_code,
               d.name as department_name, s.name as site_name
        FROM employees e
        JOIN companies c ON c.id = e.company_id
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN sites s ON s.id = e.site_id
        WHERE e.id = ?
      `, [empId]);

      if (!employee) {
        return res.status(404).json({ error: 'Employee not found' });
      }
      assertTenantAccess(currentUser, employee.company_id, 'employee');

      const assets = await activeDb.queryAll<any>(`
        SELECT a.*,
               cat.name as category_name, cat.code as category_code,
               s.name as site_name, s.code as site_code,
               d.name as department_name,
               p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
               p.capitalization_date, p.in_service_date, p.capitalization_basis,
               p.depreciation_start_convention, p.depreciation_rounding,
               hc.effective_at as handover_date
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments d ON d.id = a.department_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        LEFT JOIN (
          SELECT asset_id, effective_at,
                 ROW_NUMBER() OVER (PARTITION BY asset_id ORDER BY id DESC) AS rn
          FROM asset_custody_events
          WHERE to_employee_id = ?
        ) hc ON hc.asset_id = a.id AND hc.rn = 1
        WHERE a.assigned_employee_id = ? AND a.status != 'DISPOSED'
        ORDER BY a.name ASC
      `, [empId, empId]);

      const nowMs = new Date().getTime();
      const valuationCtx = await loadValuationContextForAssetsAsync(assets.map((a) => Number(a.id)), activeDb);
      let totalOriginalCost = 0;
      let totalNetBookValue = 0;

      const enrichedAssets = assets.map((asset) => {
        const assetProfiles =
          valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
          (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
        const valuation = resolveAssetValuationAsOf(asset, asOf, {
          profiles: assetProfiles,
          disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
          adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
        });
        const effP = valuation.effectiveProfile;
        const hasProfile = Boolean(valuation.calculation);
        const nbv = hasProfile ? valuation.netBookValue : Number(asset.acquisition_cost) || 0;
        const accDep = hasProfile ? valuation.accumulatedDepreciation : 0;
        const costNum = Number(asset.acquisition_cost) || 0;

        totalOriginalCost += costNum;
        totalNetBookValue += nbv;

        let warrantyDaysRemaining = null;
        if (asset.warranty_end_date) {
          const endMs = new Date(asset.warranty_end_date).getTime();
          warrantyDaysRemaining = Math.ceil((endMs - nowMs) / (1000 * 60 * 60 * 24));
        }

        return {
          ...asset,
          ...(effP
            ? {
                book_method: effP.book_method ?? asset.book_method,
                book_wdv_rate: effP.book_wdv_rate !== undefined ? effP.book_wdv_rate : asset.book_wdv_rate,
                depreciable_cost: valuation.depreciableCost,
                residual_value: effP.residual_value !== undefined ? effP.residual_value : asset.residual_value,
                useful_life_months: effP.useful_life_months ?? asset.useful_life_months,
                capitalization_date: effP.capitalization_date ?? asset.capitalization_date,
                in_service_date: effP.in_service_date ?? asset.in_service_date,
                capitalization_basis: effP.capitalization_basis ?? asset.capitalization_basis,
              }
            : {}),
          netBookValue: nbv,
          accumulatedDepreciation: accDep,
          warrantyDaysRemaining,
        };
      });

      res.json({
        employee,
        assets: enrichedAssets,
        summary: {
          totalAssetsCount: enrichedAssets.length,
          totalOriginalCost: roundToMinor(totalOriginalCost),
          totalNetBookValue: roundToMinor(totalNetBookValue),
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch allocated assets');
    }
  });

  // Download Employee Clearance Sheet Excel (.xlsx)
  app.get(['/api/employees/:id/clearance-sheet/export.xlsx', '/api/employees/:id/clearance-sheet/export'], async (req: Request, res: Response) => {
    try {
      const { employee, asOf, domainFilter, assets, filenameBase } = await buildEmployeeClearanceExport(req);
      const rows = assets.map((a) => ({
        'Employee Code': employee.employee_number,
        'Employee Name': employee.display_name,
        'Department': employee.department_name || '',
        'Scope': domainFilter || 'ALL',
        'Valuation Date': asOf,
        'Asset Number': a.asset_number,
        'Asset Tag': a.asset_tag || '',
        'Asset Name': a.name,
        'Category': a.category_name,
        'Manufacturer': a.manufacturer || '',
        'Model': a.model || '',
        'Serial Number': a.serial_number || '',
        'Condition': a.condition_code,
        'Acquisition Cost': Number(a.acquisition_cost) || 0,
        'Net Book Value': a.net_book_value,
        'Currency': a.currency_code || 'INR',
        'Status': a.status,
        'Clearance Sign-Off': 'Pending Handover Inspection',
      }));

      await sendExcelWorkbook(res, `${filenameBase}.xlsx`, 'Clearance Sheet', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export clearance sheet');
    }
  });

  // Download Employee Clearance Sheet CSV
  app.get('/api/employees/:id/clearance-sheet/export.csv', async (req: Request, res: Response) => {
    try {
      const { employee, asOf, domainFilter, assets, filenameBase } = await buildEmployeeClearanceExport(req);

      let csv = `EMPLOYEE ASSET HANDOVER & CLEARANCE REGISTER\n`;
      csv += `Employee Code,${escapeCsv(employee.employee_number)}\n`;
      csv += `Employee Name,${escapeCsv(employee.display_name)}\n`;
      csv += `Company,${escapeCsv(employee.company_name)}\n`;
      csv += `Department,${escapeCsv(employee.department_name || '')}\n`;
      csv += `Facility / Site,${escapeCsv(employee.site_name || '')}\n`;
      csv += `Domain Scope,${escapeCsv(domainFilter || 'ALL (ITAM + EAM)')}\n`;
      csv += `Valuation Reference Date,${escapeCsv(asOf)}\n\n`;

      csv += `Asset Number,Asset Tag,Asset Name,Category,Manufacturer,Model,Serial Number,Condition,Acquisition Cost,Net Book Value,Currency,Status\n`;
      for (const a of assets) {
        csv += [
          escapeCsv(a.asset_number),
          escapeCsv(a.asset_tag),
          escapeCsv(a.name),
          escapeCsv(a.category_name),
          escapeCsv(a.manufacturer),
          escapeCsv(a.model),
          escapeCsv(a.serial_number),
          escapeCsv(a.condition_code),
          escapeCsv(a.acquisition_cost),
          escapeCsv(a.net_book_value),
          escapeCsv(a.currency_code || 'INR'),
          escapeCsv(a.status),
        ].join(',') + '\n';
      }

      csv += `\nVerification & Clearance Sign-Off\n`;
      csv += `Custodian Signature: __________________   Date: ____________\n`;
      csv += `IT Asset Lead Signature: ______________   Date: ____________\n`;
      csv += `HR Department Sign-Off: _______________   Date: ____________\n`;

      sendCsvFile(res, `${filenameBase}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export clearance CSV');
    }
  });

  // Movement: Relocate to new site / room (R-012)
  app.post('/api/assets/:id/movement', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'assets.transfer.create');

      const { to_site_id, to_location_text, reason, notes, effective_at } = req.body;

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

      if (to_site_id) {
        const targetSite = await activeDb.queryOne<{ company_id: number }>('SELECT company_id FROM sites WHERE id = ?', [Number(to_site_id)]);
        if (!targetSite || Number(targetSite.company_id) !== Number(asset.company_id)) {
          return res.status(403).json({ error: 'Destination site does not belong to asset company' });
        }
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute(`
          INSERT INTO asset_movement_history (
            company_id, asset_id, from_site_id, to_site_id, from_location_text, to_location_text,
            effective_at, reason, notes, performed_by_user_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          asset.company_id, assetId, asset.site_id, to_site_id, asset.current_location_text,
          to_location_text, effective_at || now.split('T')[0], reason || 'Site transfer', notes || null,
          currentUser.id, now,
        ]);

        await tx.execute(`
          UPDATE assets SET site_id = ?, current_location_text = ?, updated_at = ?, updated_by_user_id = ?
          WHERE id = ?
        `, [to_site_id, to_location_text, now, currentUser.id, assetId]);
      });

      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to relocate asset');
    }
  });
}
