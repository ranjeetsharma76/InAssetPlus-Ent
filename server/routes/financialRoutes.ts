import { Express, Request, Response } from 'express';
import ExcelJS from 'exceljs';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../authHelpers.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import {
  escapeCsv,
  appendAutoSizedExcelSheet,
  sendExcelWorkbook,
  sendCsvFile,
} from '../utils/exportHelpers.ts';
import { runGoldenFixturesTest, roundToMinor } from '../depreciationEngine.ts';
import {
  PRIMARY_BOOK_PROFILE_JOIN_SQL,
  loadValuationContextForAssetsAsync,
  resolveAssetValuationAsOf,
} from '../valuationService.ts';
import { assertPermissionInScope } from '../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';

export function registerFinancialRoutes(app: Express) {
  // ==========================================
  // 4.0 FINANCIAL BOOKS MANAGEMENT (MULTI-BOOK)
  // ==========================================

  const VALID_BOOK_TYPES = new Set([
    'STATUTORY',
    'INCOME_TAX',
    'MANAGEMENT',
    'IFRS',
    'US_GAAP',
    'CUSTOM',
  ]);

  async function loadFinancialBookUsageCounts(activeDb: ReturnType<typeof getActiveDb>, bookId: number) {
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

  // List Financial Books (company-scoped)
  app.get('/api/financial-books', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);
      const includeInactive = String(req.query.include_inactive || '').toLowerCase() === 'true';

      let sql = `
        SELECT fb.*, c.name AS company_name, c.code AS company_code
        FROM financial_books fb
        JOIN companies c ON c.id = fb.company_id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND fb.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (!includeInactive) {
        sql += ' AND fb.is_active = 1';
      }
      sql += ' ORDER BY fb.company_id ASC, CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END ASC, fb.id ASC';

      const rows = await activeDb.queryAll<any>(sql, params);
      const enriched = await Promise.all(
        rows.map(async (b) => {
          const usage = await loadFinancialBookUsageCounts(activeDb, Number(b.id));
          return {
            ...b,
            is_primary: Number(b.is_primary) === 1 ? 1 : 0,
            is_active: Number(b.is_active) === 1 ? 1 : 0,
            ...usage,
          };
        })
      );
      res.json(enriched);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch financial books');
    }
  });

  // Create Financial Book (Finance / Administrator)
  app.post('/api/financial-books', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'financial.books.create', {
        companyId: req.body?.company_id ? Number(req.body.company_id) : null,
        requiresCompanyWide: true,
      });

      const {
        company_id,
        book_code,
        book_name,
        book_type = 'STATUTORY',
        currency_code = 'INR',
        financial_year_start_month = 4,
        is_primary = false,
        description = null,
      } = req.body || {};

      const targetCompanyId = resolveTenantCompanyId(currentUser, company_id, true)!;
      const cleanCode = String(book_code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
      const cleanName = String(book_name || '').trim();
      const cleanType = String(book_type || 'STATUTORY').trim().toUpperCase();
      const cleanCurrency = String(currency_code || 'INR').trim().toUpperCase();
      const fyMonth = Number(financial_year_start_month);

      if (!cleanCode || cleanCode.length < 2 || cleanCode.length > 32) {
        return res.status(400).json({ error: 'book_code must be 2–32 alphanumeric/underscore/dash characters.' });
      }
      if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({ error: 'book_name is required.' });
      }
      if (!VALID_BOOK_TYPES.has(cleanType)) {
        return res.status(400).json({ error: `Invalid book_type "${cleanType}".` });
      }
      if (!Number.isInteger(fyMonth) || fyMonth < 1 || fyMonth > 12) {
        return res.status(400).json({ error: 'financial_year_start_month must be an integer between 1 and 12.' });
      }

      const dup = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM financial_books WHERE company_id = ? AND UPPER(book_code) = UPPER(?)',
        [targetCompanyId, cleanCode]
      );
      if (dup) {
        return res.status(409).json({ error: `A financial book with code "${cleanCode}" already exists for this company.` });
      }

      const currencyRow = await activeDb.queryOne<{ code: string }>(
        'SELECT code FROM currency_codes WHERE code = ?',
        [cleanCurrency]
      );
      if (!currencyRow) {
        return res.status(400).json({ error: `Unsupported currency_code "${cleanCurrency}".` });
      }

      const now = new Date().toISOString();
      const existingPrimary = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM financial_books WHERE company_id = ? AND is_primary = 1 LIMIT 1',
        [targetCompanyId]
      );
      const shouldBePrimary = Boolean(is_primary) || !existingPrimary;

      const createdId = await activeDb.withTransaction(async (tx) => {
        if (shouldBePrimary) {
          await tx.execute(
            'UPDATE financial_books SET is_primary = 0, updated_at = ? WHERE company_id = ? AND is_primary = 1',
            [now, targetCompanyId]
          );
        }
        const insertedId = await tx.executeInsert(
          `INSERT INTO financial_books (
             company_id, book_code, book_name, book_type, currency_code,
             financial_year_start_month, is_active, is_primary, description, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [
            targetCompanyId,
            cleanCode,
            cleanName,
            cleanType,
            cleanCurrency,
            fyMonth,
            shouldBePrimary ? 1 : 0,
            description ? String(description).trim() : null,
            now,
            now,
          ]
        );
        await appendAuditLog(tx, {
          companyId: targetCompanyId,
          targetType: 'FINANCIAL_BOOK',
          targetId: Number(insertedId),
          eventType: 'FINANCIAL_BOOK_CREATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          after: { book_code: cleanCode, book_name: cleanName, book_type: cleanType, currency_code: cleanCurrency, financial_year_start_month: fyMonth, is_primary: shouldBePrimary },
          reason: `Created financial book ${cleanCode} (${cleanName})`,
        });
        return insertedId;
      });

      const created = await activeDb.queryOne<any>(
        `SELECT fb.*, c.name AS company_name, c.code AS company_code
         FROM financial_books fb JOIN companies c ON c.id = fb.company_id WHERE fb.id = ?`,
        [createdId]
      );
      res.status(201).json({ ...created, ...(await loadFinancialBookUsageCounts(activeDb, Number(createdId))) });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create financial book');
    }
  });

  // Update Financial Book (protects immutable accounting parameters once historical records exist)
  app.put('/api/financial-books/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const bookId = Number(req.params.id);
      const existing = await activeDb.queryOne<any>('SELECT * FROM financial_books WHERE id = ?', [bookId]);
      if (!existing) {
        return res.status(404).json({ error: 'Financial book not found.' });
      }
      assertTenantAccess(currentUser, existing.company_id, 'financial book');
      assertPermissionInScope(currentUser, 'financial.books.update', {
        companyId: Number(existing.company_id),
        requiresCompanyWide: true,
      });

      const usage = await loadFinancialBookUsageCounts(activeDb, bookId);
      const {
        book_code,
        book_name,
        book_type,
        currency_code,
        financial_year_start_month,
        is_active,
        is_primary,
        description,
      } = req.body || {};

      const nextCode = book_code !== undefined ? String(book_code).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_') : existing.book_code;
      const nextName = book_name !== undefined ? String(book_name).trim() : existing.book_name;
      const nextType = book_type !== undefined ? String(book_type).trim().toUpperCase() : existing.book_type;
      const nextCurrency = currency_code !== undefined ? String(currency_code).trim().toUpperCase() : existing.currency_code;
      const nextFyMonth = financial_year_start_month !== undefined ? Number(financial_year_start_month) : Number(existing.financial_year_start_month);
      const nextActive = is_active !== undefined ? (is_active ? 1 : 0) : Number(existing.is_active);
      const nextPrimary = is_primary !== undefined ? (is_primary ? 1 : 0) : Number(existing.is_primary);
      const nextDesc = description !== undefined ? (description ? String(description).trim() : null) : existing.description;

      if (!nextName || nextName.length < 2) {
        return res.status(400).json({ error: 'book_name is required.' });
      }
      if (!VALID_BOOK_TYPES.has(nextType)) {
        return res.status(400).json({ error: `Invalid book_type "${nextType}".` });
      }
      if (!Number.isInteger(nextFyMonth) || nextFyMonth < 1 || nextFyMonth > 12) {
        return res.status(400).json({ error: 'financial_year_start_month must be between 1 and 12.' });
      }

      if (usage.has_historical_records) {
        if (
          nextCode !== existing.book_code ||
          nextType !== existing.book_type ||
          nextCurrency !== existing.currency_code ||
          nextFyMonth !== Number(existing.financial_year_start_month)
        ) {
          return res.status(409).json({
            error:
              'Historical Record Protection: book_code, book_type, currency_code, and financial_year_start_month cannot be altered after profiles, closes, postings, or disposal entries exist for this book.',
            code: 'BOOK_IMMUTABLE_WITH_HISTORY',
          });
        }
      }

      if (Number(existing.is_primary) === 1 && nextActive === 0) {
        return res.status(400).json({
          error: 'Cannot deactivate the primary financial book. Assign another active book as primary first.',
        });
      }
      if (nextPrimary === 1 && nextActive === 0) {
        return res.status(400).json({ error: 'An inactive financial book cannot be designated as primary.' });
      }
      if (Number(existing.is_primary) === 1 && nextPrimary === 0) {
        return res.status(400).json({
          error: 'Use Set Primary on another active book to transfer primary status (every company requires one primary book).',
        });
      }

      if (nextCode !== existing.book_code) {
        const dup = await activeDb.queryOne<{ id: number }>(
          'SELECT id FROM financial_books WHERE company_id = ? AND UPPER(book_code) = UPPER(?) AND id != ?',
          [existing.company_id, nextCode, bookId]
        );
        if (dup) {
          return res.status(409).json({ error: `Book code "${nextCode}" already exists for this company.` });
        }
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        if (nextPrimary === 1 && Number(existing.is_primary) !== 1) {
          await tx.execute(
            'UPDATE financial_books SET is_primary = 0, updated_at = ? WHERE company_id = ? AND id != ?',
            [now, existing.company_id, bookId]
          );
        }
        await tx.execute(
          `UPDATE financial_books
           SET book_code = ?, book_name = ?, book_type = ?, currency_code = ?,
               financial_year_start_month = ?, is_active = ?, is_primary = ?, description = ?, updated_at = ?
           WHERE id = ?`,
          [nextCode, nextName, nextType, nextCurrency, nextFyMonth, nextActive, nextPrimary, nextDesc, now, bookId]
        );
        await appendAuditLog(tx, {
          companyId: Number(existing.company_id),
          targetType: 'FINANCIAL_BOOK',
          targetId: bookId,
          eventType: 'FINANCIAL_BOOK_UPDATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: { book_name: existing.book_name, is_active: existing.is_active, is_primary: existing.is_primary, description: existing.description },
          after: { book_name: nextName, is_active: nextActive, is_primary: nextPrimary, description: nextDesc },
          reason: `Updated financial book ${nextCode}`,
        });
      });

      const updated = await activeDb.queryOne<any>(
        `SELECT fb.*, c.name AS company_name, c.code AS company_code
         FROM financial_books fb JOIN companies c ON c.id = fb.company_id WHERE fb.id = ?`,
        [bookId]
      );
      res.json({ ...updated, ...usage });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update financial book');
    }
  });

  // Set Primary Financial Book for a Company
  app.post('/api/financial-books/:id/set-primary', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const bookId = Number(req.params.id);
      const book = await activeDb.queryOne<any>('SELECT * FROM financial_books WHERE id = ?', [bookId]);
      if (!book) {
        return res.status(404).json({ error: 'Financial book not found.' });
      }
      assertTenantAccess(currentUser, book.company_id, 'financial book');
      assertPermissionInScope(currentUser, 'financial.books.set_primary', {
        companyId: Number(book.company_id),
        requiresCompanyWide: true,
      });
      if (Number(book.is_active) !== 1) {
        return res.status(400).json({ error: 'Cannot set an inactive financial book as primary.' });
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          'UPDATE financial_books SET is_primary = 0, updated_at = ? WHERE company_id = ? AND id != ?',
          [now, book.company_id, bookId]
        );
        await tx.execute(
          'UPDATE financial_books SET is_primary = 1, updated_at = ? WHERE id = ?',
          [now, bookId]
        );
        await appendAuditLog(tx, {
          companyId: Number(book.company_id),
          targetType: 'FINANCIAL_BOOK',
          targetId: bookId,
          eventType: 'FINANCIAL_BOOK_PRIMARY_CHANGED',
          actorUserId: currentUser.id,
          occurredAt: now,
          after: { book_id: bookId, book_code: book.book_code, book_name: book.book_name },
          reason: `Designated financial book ${book.book_code} (${book.book_name}) as primary book`,
        });
      });

      const updated = await activeDb.queryOne<any>(
        `SELECT fb.*, c.name AS company_name, c.code AS company_code
         FROM financial_books fb JOIN companies c ON c.id = fb.company_id WHERE fb.id = ?`,
        [bookId]
      );
      res.json({ success: true, book: { ...updated, ...(await loadFinancialBookUsageCounts(activeDb, bookId)) } });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to set primary financial book');
    }
  });

  // Delete Unused Financial Book (strictly blocks primary books or any book with historical records)
  app.delete('/api/financial-books/:id', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const bookId = Number(req.params.id);
      const book = await activeDb.queryOne<any>('SELECT * FROM financial_books WHERE id = ?', [bookId]);
      if (!book) {
        return res.status(404).json({ error: 'Financial book not found.' });
      }
      assertTenantAccess(currentUser, book.company_id, 'financial book');
      assertPermissionInScope(currentUser, 'financial.books.delete', {
        companyId: Number(book.company_id),
        requiresCompanyWide: true,
      });
      if (Number(book.is_primary) === 1) {
        return res.status(409).json({
          error: 'Cannot delete the primary financial book of a legal entity.',
          code: 'PRIMARY_BOOK_DELETE_FORBIDDEN',
        });
      }
      const usage = await loadFinancialBookUsageCounts(activeDb, bookId);
      if (usage.has_historical_records) {
        return res.status(409).json({
          error:
            'Historical Record Protection: cannot delete a financial book that has associated asset profiles, closes, snapshots, adjustments, posting batches, or disposal entries. Deactivate it instead.',
          code: 'BOOK_HAS_HISTORICAL_RECORDS',
          usage,
        });
      }

      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute('DELETE FROM financial_books WHERE id = ?', [bookId]);
        await appendAuditLog(tx, {
          companyId: Number(book.company_id),
          targetType: 'FINANCIAL_BOOK',
          targetId: bookId,
          eventType: 'FINANCIAL_BOOK_DELETED',
          actorUserId: currentUser.id,
          occurredAt: now,
          before: { book_code: book.book_code, book_name: book.book_name, book_type: book.book_type },
          reason: `Deleted unused financial book ${book.book_code}`,
        });
      });
      res.json({ success: true, deletedId: bookId });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete financial book');
    }
  });

  // List all financial profiles (across all books) for an asset
  app.get('/api/financials/asset/:id/profiles', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT id, company_id, asset_number, name FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const books = await activeDb.queryAll<any>(
        `SELECT * FROM financial_books
         WHERE company_id = ?
         ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END ASC, id ASC`,
        [asset.company_id]
      );
      const profiles = await activeDb.queryAll<any>(
        `SELECT afp.*, fb.book_code, fb.book_name, fb.book_type, fb.is_primary AS book_is_primary,
                u.display_name AS created_by_name
         FROM asset_financial_profiles afp
         JOIN financial_books fb ON fb.id = afp.financial_book_id
         LEFT JOIN users u ON u.id = afp.created_by_user_id
         WHERE afp.asset_id = ?
         ORDER BY CASE WHEN fb.is_primary = 1 THEN 0 ELSE 1 END ASC, afp.financial_book_id ASC, afp.profile_revision DESC`,
        [assetId]
      );

      res.json({ asset, books, profiles });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset financial profiles');
    }
  });

  // Create initial Revision 1 financial profile for an asset in a specific financial book
  app.post('/api/financials/asset/:id/profile', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
      assertPermissionInScope(currentUser, 'financial.profiles.create', {
        requiresCompanyWide: true,
      });
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

      const {
        financial_book_id,
        book_method = 'SLM',
        book_wdv_rate = '0.40',
        depreciable_cost = asset.acquisition_cost,
        residual_value = '0.00',
        useful_life_months = 36,
        capitalization_date = asset.acquisition_date || new Date().toISOString().slice(0, 10),
        in_service_date = asset.acquisition_date || new Date().toISOString().slice(0, 10),
        capitalization_basis = 'CAPITALIZED',
        depreciation_start_convention = 'NEXT_MONTH',
        depreciation_rounding = 'PER_PERIOD',
        effective_from,
        change_reason = 'Initial financial book profile setup',
      } = req.body || {};

      const bookIdNum = Number(financial_book_id);
      if (!Number.isInteger(bookIdNum) || bookIdNum <= 0) {
        return res.status(400).json({ error: 'A valid financial_book_id is required.' });
      }
      const bookRow = await activeDb.queryOne<any>('SELECT * FROM financial_books WHERE id = ?', [bookIdNum]);
      if (!bookRow) {
        return res.status(404).json({ error: 'Financial book not found.' });
      }
      assertTenantAccess(currentUser, bookRow.company_id, 'financial book');
      if (Number(bookRow.company_id) !== Number(asset.company_id)) {
        return res.status(403).json({ error: 'Financial book does not belong to the asset legal entity.' });
      }
      if (Number(bookRow.is_active) !== 1) {
        return res.status(400).json({ error: 'Cannot create a financial profile in an inactive financial book.' });
      }

      const existingInBook = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM asset_financial_profiles WHERE asset_id = ? AND financial_book_id = ? LIMIT 1',
        [assetId, bookIdNum]
      );
      if (existingInBook) {
        return res.status(409).json({
          error: `Asset already has a financial profile in book "${bookRow.book_code}". Use PUT /api/financials/asset/${assetId}/profile to create a new revision.`,
        });
      }

      const depCostNum = Number(depreciable_cost);
      const residualNum = Number(residual_value);
      const lifeMonthsNum = Number(useful_life_months);
      if (!Number.isFinite(depCostNum) || depCostNum < 0) {
        return res.status(400).json({ error: 'Depreciable cost must be a valid non-negative number.' });
      }
      if (!Number.isFinite(residualNum) || residualNum < 0 || residualNum > depCostNum) {
        return res.status(400).json({ error: 'Residual value must be between 0 and depreciable cost.' });
      }
      if (!Number.isFinite(lifeMonthsNum) || lifeMonthsNum < 1) {
        return res.status(400).json({ error: 'Useful life (months) must be at least 1.' });
      }
      if (book_method !== 'SLM' && book_method !== 'WDV') {
        return res.status(400).json({ error: 'Book method must be SLM or WDV.' });
      }
      const resolvedWdvRate = book_method === 'WDV' ? Number(book_wdv_rate ?? 0.4) : null;
      if (book_method === 'WDV' && (!Number.isFinite(resolvedWdvRate!) || resolvedWdvRate! <= 0 || resolvedWdvRate! >= 1)) {
        return res.status(400).json({ error: 'WDV rate must be between 0.01 and 0.99.' });
      }

      const capDateStr = String(capitalization_date || '').trim().slice(0, 10);
      const resolvedEffFrom =
        typeof effective_from === 'string' && /^\d{4}-\d{2}-01$/.test(effective_from.trim())
          ? effective_from.trim()
          : `${capDateStr.slice(0, 7)}-01`;

      const lockedClose = await activeDb.queryOne<{ fiscal_year: string; period_end: string }>(
        `SELECT fiscal_year, period_end FROM financial_year_closes
         WHERE company_id = ? AND financial_book_id = ? AND status = 'APPROVED'
           AND (? <= period_end OR (? >= period_start AND ? <= period_end))
         ORDER BY period_end DESC LIMIT 1`,
        [asset.company_id, bookIdNum, resolvedEffFrom, capDateStr, capDateStr]
      );
      if (lockedClose) {
        return res.status(400).json({
          error: `Period Lock Violation: Fiscal Year ${lockedClose.fiscal_year} is APPROVED and locked for book ${bookRow.book_code} through ${lockedClose.period_end}.`,
        });
      }

      const now = new Date().toISOString();
      const insertedId = await activeDb.withTransaction(async (tx) => {
        const newId = await tx.executeInsert(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
             effective_from, change_reason, created_by_user_id, created_at
           ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            asset.company_id,
            assetId,
            bookIdNum,
            capDateStr,
            String(in_service_date || capDateStr).trim().slice(0, 10),
            capitalization_basis,
            depCostNum.toFixed(2),
            bookRow.currency_code || asset.currency_code || 'INR',
            residualNum.toFixed(2),
            Math.round(lifeMonthsNum),
            book_method,
            resolvedWdvRate !== null ? String(resolvedWdvRate) : null,
            book_method === 'WDV' ? 'ANNUAL_EFFECTIVE' : null,
            depreciation_start_convention,
            depreciation_rounding,
            resolvedEffFrom,
            String(change_reason || 'Initial financial book profile setup').trim(),
            currentUser.id,
            now,
          ]
        );
        await appendAuditLog(tx, {
          companyId: Number(asset.company_id),
          siteId: asset.site_id ? Number(asset.site_id) : null,
          targetType: 'ASSET_FINANCIAL_PROFILE',
          targetId: assetId,
          eventType: 'FINANCIAL_PROFILE_CREATED',
          actorUserId: currentUser.id,
          occurredAt: now,
          after: {
            profile_id: newId,
            financial_book_id: bookIdNum,
            book_code: bookRow.book_code,
            profile_revision: 1,
            book_method,
            depreciable_cost: depCostNum.toFixed(2),
            useful_life_months: Math.round(lifeMonthsNum),
            effective_from: resolvedEffFrom,
          },
          reason: `Created Revision 1 profile in financial book ${bookRow.book_code}`,
        });
        return newId;
      });

      const createdProfile = await activeDb.queryOne<any>('SELECT * FROM asset_financial_profiles WHERE id = ?', [insertedId]);
      res.status(201).json({ success: true, profile: createdProfile, book: bookRow });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create asset financial profile');
    }
  });

  // Book-Scoped GL Posting Batches & Reconciliation Feed
  app.get('/api/financials/posting-batches', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = (req as any).user;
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
      const currentUser: AuthenticatedUser = (req as any).user;
      const assetId = Number(req.params.id);
      const { as_of_date, method, financial_book_id } = req.query;
      const activeDb = getActiveDb();

      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset');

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
      const currentUser: AuthenticatedUser = (req as any).user;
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

  // Enterprise Finance Dashboard Summary (FR-H-001 - FR-H-005)
  app.get('/api/financials/depreciation-summary', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const { company_id, as_of_date, financial_book_id } = req.query;
      const scopedCompanyId = resolveTenantCompanyId(currentUser, company_id, false);
      const activeDb = getActiveDb();

      let requestedBookId: number | null = null;
      let selectedBook: any = null;
      if (financial_book_id !== undefined && String(financial_book_id).trim() !== '') {
        const parsedBook = Number(financial_book_id);
        if (!Number.isInteger(parsedBook) || parsedBook <= 0) {
          return res.status(400).json({ error: 'Invalid financial_book_id parameter.' });
        }
        const bookRow = await activeDb.queryOne<any>(
          'SELECT id, company_id, book_code, book_name, book_type, currency_code, is_primary FROM financial_books WHERE id = ?',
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
        selectedBook = bookRow;
      } else if (scopedCompanyId !== null) {
        selectedBook = await activeDb.queryOne<any>(
          `SELECT id, company_id, book_code, book_name, book_type, currency_code, is_primary
           FROM financial_books
           WHERE company_id = ? AND is_active = 1
           ORDER BY CASE WHEN is_primary = 1 THEN 0 ELSE 1 END ASC, id ASC
           LIMIT 1`,
          [scopedCompanyId]
        );
      }

      const asOf =
        typeof as_of_date === 'string' && as_of_date.trim()
          ? as_of_date.trim().slice(0, 10)
          : new Date().toISOString().split('T')[0];

      let query = `
        SELECT a.id, a.company_id, a.name, a.asset_number, a.category_id, a.site_id, a.department_id,
               a.status, a.acquisition_cost, a.capitalization_type, a.currency_code,
               c.name as company_name, cat.name as category_name, s.name as site_name, d.name as department_name,
               p.book_method, p.book_wdv_rate, p.depreciable_cost, p.residual_value, p.useful_life_months,
               p.capitalization_date, p.in_service_date, p.capitalization_basis,
               p.depreciation_start_convention, p.depreciation_rounding
        FROM assets a
        JOIN companies c ON c.id = a.company_id
        JOIN asset_categories cat ON cat.id = a.category_id
        JOIN sites s ON s.id = a.site_id
        LEFT JOIN departments d ON d.id = a.department_id
        ${PRIMARY_BOOK_PROFILE_JOIN_SQL}
        WHERE 1=1
      `;

      const params: any[] = [];
      if (scopedCompanyId !== null) {
        query += ' AND a.company_id = ?';
        params.push(scopedCompanyId);
      }

      const rows = await activeDb.queryAll<any>(query, params);
      const valuationCtx = await loadValuationContextForAssetsAsync(
        rows.map((r) => Number(r.id)),
        activeDb,
        { companyId: scopedCompanyId, financialBookId: requestedBookId }
      );

      let activeCount = 0;
      let totalGrossAcquisition = 0;
      let totalDepreciableBasis = 0;
      let totalBookDepreciation = 0;
      let totalBookNbv = 0;
      let totalSlmDepreciation = 0;
      let totalSlmNbv = 0;
      let totalWdvDepreciation = 0;
      let totalWdvNbv = 0;

      let disposedCount = 0;
      let disposedGrossAcquisition = 0;
      let disposedDepreciableBasis = 0;
      let disposedAccDep = 0;
      let disposedNbvAtDisposal = 0;

      const categoryTotals = new Map<
        string,
        { grossAcquisition: number; acquisition: number; depreciation: number; nbv: number }
      >();
      const siteTotals = new Map<
        string,
        { grossAcquisition: number; acquisition: number; depreciation: number; nbv: number }
      >();

      for (const row of rows) {
        const assetProfiles = requestedBookId
          ? valuationCtx.profilesByAssetId.get(Number(row.id)) ?? []
          : valuationCtx.profilesByAssetId.get(Number(row.id)) ??
            (row.capitalization_date && row.useful_life_months ? [row] : []);
        if (requestedBookId && assetProfiles.length === 0) {
          continue;
        }
        const valuation = resolveAssetValuationAsOf(row, asOf, {
          profiles: assetProfiles,
          disposal: valuationCtx.disposalsByAssetId.get(Number(row.id)) ?? null,
          adjustments: valuationCtx.adjustmentsByAssetId.get(Number(row.id)) ?? [],
          financialBookId: requestedBookId,
          includeComparisons: true,
        });

        if (valuation.isDisposedAsOf) {
          disposedCount += 1;
          disposedGrossAcquisition += valuation.acquisitionCost;
          disposedDepreciableBasis += valuation.depreciableCost;
          disposedAccDep += valuation.accumulatedDepreciation;
          disposedNbvAtDisposal += valuation.netBookValueAtDisposal ?? 0;
          continue;
        }

        activeCount += 1;
        totalGrossAcquisition += valuation.acquisitionCost;
        totalDepreciableBasis += valuation.depreciableCost;
        totalBookDepreciation += valuation.accumulatedDepreciation;
        totalBookNbv += valuation.netBookValue;

        const slmCalc = valuation.slmResult;
        const wdvCalc = valuation.wdvResult;
        totalSlmDepreciation += slmCalc ? slmCalc.accumulatedDepreciation : 0;
        totalSlmNbv += slmCalc ? slmCalc.netBookValue : valuation.netBookValue;

        totalWdvDepreciation += wdvCalc ? wdvCalc.accumulatedDepreciation : 0;
        totalWdvNbv += wdvCalc ? wdvCalc.netBookValue : valuation.netBookValue;

        // Category breakdown
        const catName = row.category_name;
        const catEntry = categoryTotals.get(catName) || {
          grossAcquisition: 0,
          acquisition: 0,
          depreciation: 0,
          nbv: 0,
        };
        catEntry.grossAcquisition += valuation.acquisitionCost;
        catEntry.acquisition += valuation.depreciableCost;
        catEntry.depreciation += valuation.accumulatedDepreciation;
        catEntry.nbv += valuation.netBookValue;
        categoryTotals.set(catName, catEntry);

        // Site breakdown
        const siteName = row.site_name;
        const siteEntry = siteTotals.get(siteName) || {
          grossAcquisition: 0,
          acquisition: 0,
          depreciation: 0,
          nbv: 0,
        };
        siteEntry.grossAcquisition += valuation.acquisitionCost;
        siteEntry.acquisition += valuation.depreciableCost;
        siteEntry.depreciation += valuation.accumulatedDepreciation;
        siteEntry.nbv += valuation.netBookValue;
        siteTotals.set(siteName, siteEntry);
      }

      res.json({
        asOfDate: asOf,
        selectedBook: selectedBook
          ? {
              id: Number(selectedBook.id),
              book_code: selectedBook.book_code,
              book_name: selectedBook.book_name,
              book_type: selectedBook.book_type,
              currency_code: selectedBook.currency_code,
              is_primary: Number(selectedBook.is_primary) === 1,
            }
          : null,
        totalAssets: activeCount,
        totals: {
          grossAcquisitionCost: roundToMinor(totalGrossAcquisition),
          depreciableCostBasis: roundToMinor(totalDepreciableBasis),
          acquisitionValue: roundToMinor(totalDepreciableBasis),
          accumulatedDepreciation: roundToMinor(totalBookDepreciation),
          netBookValue: roundToMinor(totalBookNbv),
          slm: {
            accumulatedDepreciation: roundToMinor(totalSlmDepreciation),
            netBookValue: roundToMinor(totalSlmNbv),
          },
          wdv: {
            accumulatedDepreciation: roundToMinor(totalWdvDepreciation),
            netBookValue: roundToMinor(totalWdvNbv),
          },
        },
        disposedSummary: {
          count: disposedCount,
          grossAcquisitionCost: roundToMinor(disposedGrossAcquisition),
          depreciableCostBasis: roundToMinor(disposedDepreciableBasis),
          accumulatedDepreciation: roundToMinor(disposedAccDep),
          netBookValueAtDisposal: roundToMinor(disposedNbvAtDisposal),
        },
        categoryBreakdown: Array.from(categoryTotals.entries()).map(([category, val]) => ({
          category,
          grossAcquisition: roundToMinor(val.grossAcquisition),
          acquisition: roundToMinor(val.acquisition),
          depreciation: roundToMinor(val.depreciation),
          nbv: roundToMinor(val.nbv),
        })),
        siteBreakdown: Array.from(siteTotals.entries()).map(([site, val]) => ({
          site,
          grossAcquisition: roundToMinor(val.grossAcquisition),
          acquisition: roundToMinor(val.acquisition),
          depreciation: roundToMinor(val.depreciation),
          nbv: roundToMinor(val.nbv),
        })),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate depreciation summary');
    }
  });

  // Income Tax Act Depreciation Reference Blocks (Section 32)
  app.get('/api/financials/tax-blocks', requireAuth, async (_req: Request, res: Response) => {
    try {
      const blocks = await getActiveDb().queryAll<any>(
        'SELECT * FROM income_tax_blocks WHERE is_active = 1 ORDER BY statutory_rate DESC, block_name ASC'
      );
      res.json(blocks);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch income tax blocks');
    }
  });

  async function computeIncomeTaxDepreciationReport(req: Request) {
    const currentUser: AuthenticatedUser = (req as any).user;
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

  // Income Tax Act Block-Wise Depreciation & Book vs. Tax Reconciliation Engine (Section 32 & Section 43(6)(c) — DEF-16 remediated)
  app.get('/api/financials/tax-depreciation', requireAuth, async (req: Request, res: Response) => {
    try {
      const payload = await computeIncomeTaxDepreciationReport(req);
      res.json(payload);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to compute tax depreciation');
    }
  });

  // Run Four-Way Reconciliation Gate Test across Golden Fixtures TV-1 to TV-6 (FR-F-015)
  app.get('/api/financials/reconciliation-test', (req: Request, res: Response) => {
    const result = runGoldenFixturesTest();
    res.json(result);
  });

  async function getFinancialRegisterExportData(req: Request) {
    const currentUser: AuthenticatedUser = (req as any).user;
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

  // Export Depreciation Register as Real .XLSX Excel Workbook (FR-H-006)
  app.get(['/api/financials/export-register.xlsx', '/api/financials/export-register'], async (req: Request, res: Response) => {
    try {
      const { asOf, rows } = await getFinancialRegisterExportData(req);
      await sendExcelWorkbook(res, `InAsset_Register_${asOf}.xlsx`, 'Depreciation Register', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export depreciation register');
    }
  });

  app.get(['/api/financials/export-register.csv'], async (req: Request, res: Response) => {
    try {
      const { asOf, rows } = await getFinancialRegisterExportData(req);
      const headers = [
        'Asset Number',
        'Asset Name',
        'Category',
        'Location / Site',
        'Custodian',
        'Acquisition Date',
        'Capitalization Date',
        'Date Put To Use',
        'Book Method',
        'Acquisition Cost',
        'Depreciable Cost',
        'Residual Value',
        'Useful Life (Months)',
        'Approved Adjustments',
        'Accumulated Depreciation',
        'Net Book Value',
        'Valuation Date',
      ];
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += [
          escapeCsv(r['Asset Number']),
          escapeCsv(r['Asset Name']),
          escapeCsv(r['Category']),
          escapeCsv(r['Location / Site']),
          escapeCsv(r['Custodian']),
          escapeCsv(r['Acquisition Date']),
          escapeCsv(r['Capitalization Date']),
          escapeCsv(r['Date Put To Use']),
          escapeCsv(r['Book Method']),
          escapeCsv(Number(r['Acquisition Cost']).toFixed(2)),
          escapeCsv(Number(r['Depreciable Cost']).toFixed(2)),
          escapeCsv(Number(r['Residual Value']).toFixed(2)),
          escapeCsv(r['Useful Life (Months)']),
          escapeCsv(Number(r['Approved Adjustments']).toFixed(2)),
          escapeCsv(Number(r['Accumulated Depreciation']).toFixed(2)),
          escapeCsv(Number(r['Net Book Value']).toFixed(2)),
          escapeCsv(r['Valuation Date']),
        ].join(',') + '\n';
      }

      sendCsvFile(res, `InAsset_Register_${asOf}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export depreciation register CSV');
    }
  });

  // Helper for single asset schedule export
  async function getScheduleExportData(req: Request) {
    const currentUser: AuthenticatedUser = (req as any).user;
    const { asset_id, as_of_date, method, financial_book_id } = req.query;
    const assetId = Number(asset_id);
    const activeDb = getActiveDb();

    const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
    if (!asset) {
      throw new HttpError(404, 'Asset not found');
    }
    assertTenantAccess(currentUser, asset.company_id, 'asset');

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

  // Export single asset schedule as Excel (.xlsx)
  app.get(['/api/financials/export-schedule.xlsx', '/api/financials/export-schedule'], async (req: Request, res: Response) => {
    try {
      const { filenameBase, rows } = await getScheduleExportData(req);
      await sendExcelWorkbook(res, `${filenameBase}.xlsx`, 'Schedule', rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export schedule');
    }
  });

  // Export CSV for single asset schedule (FR-F-013)
  app.get('/api/financials/export-schedule.csv', async (req: Request, res: Response) => {
    try {
      const { filenameBase, rows } = await getScheduleExportData(req);
      if (rows.length === 0) {
        return sendCsvFile(res, `${filenameBase}.csv`, 'Period Index,Period Label,Period Start,Period End,Opening NBV,Depreciation Charge,Accumulated Depreciation,Closing NBV\n');
      }
      const headers = Object.keys(rows[0]);
      let csv = headers.join(',') + '\n';
      for (const r of rows) {
        csv += headers.map((h) => escapeCsv((r as any)[h])).join(',') + '\n';
      }
      sendCsvFile(res, `${filenameBase}.csv`, csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export schedule CSV');
    }
  });

  // One-Click Consolidated Statutory Audit & Compliance Pack (.xlsx)
  app.get('/api/financials/export-statutory-pack.xlsx', requireAuth, async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = (req as any).user;
      const activeDb = getActiveDb();
      const scopedCompanyId = resolveTenantCompanyId(currentUser, req.query.company_id, false);

      const [registerData, taxReport] = await Promise.all([
        getFinancialRegisterExportData(req),
        computeIncomeTaxDepreciationReport(req),
      ]);

      const asOf = registerData.asOf;
      const asOfMs = Date.parse(`${asOf}T00:00:00Z`) || Date.now();
      const compSql = scopedCompanyId !== null ? ' WHERE company_id = ?' : '';
      const compAliasSql = scopedCompanyId !== null ? ' WHERE a.company_id = ?' : '';
      const compParams = scopedCompanyId !== null ? [scopedCompanyId] : [];

      // Sheet 2: Income Tax Act Sec 32 & Sec 50
      const taxSheetRows = (taxReport.blocks || []).map((b: any) => ({
        'Company': b.company_name || b.company_code,
        'Tax Regime': b.tax_regime || '115BAA',
        'Block Code': b.block_code,
        'Income Tax Block': b.block_name,
        'Statutory Rate (%)': Number(((b.statutory_rate || 0) * 100).toFixed(2)),
        'Opening Tax WDV (INR)': b.opening_wdv,
        'Additions >=180 Days (INR)': b.additions_gt_180,
        'Additions <180 Days (INR)': b.additions_lt_180,
        'Disposals Moneys Payable (INR)': b.disposals_moneys_payable,
        'Normal Dep Sec 32 (INR)': b.total_tax_depreciation,
        'Addl Dep Sec 32(1)(iia) (INR)': b.additional_depreciation_32_1_iia || 0,
        'Closing Tax WDV (INR)': b.closing_tax_wdv,
        'Book NBV (INR)': b.total_book_nbv,
        'Sec 50 STCG (INR)': b.short_term_capital_gain_sec50 || 0,
        'Sec 50 STCL (INR)': b.short_term_capital_loss_sec50 || 0,
        'Deferred Tax DTL/DTA (INR)': b.estimated_deferred_tax,
      }));

      // Sheet 3: Schedule III CWIP Ageing
      const cwipRowsRaw = await activeDb.queryAll<any>(
        `SELECT * FROM asset_cwip_projects${compSql} ORDER BY id DESC`,
        compParams
      );
      const cwipSheetRows = cwipRowsRaw.map((p: any) => {
        const startIso = String(p.project_start_date || p.created_at || asOf).slice(0, 10);
        const ageDays = Math.max(0, Math.floor((asOfMs - (Date.parse(`${startIso}T00:00:00Z`) || asOfMs)) / 86400000));
        const ageBucket =
          ageDays < 365 ? 'Less than 1 year' : ageDays < 730 ? '1-2 years' : ageDays < 1095 ? '2-3 years' : 'More than 3 years';
        return {
          'Project Code': p.project_code,
          'Project Title': p.project_name || p.title || '',
          'Status': p.status,
          'Schedule III Category': Number(p.is_temporarily_suspended) ? 'Temporarily Suspended' : 'Projects In Progress',
          'Start Date': startIso,
          'Expected Completion': p.expected_completion_date || '',
          'Age Bucket': ageBucket,
          'Budgeted Cost (INR)': Number(p.budgeted_amount || 0),
          'Accumulated Cost (INR)': Number(p.accumulated_cost || 0),
          'Suspension Reason': p.suspension_reason || '',
        };
      });

      // Sheet 4: CARO 2020 Clause 3(i) Materiality
      const activeAssetsCaro = await activeDb.queryAll<any>(
        `SELECT a.id, a.acquisition_cost, cat.name as category_name
         FROM assets a
         JOIN asset_categories cat ON cat.id = a.category_id
         WHERE a.status != 'DISPOSED'${scopedCompanyId !== null ? ' AND a.company_id = ?' : ''}`,
        compParams
      );
      const openDiscCaro = await activeDb.queryAll<any>(
        `SELECT DISTINCT d.asset_id
         FROM verification_discrepancies d
         JOIN assets a ON a.id = d.asset_id
         WHERE d.status IN ('OPEN', 'INVESTIGATING')${scopedCompanyId !== null ? ' AND a.company_id = ?' : ''}`,
        compParams
      );
      const discIds = new Set(openDiscCaro.map((r) => Number(r.asset_id)));
      const caroMap = new Map<string, { totalGross: number; discGross: number; count: number; discCount: number }>();
      for (const a of activeAssetsCaro) {
        const cat = String(a.category_name || 'Unclassified');
        const cost = Number(a.acquisition_cost) || 0;
        const entry = caroMap.get(cat) || { totalGross: 0, discGross: 0, count: 0, discCount: 0 };
        entry.totalGross += cost;
        entry.count += 1;
        if (discIds.has(Number(a.id))) {
          entry.discGross += cost;
          entry.discCount += 1;
        }
        caroMap.set(cat, entry);
      }
      const caroSheetRows = Array.from(caroMap.entries()).map(([category, v]) => {
        const pct = v.totalGross > 0 ? Number(((v.discGross / v.totalGross) * 100).toFixed(2)) : 0;
        return {
          'Asset Class / Category': category,
          'Active Asset Count': v.count,
          'Discrepancy Assets': v.discCount,
          'Class Gross Value (INR)': roundToMinor(v.totalGross),
          'Discrepancy Gross Value (INR)': roundToMinor(v.discGross),
          'Discrepancy %': pct,
          'CARO >=10% Material Breach': pct >= 10 ? 'YES - REPORT UNDER CLAUSE 3(i)(b)' : 'No (<10%)',
        };
      });

      // Sheet 5: GST Sec 18(6) & Disposals
      const disposalRowsRaw = await activeDb.queryAll<any>(
        `SELECT d.*, a.asset_number, a.name as asset_name
         FROM asset_disposals d
         JOIN assets a ON a.id = d.asset_id${compAliasSql}
         ORDER BY d.disposal_date DESC, d.id DESC`,
        compParams
      );
      const disposalSheetRows = disposalRowsRaw.map((d: any) => ({
        'Disposal #': d.disposal_number,
        'Disposal Date': d.disposal_date,
        'Asset #': d.asset_number,
        'Asset Name': d.asset_name,
        'Type': d.disposal_type,
        'HSN Code': d.hsn_code || '',
        'GST Rate (%)': Number(d.gst_rate_pct ?? 18),
        'Gross Book Value (INR)': Number(d.gross_book_value || 0),
        'Net Book Value (INR)': Number(d.net_book_value || 0),
        'Sale Proceeds (INR)': Number(d.sale_proceeds || 0),
        'Book Profit / (Loss) (INR)': Number(d.profit_loss_amount || 0),
        'Output GST on Proceeds (INR)': Number(d.gst_output_amount || 0),
        'CGST Sec 18(6) ITC Reversal (INR)': Number(d.gst_itc_reversal_sec18_6 || 0),
        'Net GST Payable (INR)': Number(d.gst_payable_amount || 0),
      }));

      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'AssetPlus Enterprise Edition';
      workbook.created = new Date();
      appendAutoSizedExcelSheet(workbook, 'Schedule III PPE', registerData.rows);
      appendAutoSizedExcelSheet(workbook, 'IT Act Sec 32 & 50', taxSheetRows);
      appendAutoSizedExcelSheet(workbook, 'CWIP Ageing Sch III', cwipSheetRows, 'No CWIP projects found');
      appendAutoSizedExcelSheet(workbook, 'CARO 2020 Clause 3(i)', caroSheetRows, 'No CARO asset classes found');
      appendAutoSizedExcelSheet(workbook, 'GST Sec 18(6) Disposals', disposalSheetRows, 'No capital goods disposals recorded');

      const raw = await workbook.xlsx.writeBuffer();
      const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="AssetPlus_Statutory_Audit_Pack_${asOf}.xlsx"`);
      res.send(buffer);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export statutory compliance pack');
    }
  });
}
