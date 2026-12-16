// Routes 01-financial-books of registerFinancialRoutes (moved unchanged from financialRoutes.ts; audit A-14).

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

export function registerFinancialPart1(app: Express) {
  // List Financial Books (company-scoped)
  app.get('/api/financial-books', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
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
      const currentUser: AuthenticatedUser = req.user!;
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT id, company_id, asset_number, name FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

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
      const currentUser: AuthenticatedUser = req.user!;
      assertPermissionInScope(currentUser, 'financial.profiles.create', {
        requiresCompanyWide: true,
      });
      const assetId = Number(req.params.id);
      const asset = await activeDb.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
      if (!asset) {
        return res.status(404).json({ error: 'Asset not found' });
      }
      assertTenantAccess(currentUser, asset.company_id, 'asset', { siteId: asset.site_id });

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
}
