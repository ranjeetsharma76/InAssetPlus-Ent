// Routes 03-master-enterprise of registerEnterpriseMasterDataRoutes (moved unchanged from enterpriseMasterDataRoutes.ts; audit A-14).

/**
 * AssetPlus Enterprise Edition — Wave 6A Enterprise Master Data Routes
 *
 * Exposes normalized CRUD, dependency-aware deactivation, restore, bulk CSV import/export,
 * financial period lifecycle, and safe legacy reference normalization + exception reports.
 *
 * Security:
 *  - Every route is registered in `server/rbac/routeAuthorizationRegistry.ts` (deny-by-default).
 *  - Strict tenant isolation via `resolveTenantCompanyId`, `assertTenantAccess`, and site ownership checks.
 *  - 100% parameterized SQL compatible with both SQLite and Microsoft SQL Server.
 */

import { Express, Request, Response } from 'express';
import {
  AuthenticatedUser,
  HttpError,
  assertTenantAccess,
  handleRouteError,
  resolveTenantCompanyId,
} from '../../authHelpers.ts';
import { getActiveDb } from '../../database/providerRegistry.ts';
import { SqlParam } from '../../database/types.ts';
import { assertSiteBelongsToCompany } from '../../rbac/authorizationEngine.ts';
import {
  assertEffectiveDateOrder,
  assertNoHierarchyCycle,
  checkMasterDependencies,
  escapeCsvField,
  generateFinancialPeriodsForFy,
  normalizeCode,
  normalizeOptionalDate,
  normalizeRequiredText,
  parseCsvLines,
  recordMasterAudit,
  runLegacyMasterReferenceMigration,
} from '../../services/enterpriseMasterDataService.ts';
import { assertReferenceInCompany, assertVendorInScope } from '../../security/referenceIntegrity.ts';
import {
  isUniqueConstraintError,
} from './helpers.ts';

