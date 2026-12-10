import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { buildUpsertSql } from '../database/dialectSql.ts';
import { ITransactionContext } from '../database/types.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import {
  requireAuth,
} from '../middleware/authMiddleware.ts';
import {
  escapeCsv,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import QRCode from 'qrcode';
import { roundToMinor } from '../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../valuationService.ts';
import {
  assertPermissionInScope,
  hasPermissionInScope,
} from '../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';

class DisposalValidationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function registerDisposalBuybackRoutes(app: Express) {
  // ==========================================
  // 4. ASSET DISPOSALS & DECOMMISSIONING
  // ==========================================

  function canViewBuybackOverrideAudit(user?: AuthenticatedUser | null): boolean {
    return hasPermissionInScope(user, 'buyback.policies.manage', { allowSiteScopedWithinCompany: true }) ||
      hasPermissionInScope(user, 'audit.logs.read', { allowSiteScopedWithinCompany: true });
  }

  function serializeDisposalRecordForUser(row: any, allowOverrideAudit: boolean) {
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

  app.get('/api/disposals', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.assetId);
      const disposalDate =
        parseStrictYmd(req.query.disposal_date) || new Date().toISOString().split('T')[0];
      const proceedsNum = Math.max(0, Number(req.query.sale_proceeds || 0) || 0);
      const expensesNum = Math.max(0, Number(req.query.disposal_expenses || 0) || 0);

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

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
      const currentUser: AuthenticatedUser = (req as any).user;
      const disposalId = Number(req.params.id);
      const disposal = await activeDb.queryOne<any>('SELECT * FROM asset_disposals WHERE id = ?', [disposalId]);
      if (!disposal) {
        return res.status(404).json({ error: 'Disposal record not found' });
      }
      assertTenantAccess(currentUser, disposal.company_id, 'disposal');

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

  // Export Disposals Excel (.xlsx) & CSV
  async function getDisposalsExportData(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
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

  const VALID_DISPOSAL_TYPES = new Set(['SALE', 'SCRAP', 'WRITE_OFF', 'DONATION', 'LOST_THEFT', 'BUYBACK']);

  const BUYBACK_ELIGIBLE_CATEGORY_CODES = new Set([
    'LAPTOP',
    'LAPTOPS',
    'WORKSTATION',
    'WORKSTATIONS',
    'MONITOR',
    'MONITORS',
  ]);

  function isBuybackEligibleCategory(categoryCode?: string | null, categoryName?: string | null): boolean {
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

  function parseStrictYmd(value: unknown): string | null {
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

  function parseStrictNonNegativeAmount(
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

  async function executeAssetDisposal(currentUser: AuthenticatedUser, body: any) {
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
          assertTenantAccess(currentUser, asset.company_id, 'asset');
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

  // Record Asset Disposal
  app.post('/api/disposals', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'disposal.execute');

      const result = await executeAssetDisposal(currentUser, req.body);
      if ('error' in result) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(result.status).json(result.data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to process asset disposal');
    }
  });

  // Employee Allocated Assets & Handover Sheet
  app.get('/api/employees/:id/allocated-assets', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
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

  async function buildEmployeeClearanceExport(req: Request) {
    const activeDb = getActiveDb();
    const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'assets.transfer.create');

      const { to_site_id, to_location_text, reason, notes, effective_at } = req.body;

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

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

  // Maintenance & Service logging endpoint
  app.post('/api/assets/:id/maintenance', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const assetId = Number(req.params.id);
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'assets.maintenance.create');

      const { status, condition_code, service_notes, service_vendor, service_cost } = req.body;
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const now = new Date().toISOString();
      const newStatus = status || asset.status;
      const newCondition = condition_code || asset.condition_code;
      const updatedNotes = service_notes
        ? `${asset.notes ? asset.notes + '\n' : ''}[${now.split('T')[0]} Maintenance: ${service_vendor ? service_vendor + ' - ' : ''}${service_notes}${service_cost ? ' (Cost: ' + service_cost + ')' : ''}]`
        : asset.notes;

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(`
          UPDATE assets SET status = ?, condition_code = ?, notes = ?, updated_at = ?, updated_by_user_id = ?
          WHERE id = ?
        `, [newStatus, newCondition, updatedNotes, now, currentUser.id, assetId]);

        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET',
          targetId: assetId,
          eventType: 'MAINTENANCE_LOGGED',
          actorUserId: currentUser.id,
          occurredAt: now,
          reason: `Maintenance & Lifecycle action: Status changed to ${newStatus}, Condition: ${newCondition}. ${service_notes || ''}`,
        });
      });

      res.json({ success: true, status: newStatus, condition_code: newCondition });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to log maintenance');
    }
  });

  // QR Code Generator (FR-B-007)
  app.get('/api/assets/:id/qr', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT company_id, asset_number, name, serial_number FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const payload = JSON.stringify({
        system: 'InAsset',
        assetNumber: asset.asset_number,
        name: asset.name,
        serial: asset.serial_number,
      });

      const qrDataUrl = await QRCode.toDataURL(payload, {
        errorCorrectionLevel: 'H',
        margin: 2,
        width: 256,
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });

      res.json({
        assetNumber: asset.asset_number,
        qrDataUrl,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate QR code');
    }
  });

  // Printable Asset Card Data (FR-B-008)
  app.get('/api/assets/:id/card', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>(
        `SELECT a.*, c.name as company_name, c.code as company_code, c.logo_url as company_logo_url,
                cat.name as category_name, s.name as site_name, d.name as department_name,
                e.display_name as assigned_employee_name, e.employee_number,
                p.book_method, p.depreciable_cost, p.capitalization_date
         FROM assets a
         JOIN companies c ON c.id = a.company_id
         JOIN asset_categories cat ON cat.id = a.category_id
         JOIN sites s ON s.id = a.site_id
         LEFT JOIN departments d ON d.id = a.department_id
         LEFT JOIN employees e ON e.id = a.assigned_employee_id
         ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
         WHERE a.id = ?`,
        [assetId]
      );

      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const cardValuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
        companyId: Number(asset.company_id),
      });
      const cardProfiles = cardValuationCtx.profilesByAssetId.get(assetId) ?? [];
      if (cardProfiles.length > 0) {
        const cardValuation = resolveAssetValuationAsOf(asset, new Date().toISOString().split('T')[0], {
          profiles: cardProfiles,
          disposal: cardValuationCtx.disposalsByAssetId.get(assetId) ?? null,
          adjustments: cardValuationCtx.adjustmentsByAssetId.get(assetId) ?? [],
        });
        if (cardValuation.effectiveProfile) {
          asset.book_method = cardValuation.effectiveProfile.book_method ?? asset.book_method;
          asset.depreciable_cost = cardValuation.effectiveProfile.depreciable_cost ?? asset.depreciable_cost;
          asset.capitalization_date = cardValuation.effectiveProfile.capitalization_date ?? asset.capitalization_date;
        }
      }

      const qrDataUrl = await QRCode.toDataURL(asset.asset_number, { width: 180, margin: 1 });

      res.json({
        asset,
        qrDataUrl,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate asset card');
    }
  });


  // ==========================================
  // EMPLOYEE IT ASSET BUYBACK & CONFIGURABLE POLICY (LIFECYCLE + DISPOSAL)
  // ==========================================

  function normalizeYmd(dateInput?: string | null): string {
    if (!dateInput) return new Date().toISOString().split('T')[0];
    const m = String(dateInput).match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
    const parsed = new Date(dateInput);
    if (isNaN(parsed.getTime())) return new Date().toISOString().split('T')[0];
    return parsed.toISOString().split('T')[0];
  }

  function addExactMonthsToYmd(ymd: string, monthsToAdd: number): string {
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

  function addDaysYmd(ymd: string, deltaDays: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
    return dt.toISOString().split('T')[0];
  }

  async function resolveActiveBuybackPolicy(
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
  async function evaluateBuybackEligibility(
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

  // 1. List Eligible IT Assets & Policy Valuation
  app.get('/api/buyback/eligible-assets', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const { company_id, as_of_date } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      let asOfYmd = new Date().toISOString().split('T')[0];
      if (as_of_date !== undefined && String(as_of_date).trim() !== '') {
        const parsedAsOf = parseStrictYmd(String(as_of_date));
        if (!parsedAsOf) {
          return res.status(400).json({ error: 'Invalid as_of_date parameter; expected strict YYYY-MM-DD format' });
        }
        asOfYmd = parsedAsOf;
      }

      const defaultCompanyRow = scopedCompanyId === null
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        : undefined;
      const policyLookupCompanyId = scopedCompanyId ?? defaultCompanyRow?.id ?? 1;
      const activePolicy = await resolveActiveBuybackPolicy(policyLookupCompanyId, asOfYmd, activeDb);

      let assetSql = `
        SELECT a.id, a.company_id, a.name, a.asset_number, a.asset_tag, a.serial_number, a.manufacturer, a.model,
               a.acquisition_cost, a.acquisition_date, a.capitalization_type, a.currency_code, a.status, a.condition_code,
               a.buyback_override_eligible, a.assigned_employee_id, a.created_at,
               cat.code as category_code, cat.name as category_name, cat.eligible_for_buyback,
               s.name as site_name, d.name as department_name,
               e.display_name as assigned_employee_name, e.employee_number,
               p.capitalization_date, p.in_service_date, p.capitalization_basis, p.depreciable_cost, p.residual_value, p.useful_life_months, p.book_method, p.book_wdv_rate, p.depreciation_start_convention, p.depreciation_rounding
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments d ON d.id = a.department_id
        LEFT JOIN employees e ON e.id = a.assigned_employee_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE a.status != 'DISPOSED'
          AND COALESCE(a.asset_domain, 'ITAM') = 'ITAM'
      `;
      const assetParams: any[] = [];
      if (scopedCompanyId !== null) {
        assetSql += ' AND a.company_id = ?';
        assetParams.push(scopedCompanyId);
      }
      assetSql += ' ORDER BY a.asset_number ASC';

      const rawAssets = await activeDb.queryAll<any>(assetSql, assetParams);
      const categoryEligibleAssets = rawAssets.filter((asset) =>
        isBuybackEligibleCategory(asset.category_code, asset.category_name)
      );
      const valuationCtx = await loadValuationContextForAssetsAsync(categoryEligibleAssets.map((a) => Number(a.id)), activeDb);

      const policyCache = new Map<number, any>();
      if (scopedCompanyId !== null) {
        policyCache.set(scopedCompanyId, activePolicy);
      }

      const evaluated = [];
      for (const asset of categoryEligibleAssets) {
        const assetCompanyId = Number(asset.company_id || 1);
        let assetPolicy = policyCache.get(assetCompanyId);
        if (!assetPolicy) {
          assetPolicy = await resolveActiveBuybackPolicy(assetCompanyId, asOfYmd, activeDb);
          policyCache.set(assetCompanyId, assetPolicy);
        }
        const assetProfiles =
          valuationCtx.profilesByAssetId.get(Number(asset.id)) ??
          (asset.capitalization_date && asset.useful_life_months ? [asset] : []);
        const valuation = resolveAssetValuationAsOf(asset, asOfYmd, {
          profiles: assetProfiles,
          disposal: valuationCtx.disposalsByAssetId.get(Number(asset.id)) ?? null,
          adjustments: valuationCtx.adjustmentsByAssetId.get(Number(asset.id)) ?? [],
        });
        const effP = valuation.effectiveProfile;
        const effectiveAssetForBuyback = effP
          ? {
              ...asset,
              capitalization_date: effP.capitalization_date ?? asset.capitalization_date,
              in_service_date: effP.in_service_date ?? asset.in_service_date,
              capitalization_basis: effP.capitalization_basis ?? asset.capitalization_basis,
              depreciable_cost: effP.depreciable_cost ?? asset.depreciable_cost,
              book_method: effP.book_method ?? asset.book_method,
              useful_life_months: effP.useful_life_months ?? asset.useful_life_months,
            }
          : asset;
        const evalResult = await evaluateBuybackEligibility(effectiveAssetForBuyback, asOfYmd, assetPolicy, activeDb);
        evaluated.push({
          ...effectiveAssetForBuyback,
          accumulatedDepreciation: valuation.accumulatedDepreciation,
          netBookValue: valuation.netBookValue,
          buyback: evalResult,
        });
      }

      const eligibleNow = evaluated.filter((a) => a.buyback.isEligible);
      const tier5To6Count = eligibleNow.filter((a) => a.buyback.bracketCode === 'TIER_5_TO_6').length;
      const tierOver6Count = eligibleNow.filter((a) => a.buyback.bracketCode === 'TIER_OVER_6').length;
      const totalEstimatedValue = roundToMinor(eligibleNow.reduce((sum, a) => sum + (a.buyback.offerPrice || 0), 0));

      res.json({
        asOfDate: asOfYmd,
        policy: activePolicy,
        assets: evaluated,
        summary: {
          assessedCount: evaluated.length,
          eligibleCount: eligibleNow.length,
          ineligibleCount: evaluated.length - eligibleNow.length,
          tier5To6Count,
          tierOver6Count,
          totalEstimatedValue,
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch buyback eligible assets');
    }
  });

  // 1b. Evaluate Single Asset Against Active Buyback Policy
  app.get('/api/buyback/evaluate/:assetId', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.assetId);
      const { as_of_date } = req.query;
      let asOfYmd = new Date().toISOString().split('T')[0];
      if (as_of_date !== undefined && String(as_of_date).trim() !== '') {
        const parsedAsOf = parseStrictYmd(String(as_of_date));
        if (!parsedAsOf) {
          return res.status(400).json({ error: 'Invalid as_of_date parameter; expected strict YYYY-MM-DD format' });
        }
        asOfYmd = parsedAsOf;
      }

      const asset = await activeDb.queryOne<any>(`
        SELECT a.*, cat.code as category_code, cat.name as category_name, cat.eligible_for_buyback,
               p.capitalization_date, p.capitalization_basis, p.depreciable_cost
        FROM assets a
        JOIN asset_categories cat ON cat.id = a.category_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE a.id = ?
      `, [assetId]);

      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const evalValuationCtx = await loadValuationContextForAssetsAsync([assetId], activeDb, {
        companyId: Number(asset.company_id),
      });
      const assetProfiles = evalValuationCtx.profilesByAssetId.get(assetId) ?? [];
      let effectiveAssetForBuyback = asset;
      if (assetProfiles.length > 0) {
        const evalValuation = resolveAssetValuationAsOf(asset, asOfYmd, {
          profiles: assetProfiles,
          disposal: evalValuationCtx.disposalsByAssetId.get(assetId) ?? null,
          adjustments: evalValuationCtx.adjustmentsByAssetId.get(assetId) ?? [],
        });
        if (evalValuation.effectiveProfile) {
          effectiveAssetForBuyback = {
            ...asset,
            capitalization_date: evalValuation.effectiveProfile.capitalization_date ?? asset.capitalization_date,
            in_service_date: evalValuation.effectiveProfile.in_service_date ?? asset.in_service_date,
            capitalization_basis: evalValuation.effectiveProfile.capitalization_basis ?? asset.capitalization_basis,
            depreciable_cost: evalValuation.effectiveProfile.depreciable_cost ?? asset.depreciable_cost,
          };
        }
      }

      const policy = await resolveActiveBuybackPolicy(asset.company_id, asOfYmd, activeDb);
      const buyback = await evaluateBuybackEligibility(effectiveAssetForBuyback, asOfYmd, policy, activeDb);
      res.json({ asOfDate: asOfYmd, policy, buyback });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to evaluate buyback eligibility');
    }
  });

  // 2. Retire & Record Buyback Disposal (Disposal Method = BUYBACK)
  app.post('/api/buyback/retire', requireAuth, async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'buyback.execute');

      const {
        asset_id,
        disposal_date,
        sale_proceeds,
        buyer_or_vendor_name,
        invoice_reference,
        certificate_number,
        reason,
        notes,
        override_reason,
        price_override_reason,
      } = req.body || {};

      if (!asset_id) {
        return res.status(400).json({ error: 'asset_id is required' });
      }
      if (!disposal_date) {
        return res.status(400).json({ error: 'disposal_date is required in strict YYYY-MM-DD format' });
      }

      const targetDate = parseStrictYmd(disposal_date);
      if (!targetDate) {
        return res.status(400).json({ error: 'A valid disposal_date in strict YYYY-MM-DD format is required' });
      }

      const result = await executeAssetDisposal(currentUser, {
        asset_id,
        disposal_type: 'BUYBACK',
        disposal_date: targetDate,
        sale_proceeds,
        disposal_expenses: '0.00',
        buyer_or_vendor_name,
        invoice_reference,
        certificate_number,
        reason: reason && String(reason).trim() ? String(reason).trim() : undefined,
        notes: notes || 'Employee selection, HR/Finance approvals, and settlement completed outside InAsset.',
        override_reason,
        price_override_reason,
      });

      if ('error' in result) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.status(result.status).json(result.data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to process buyback retirement');
    }
  });

  // 3. Buyback History (Preserves Complete History of BUYBACK Disposals)
  app.get('/api/buyback/history', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const allowOverrideAudit = canViewBuybackOverrideAudit(currentUser);
      const { company_id } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);

      let historySql = `
        SELECT d.*,
               a.asset_number, a.asset_tag, a.name as asset_name,
               a.serial_number, a.manufacturer, a.model, a.acquisition_date,
               cat.name as category_name, cat.code as category_code,
               s.name as site_name,
               dep.name as department_name,
               c.name as company_name, c.code as company_code,
               u.display_name as recorded_by_name,
               bp.policy_name, bp.effective_from as policy_effective_from,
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
        LEFT JOIN departments dep ON dep.id = a.department_id
        JOIN users u ON u.id = d.recorded_by_user_id
        LEFT JOIN buyback_policies bp ON bp.id = d.buyback_policy_id
        LEFT JOIN audit_logs ov ON ov.id = (
          SELECT MAX(al.id) FROM audit_logs al
          WHERE al.target_type = 'ASSET_DISPOSAL'
            AND al.target_id = d.id
            AND al.event_type = 'BUYBACK_PRICE_OVERRIDDEN'
        )
        LEFT JOIN users ovu ON ovu.id = ov.actor_user_id
        WHERE d.disposal_type = 'BUYBACK'
          AND COALESCE(a.asset_domain, 'ITAM') = 'ITAM'
          AND COALESCE(d.status, 'RECORDED') NOT IN ('REVERSED', 'CANCELLED')
      `;
      const historyParams: any[] = [];
      if (scopedCompanyId !== null) {
        historySql += ' AND d.company_id = ?';
        historyParams.push(scopedCompanyId);
      }
      historySql += ' ORDER BY d.disposal_date DESC, d.id DESC';

      const rawRows = await activeDb.queryAll<any>(historySql, historyParams);
      const rows = rawRows.map((r) => serializeDisposalRecordForUser(r, allowOverrideAudit));

      const totalProceeds = roundToMinor(rows.reduce((sum, r) => sum + (Number(r.sale_proceeds) || 0), 0));
      const totalCapitalizedCost = roundToMinor(rows.reduce((sum, r) => sum + (Number(r.capitalized_cost_snapshot || r.gross_book_value) || 0), 0));
      const totalProfitLoss = roundToMinor(rows.reduce((sum, r) => sum + (Number(r.profit_loss_amount) || 0), 0));

      res.json({
        history: rows,
        summary: {
          count: rows.length,
          totalProceeds,
          totalCapitalizedCost,
          totalProfitLoss,
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch buyback history');
    }
  });

  // 4. Configurable Buyback Policy Settings & Audit History
  app.get('/api/buyback/policies', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const { company_id, as_of_date } = req.query;
      const scoped = resolveTenantCompanyId(currentUser, company_id, false);
      const defaultCompanyRow = scoped === null
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        : undefined;
      const targetCompany = scoped ?? defaultCompanyRow?.id ?? 1;

      const activePolicy = await resolveActiveBuybackPolicy(
        targetCompany,
        typeof as_of_date === 'string' ? as_of_date : undefined,
        activeDb
      );

      const policies = await activeDb.queryAll<any>(`
        SELECT p.*, u.display_name as created_by_name, u.role_code as created_by_role
        FROM buyback_policies p
        LEFT JOIN users u ON u.id = p.created_by_user_id
        WHERE p.company_id = ?
        ORDER BY p.effective_from DESC, p.id DESC
      `, [targetCompany]);

      const auditHistory = await activeDb.queryAll<any>(`
        SELECT l.*, u.display_name as actor_name, u.username as actor_username, u.role_code as actor_role
        FROM audit_logs l
        LEFT JOIN users u ON u.id = l.actor_user_id
        WHERE l.target_type = 'BUYBACK_POLICY' AND l.company_id = ?
        ORDER BY l.occurred_at DESC, l.id DESC
      `, [targetCompany]);

      res.json({
        activePolicy,
        policies,
        auditHistory,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch buyback policies');
    }
  });

  app.post('/api/buyback/policies', requireAuth, async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'buyback.policies.manage', {
        companyId: req.body?.company_id ? Number(req.body.company_id) : null,
        requiresCompanyWide: true,
      });

      const {
        company_id,
        policy_name,
        min_age_years = 5,
        mid_tier_max_years = 6,
        tier_5_to_6_pct,
        tier_over_6_pct,
        effective_from,
        change_reason,
      } = req.body;

      const scoped = resolveTenantCompanyId(currentUser, company_id, false);
      const defaultCompanyRow = scoped === null
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM companies WHERE is_active = 1 ORDER BY id ASC LIMIT 1')
        : undefined;
      const targetCompany = scoped ?? defaultCompanyRow?.id ?? 1;

      const minAge = Number(min_age_years);
      const midMax = Number(mid_tier_max_years);
      const rate5To6 = Number(tier_5_to_6_pct);
      const rateOver6 = Number(tier_over_6_pct);
      const effectiveYmd = normalizeYmd(effective_from);
      const reasonText = String(change_reason || '').trim();

      if (isNaN(minAge) || minAge < 0 || minAge > 50) {
        return res.status(400).json({ error: 'Minimum eligibility age must be between 0 and 50 years.' });
      }
      if (isNaN(midMax) || midMax < minAge || midMax > 50) {
        return res.status(400).json({ error: 'Mid-tier upper bound age must be greater than or equal to minimum age.' });
      }
      if (isNaN(rate5To6) || rate5To6 < 0 || rate5To6 > 100) {
        return res.status(400).json({ error: '5 to 6 years inclusive rate (%) must be between 0 and 100.' });
      }
      if (isNaN(rateOver6) || rateOver6 < 0 || rateOver6 > 100) {
        return res.status(400).json({ error: 'More than 6 years rate (%) must be between 0 and 100.' });
      }
      if (!effective_from || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveYmd)) {
        return res.status(400).json({ error: 'A valid effective_from date (YYYY-MM-DD) is required.' });
      }
      if (!reasonText) {
        return res.status(400).json({ error: 'A policy change justification / approval reference is required for audit compliance.' });
      }

      const now = new Date().toISOString();

      const createdPolicy = await activeDb.withTransaction(async (tx) => {
        const prevPolicy = await resolveActiveBuybackPolicy(targetCompany, effectiveYmd, tx);

        // Close or supersede existing active policies whose window overlaps effectiveYmd
        const priorPolicies = await tx.queryAll<any>(`
          SELECT * FROM buyback_policies
          WHERE company_id = ? AND is_active = 1
          ORDER BY effective_from DESC, id DESC
        `, [targetCompany]);

        const dayBefore = addDaysYmd(effectiveYmd, -1);
        for (const oldPol of priorPolicies) {
          if (oldPol.effective_from >= effectiveYmd) {
            await tx.execute('UPDATE buyback_policies SET is_active = 0 WHERE id = ?', [oldPol.id]);
          } else if (!oldPol.effective_to || oldPol.effective_to >= effectiveYmd) {
            await tx.execute('UPDATE buyback_policies SET effective_to = ? WHERE id = ?', [dayBefore, oldPol.id]);
          }
        }

        const resolvedName = String(policy_name || prevPolicy?.policy_name || 'Approved Employee IT Asset Buyback Policy').trim();
        const newPolicyId = await tx.executeInsert(`
          INSERT INTO buyback_policies (
            company_id, policy_name, min_age_years, mid_tier_max_years,
            tier_5_to_6_pct, tier_over_6_pct, effective_from, effective_to,
            is_active, change_reason, created_by_user_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)
        `, [
          targetCompany,
          resolvedName,
          minAge,
          midMax,
          rate5To6,
          rateOver6,
          effectiveYmd,
          reasonText,
          currentUser.id,
          now,
        ]);

        if (!newPolicyId) {
          throw new Error('Failed to create buyback policy');
        }

        const policyRow = await tx.queryOne<any>(`
          SELECT p.*, u.display_name as created_by_name, u.role_code as created_by_role
          FROM buyback_policies p
          LEFT JOIN users u ON u.id = p.created_by_user_id
          WHERE p.id = ?
        `, [newPolicyId]);

        await appendAuditLog(tx, {
          companyId: targetCompany,
          targetType: 'BUYBACK_POLICY',
          targetId: Number(newPolicyId),
          eventType: 'POLICY_UPDATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: prevPolicy
            ? {
                policy_id: prevPolicy.id,
                min_age_years: prevPolicy.min_age_years,
                mid_tier_max_years: prevPolicy.mid_tier_max_years,
                tier_5_to_6_pct: prevPolicy.tier_5_to_6_pct,
                tier_over_6_pct: prevPolicy.tier_over_6_pct,
                effective_from: prevPolicy.effective_from,
              }
            : null,
          after: {
            policy_id: newPolicyId,
            min_age_years: minAge,
            mid_tier_max_years: midMax,
            tier_5_to_6_pct: rate5To6,
            tier_over_6_pct: rateOver6,
            effective_from: effectiveYmd,
          },
          reason: reasonText,
        });

        return policyRow;
      });

      res.status(201).json({
        success: true,
        policy: createdPolicy,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update buyback policy');
    }
  });
}