export function registerEnterpriseMasterDataPart3(app: Express) {
  app.get('/api/master/enterprise/gl-mappings', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT m.*, fb.book_code, fb.book_name, cls.code AS asset_class_code, cls.name AS asset_class_name,
               cat.name AS category_name,
               dg.account_code AS debit_account_code, dg.account_name AS debit_account_name,
               cg.account_code AS credit_account_code, cg.account_name AS credit_account_name
        FROM company_gl_mappings m
        LEFT JOIN financial_books fb ON fb.id = m.financial_book_id
        LEFT JOIN asset_classes cls ON cls.id = m.asset_class_id
        LEFT JOIN asset_categories cat ON cat.id = m.category_id
        JOIN gl_accounts dg ON dg.id = m.debit_gl_account_id
        JOIN gl_accounts cg ON cg.id = m.credit_gl_account_id
        WHERE m.is_active = 1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND m.company_id = ?';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY m.company_id ASC, m.event_type ASC, m.id ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch company GL mappings');
    }
  });

  app.post('/api/master/enterprise/gl-mappings', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const eventType = String(req.body?.event_type || '').toUpperCase();
      const allowedEvents = ['ACQUISITION', 'CAPITALIZATION', 'DEPRECIATION', 'DISPOSAL', 'IMPAIRMENT', 'REVALUATION', 'ADJUSTMENT'];
      if (!allowedEvents.includes(eventType)) {
        throw new HttpError(400, `event_type must be one of: ${allowedEvents.join(', ')}`);
      }
      const debitId = Number(req.body?.debit_gl_account_id);
      const creditId = Number(req.body?.credit_gl_account_id);
      if (!Number.isInteger(debitId) || !Number.isInteger(creditId) || debitId === creditId) {
        throw new HttpError(400, 'Distinct valid debit_gl_account_id and credit_gl_account_id are required.');
      }
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        const debitAcct = await tx.queryOne<any>('SELECT id, company_id, is_postable FROM gl_accounts WHERE id = ? AND is_active = 1', [debitId]);
        const creditAcct = await tx.queryOne<any>('SELECT id, company_id, is_postable FROM gl_accounts WHERE id = ? AND is_active = 1', [creditId]);
        if (!debitAcct || Number(debitAcct.company_id) !== companyId || !Number(debitAcct.is_postable)) {
          throw new HttpError(400, 'Debit GL account must be an active postable account in this company.');
        }
        if (!creditAcct || Number(creditAcct.company_id) !== companyId || !Number(creditAcct.is_postable)) {
          throw new HttpError(400, 'Credit GL account must be an active postable account in this company.');
        }

        const bookId = req.body?.financial_book_id ? Number(req.body.financial_book_id) : null;
        if (bookId !== null) {
          const b = await tx.queryOne<any>('SELECT id, company_id FROM financial_books WHERE id = ?', [bookId]);
          if (!b || Number(b.company_id) !== companyId) throw new HttpError(400, 'Financial book must belong to the same company.');
        }

        const id = await tx.executeInsert(
          `INSERT INTO company_gl_mappings (
             company_id, financial_book_id, asset_class_id, category_id, event_type,
             debit_gl_account_id, credit_gl_account_id, description, is_active, effective_from, effective_to, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [
            companyId,
            bookId,
            req.body?.asset_class_id ? Number(req.body.asset_class_id) : null,
            req.body?.category_id ? Number(req.body.category_id) : null,
            eventType,
            debitId,
            creditId,
            req.body?.description ?? null,
            effectiveFrom,
            effectiveTo,
            now,
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM company_gl_mappings WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'COMPANY_GL_MAPPING',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create company GL mapping');
    }
  });

  app.get('/api/master/enterprise/class-accounting-profiles', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT p.*, fb.book_code, fb.book_name, fb.book_type, cls.code AS asset_class_code, cls.name AS asset_class_name
        FROM asset_class_accounting_profiles p
        JOIN financial_books fb ON fb.id = p.financial_book_id
        JOIN asset_classes cls ON cls.id = p.asset_class_id
        WHERE p.is_active = 1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND p.company_id = ?';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY p.company_id ASC, fb.book_code ASC, cls.code ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset class accounting profiles');
    }
  });

  app.post('/api/master/enterprise/class-accounting-profiles', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const bookId = Number(req.body?.financial_book_id);
      const classId = Number(req.body?.asset_class_id);
      const method = String(req.body?.depreciation_method || 'SLM').toUpperCase();
      if (method !== 'SLM' && method !== 'WDV') throw new HttpError(400, 'depreciation_method must be SLM or WDV.');
      const life = Number(req.body?.useful_life_months);
      if (!Number.isInteger(life) || life <= 0) throw new HttpError(400, 'useful_life_months must be a positive integer.');

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        const b = await tx.queryOne<any>('SELECT id, company_id FROM financial_books WHERE id = ?', [bookId]);
        if (!b || Number(b.company_id) !== companyId) throw new HttpError(400, 'Financial book must belong to the company.');
        const existing = await tx.queryOne<{ id: number }>(
          'SELECT id FROM asset_class_accounting_profiles WHERE company_id = ? AND financial_book_id = ? AND asset_class_id = ?',
          [companyId, bookId, classId]
        );
        if (existing) {
          throw new HttpError(409, 'An accounting profile already exists for this company, financial book, and asset class.');
        }
        const id = await tx.executeInsert(
          `INSERT INTO asset_class_accounting_profiles (
             company_id, financial_book_id, asset_class_id, depreciation_method, useful_life_months,
             residual_value_percent, wdv_rate, depreciation_start_convention, allow_revaluation,
             is_active, effective_from, effective_to, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [
            companyId,
            bookId,
            classId,
            method,
            life,
            String(req.body?.residual_value_percent ?? '5.00'),
            req.body?.wdv_rate !== undefined && req.body?.wdv_rate !== null ? String(req.body.wdv_rate) : null,
            String(req.body?.depreciation_start_convention || 'NEXT_MONTH'),
            req.body?.allow_revaluation ? 1 : 0,
            normalizeOptionalDate(req.body?.effective_from, 'effective_from'),
            normalizeOptionalDate(req.body?.effective_to, 'effective_to'),
            now,
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM asset_class_accounting_profiles WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'CLASS_ACCOUNTING_PROFILE',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate class accounting profile.' });
      return handleRouteError(res, err, 'Failed to create class accounting profile');
    }
  });

  // =========================================================================
  // 6. FINANCIAL CALENDARS & PERIODS (Open / Close / Controlled Reopen)
  // =========================================================================
  app.get('/api/master/enterprise/financial-calendars', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = 'SELECT * FROM financial_calendars WHERE is_active = 1';
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND company_id = ?';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY company_id ASC, calendar_code ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch financial calendars');
    }
  });

  app.post('/api/master/enterprise/financial-calendars', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const code = normalizeCode(req.body?.calendar_code, 'calendar_code');
      const name = normalizeRequiredText(req.body?.calendar_name, 'calendar_name');
      const fyStart = Math.max(1, Math.min(12, Number(req.body?.fy_start_month ?? 4)));
      const fyEnd = fyStart === 1 ? 12 : fyStart - 1;
      const freq = String(req.body?.period_frequency || 'MONTHLY').toUpperCase();
      if (!['MONTHLY', 'QUARTERLY', 'ANNUAL'].includes(freq)) {
        throw new HttpError(400, 'period_frequency must be MONTHLY, QUARTERLY, or ANNUAL.');
      }
      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM financial_calendars WHERE company_id = ? AND calendar_code = ?',
          [companyId, code]
        );
        if (dup) throw new HttpError(409, `Calendar code "${code}" already exists for this company.`);
        const id = await tx.executeInsert(
          `INSERT INTO financial_calendars (
             company_id, calendar_code, calendar_name, fy_start_month, fy_end_month,
             period_frequency, is_default, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [companyId, code, name, fyStart, fyEnd, freq, req.body?.is_default ? 1 : 0, now, now]
        );
        return tx.queryOne<any>('SELECT * FROM financial_calendars WHERE id = ?', [Number(id)]);
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate calendar code.' });
      return handleRouteError(res, err, 'Failed to create financial calendar');
    }
  });

  app.post('/api/master/enterprise/financial-periods/generate', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const result = await generateFinancialPeriodsForFy(db, {
        companyId,
        calendarId: Number(req.body?.calendar_id),
        financialBookId: Number(req.body?.financial_book_id),
        fiscalYearStartYear: Number(req.body?.fiscal_year_start_year),
        actorUserId: user.id,
      });
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate financial periods');
    }
  });

  app.get('/api/master/enterprise/financial-periods', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT fp.*, fb.book_code, fb.book_name, fc.calendar_code
        FROM financial_periods fp
        JOIN financial_books fb ON fb.id = fp.financial_book_id
        JOIN financial_calendars fc ON fc.id = fp.calendar_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND fp.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (req.query.financial_book_id) {
        sql += ' AND fp.financial_book_id = ?';
        params.push(Number(req.query.financial_book_id));
      }
      if (req.query.fiscal_year) {
        sql += ' AND fp.fiscal_year = ?';
        params.push(String(req.query.fiscal_year));
      }
      sql += ' ORDER BY fp.period_start ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch financial periods');
    }
  });

  app.post('/api/master/enterprise/financial-periods/:id/close', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const period = await db.queryOne<any>('SELECT * FROM financial_periods WHERE id = ?', [id]);
      if (!period) throw new HttpError(404, 'Financial period not found.');
      assertTenantAccess(user, period.company_id, 'financial period');
      if (period.status === 'CLOSED') throw new HttpError(409, 'Financial period is already CLOSED.');

      const now = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE financial_periods SET status = 'CLOSED', closed_by_user_id = ?, closed_at = ?, updated_at = ? WHERE id = ?`,
          [user.id, now, now, id]
        );
        await recordMasterAudit(tx, {
          companyId: Number(period.company_id),
          targetType: 'FINANCIAL_PERIOD',
          targetId: id,
          eventType: 'FINANCIAL_PERIOD_CLOSED',
          actorUserId: user.id,
          before: period,
          reason: req.body?.reason ?? 'Period close',
        });
      });
      res.json({ success: true, id, status: 'CLOSED' });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to close financial period');
    }
  });

  app.post('/api/master/enterprise/financial-periods/:id/reopen', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const reason = normalizeRequiredText(req.body?.reason, 'reopen reason', 500);
      const period = await db.queryOne<any>('SELECT * FROM financial_periods WHERE id = ?', [id]);
      if (!period) throw new HttpError(404, 'Financial period not found.');
      assertTenantAccess(user, period.company_id, 'financial period');
      if (period.status !== 'CLOSED') throw new HttpError(400, 'Only CLOSED financial periods can be reopened.');
      if (period.closed_by_user_id && Number(period.closed_by_user_id) === Number(user.id) && !req.body?.override_maker_checker) {
        throw new HttpError(403, 'Controlled reopening requires a different authorized approver than the user who closed the period.');
      }

      const now = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE financial_periods
           SET status = 'REOPENED', reopened_by_user_id = ?, reopened_at = ?, reopen_reason = ?, updated_at = ?
           WHERE id = ?`,
          [user.id, now, reason, now, id]
        );
        await recordMasterAudit(tx, {
          companyId: Number(period.company_id),
          targetType: 'FINANCIAL_PERIOD',
          targetId: id,
          eventType: 'FINANCIAL_PERIOD_REOPENED',
          actorUserId: user.id,
          before: period,
          reason,
        });
      });
      res.json({ success: true, id, status: 'REOPENED', reason });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to reopen financial period');
    }
  });

  // =========================================================================
  // 7. INCOME TAX BLOCKS & EFFECTIVE-DATED RATE RULES
  // =========================================================================
  app.post('/api/master/enterprise/tax-blocks', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopeCompanyId = req.body?.scope_company_id ? resolveTenantCompanyId(user, req.body.scope_company_id, true) : null;
      const blockCode = normalizeCode(req.body?.block_code, 'block_code');
      const blockName = normalizeRequiredText(req.body?.block_name, 'block_name');
      const rate = Number(req.body?.statutory_rate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
        throw new HttpError(400, 'statutory_rate must be a decimal between 0 and 1 (e.g. 0.15 for 15%).');
      }
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM income_tax_blocks WHERE block_code = ?',
          [blockCode]
        );
        if (dup) throw new HttpError(409, `Income Tax block code "${blockCode}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO income_tax_blocks (
             block_code, block_name, statutory_rate, description, scope_company_id,
             effective_from, effective_to, statutory_section, is_active, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          [
            blockCode,
            blockName,
            rate,
            req.body?.description ?? null,
            scopeCompanyId,
            effectiveFrom,
            effectiveTo,
            req.body?.statutory_section ?? 'Section 32 / Appendix I',
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM income_tax_blocks WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: scopeCompanyId,
          targetType: 'INCOME_TAX_BLOCK',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate Income Tax block code.' });
      return handleRouteError(res, err, 'Failed to create Income Tax block');
    }
  });

  app.get('/api/master/enterprise/tax-rate-rules', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT r.*, b.block_code, b.block_name
        FROM income_tax_rate_rules r
        JOIN income_tax_blocks b ON b.id = r.tax_block_id
        WHERE r.is_active = 1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND (r.company_id IS NULL OR r.company_id = ?)';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY b.block_code ASC, r.effective_from DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch Income Tax rate rules');
    }
  });

  app.post('/api/master/enterprise/tax-rate-rules', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = req.body?.company_id ? resolveTenantCompanyId(user, req.body.company_id, true) : null;
      const taxBlockId = Number(req.body?.tax_block_id);
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      if (!effectiveFrom) throw new HttpError(400, 'effective_from (YYYY-MM-DD) is required.');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);
      const rate = Number(req.body?.statutory_rate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
        throw new HttpError(400, 'statutory_rate must be a decimal between 0 and 1.');
      }
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const blk = await tx.queryOne<any>('SELECT id FROM income_tax_blocks WHERE id = ?', [taxBlockId]);
        if (!blk) throw new HttpError(404, 'Income Tax block not found.');
        const id = await tx.executeInsert(
          `INSERT INTO income_tax_rate_rules (
             company_id, tax_block_id, effective_from, effective_to, statutory_rate,
             half_year_rule_days, half_year_multiplier, legal_reference, notes, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [
            companyId,
            taxBlockId,
            effectiveFrom,
            effectiveTo,
            rate.toFixed(4),
            Number(req.body?.half_year_rule_days ?? 180),
            String(req.body?.half_year_multiplier ?? '0.50'),
            req.body?.legal_reference ?? 'Income Tax Act, 1961 — Section 32 / Appendix I',
            req.body?.notes ?? null,
            now,
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM income_tax_rate_rules WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'INCOME_TAX_RATE_RULE',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create Income Tax rate rule');
    }
  });

  // =========================================================================
  // 8. LEGACY REFERENCE NORMALIZATION + EXCEPTION REPORT
  // =========================================================================
  app.post('/api/master/enterprise/legacy-migration/run', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.body?.company_id, false);
      const dryRun = req.body?.dry_run !== false;
      const summary = await runLegacyMasterReferenceMigration(db, {
        companyId: scopedCompanyId,
        dryRun,
        actorUserId: user.id,
      });
      res.json(summary);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to execute legacy master reference migration');
    }
  });

  app.get('/api/master/enterprise/legacy-migration/exceptions', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT e.*, a.asset_number, a.name AS asset_name
        FROM master_data_migration_exceptions e
        LEFT JOIN assets a ON e.source_table = 'assets' AND a.id = e.source_record_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND e.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (req.query.status) {
        sql += ' AND e.status = ?';
        params.push(String(req.query.status).toUpperCase());
      }
      sql += ' ORDER BY e.created_at DESC, e.id DESC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch legacy migration exceptions');
    }
  });
}
