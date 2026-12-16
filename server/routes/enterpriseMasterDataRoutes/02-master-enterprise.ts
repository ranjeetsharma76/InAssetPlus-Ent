// Routes 02-master-enterprise of registerEnterpriseMasterDataRoutes (moved unchanged from enterpriseMasterDataRoutes.ts; audit A-14).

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

export function registerEnterpriseMasterDataPart2(app: Express) {
  app.get('/api/master/enterprise/profit-centers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const includeInactive = String(req.query.include_inactive || '') === 'true';
      let sql = `
        SELECT pc.*, c.code AS company_code, c.name AS company_name, p.code AS parent_code, p.name AS parent_name
        FROM profit_centers pc
        JOIN companies c ON c.id = pc.company_id
        LEFT JOIN profit_centers p ON p.id = pc.parent_profit_center_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND pc.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (!includeInactive) sql += ' AND pc.is_active = 1';
      sql += ' ORDER BY pc.company_id ASC, pc.code ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch profit centres');
    }
  });

  app.post('/api/master/enterprise/profit-centers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const parentId = req.body?.parent_profit_center_id ? Number(req.body.parent_profit_center_id) : null;
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const p = await tx.queryOne<any>('SELECT id, company_id FROM profit_centers WHERE id = ?', [parentId]);
          if (!p || Number(p.company_id) !== companyId) throw new HttpError(400, 'Parent profit centre must belong to the same company.');
          await assertNoHierarchyCycle(tx, 'profit_centers', 'parent_profit_center_id', null, parentId);
        }
        const dup = await tx.queryOne<{ id: number }>('SELECT id FROM profit_centers WHERE company_id = ? AND code = ?', [companyId, code]);
        if (dup) throw new HttpError(409, `Profit centre code "${code}" already exists for this company.`);

        const id = await tx.executeInsert(
          `INSERT INTO profit_centers (
             company_id, parent_profit_center_id, code, name, description, owner_employee_id,
             is_active, effective_from, effective_to, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [companyId, parentId, code, name, req.body?.description ?? null, req.body?.owner_employee_id ? Number(req.body.owner_employee_id) : null, effectiveFrom, effectiveTo, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM profit_centers WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'PROFIT_CENTER',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate profit centre code.' });
      return handleRouteError(res, err, 'Failed to create profit centre');
    }
  });

  app.delete('/api/master/enterprise/profit-centers/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM profit_centers WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Profit centre not found.');
      assertTenantAccess(user, existing.company_id, 'profit centre');
      const deps = await checkMasterDependencies(db, 'profit_centers', id);
      if (!deps.canDeactivate) {
        return res.status(409).json({ error: 'Cannot deactivate profit centre while active records reference it.', dependencies: deps });
      }
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE profit_centers SET is_active = 0, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'PROFIT_CENTER',
          targetId: id,
          eventType: 'MASTER_DEACTIVATED',
          actorUserId: user.id,
          before: existing,
        });
      });
      res.json({ success: true, id, is_active: 0 });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to deactivate profit centre');
    }
  });

  // =========================================================================
  // 4. ASSET & EQUIPMENT MASTERS (Classes, Manufacturers, Brands, Models, UoM, Classifications)
  // =========================================================================
  app.post('/api/master/classes', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopeCompanyId = req.body?.scope_company_id ? resolveTenantCompanyId(user, req.body.scope_company_id, true) : null;
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const method = String(req.body?.default_book_method || 'SLM').toUpperCase();
      if (method !== 'SLM' && method !== 'WDV') throw new HttpError(400, 'default_book_method must be SLM or WDV.');
      const life = Number(req.body?.default_useful_life_months || 60);
      const residualPct = String(req.body?.default_residual_percent ?? '5.00');
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM asset_classes WHERE COALESCE(scope_company_id, 0) = COALESCE(?, 0) AND code = ?',
          [scopeCompanyId, code]
        );
        if (dup) throw new HttpError(409, `Asset class code "${code}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO asset_classes (
             scope_company_id, code, name, description, default_useful_life_months,
             default_residual_percent, default_book_method, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [scopeCompanyId, code, name, req.body?.description ?? null, life, residualPct, method, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM asset_classes WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: scopeCompanyId,
          targetType: 'ASSET_CLASS',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate asset class code.' });
      return handleRouteError(res, err, 'Failed to create asset class');
    }
  });

  app.get('/api/master/enterprise/manufacturers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = 'SELECT * FROM manufacturers WHERE is_active = 1';
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND (scope_company_id IS NULL OR scope_company_id = ?)';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY name ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch manufacturers');
    }
  });

  app.post('/api/master/enterprise/manufacturers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopeCompanyId = req.body?.scope_company_id ? resolveTenantCompanyId(user, req.body.scope_company_id, true) : null;
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM manufacturers WHERE COALESCE(scope_company_id, 0) = COALESCE(?, 0) AND code = ?',
          [scopeCompanyId, code]
        );
        if (dup) throw new HttpError(409, `Manufacturer code "${code}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO manufacturers (
             scope_company_id, code, name, website, support_email, country_code, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [scopeCompanyId, code, name, req.body?.website ?? null, req.body?.support_email ?? null, req.body?.country_code ?? null, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM manufacturers WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: scopeCompanyId,
          targetType: 'MANUFACTURER',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate manufacturer code.' });
      return handleRouteError(res, err, 'Failed to create manufacturer');
    }
  });

  app.get('/api/master/enterprise/brands', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT b.*, m.name AS manufacturer_name
        FROM asset_brands b
        LEFT JOIN manufacturers m ON m.id = b.manufacturer_id
        WHERE b.is_active = 1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND (b.scope_company_id IS NULL OR b.scope_company_id = ?)';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY b.name ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset brands');
    }
  });

  app.post('/api/master/enterprise/brands', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopeCompanyId = req.body?.scope_company_id ? resolveTenantCompanyId(user, req.body.scope_company_id, true) : null;
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const mfgId = req.body?.manufacturer_id ? Number(req.body.manufacturer_id) : null;
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM asset_brands WHERE COALESCE(scope_company_id, 0) = COALESCE(?, 0) AND code = ?',
          [scopeCompanyId, code]
        );
        if (dup) throw new HttpError(409, `Brand code "${code}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO asset_brands (scope_company_id, manufacturer_id, code, name, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
          [scopeCompanyId, mfgId, code, name, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM asset_brands WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: scopeCompanyId,
          targetType: 'ASSET_BRAND',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate brand code.' });
      return handleRouteError(res, err, 'Failed to create asset brand');
    }
  });

  app.get('/api/master/enterprise/models', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      let sql = `
        SELECT mo.*, m.name AS manufacturer_name, b.name AS brand_name,
               cat.name AS category_name, cls.name AS asset_class_name
        FROM asset_models mo
        LEFT JOIN manufacturers m ON m.id = mo.manufacturer_id
        LEFT JOIN asset_brands b ON b.id = mo.brand_id
        LEFT JOIN asset_categories cat ON cat.id = mo.category_id
        LEFT JOIN asset_classes cls ON cls.id = mo.asset_class_id
        WHERE mo.is_active = 1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND (mo.scope_company_id IS NULL OR mo.scope_company_id = ?)';
        params.push(scopedCompanyId);
      }
      sql += ' ORDER BY mo.model_name ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset models');
    }
  });

  app.post('/api/master/enterprise/models', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopeCompanyId = req.body?.scope_company_id ? resolveTenantCompanyId(user, req.body.scope_company_id, true) : null;
      const modelCode = normalizeCode(req.body?.model_code, 'model_code');
      const modelName = normalizeRequiredText(req.body?.model_name, 'model_name');
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM asset_models WHERE COALESCE(scope_company_id, 0) = COALESCE(?, 0) AND model_code = ?',
          [scopeCompanyId, modelCode]
        );
        if (dup) throw new HttpError(409, `Asset model code "${modelCode}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO asset_models (
             scope_company_id, manufacturer_id, brand_id, category_id, asset_class_id,
             model_code, model_name, spec_summary, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [
            scopeCompanyId,
            req.body?.manufacturer_id ? Number(req.body.manufacturer_id) : null,
            req.body?.brand_id ? Number(req.body.brand_id) : null,
            req.body?.category_id ? Number(req.body.category_id) : null,
            req.body?.asset_class_id ? Number(req.body.asset_class_id) : null,
            modelCode,
            modelName,
            req.body?.spec_summary ?? null,
            now,
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM asset_models WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: scopeCompanyId,
          targetType: 'ASSET_MODEL',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate asset model code.' });
      return handleRouteError(res, err, 'Failed to create asset model');
    }
  });

  app.get('/api/master/enterprise/uom', async (_req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      res.json(await db.queryAll<any>('SELECT * FROM units_of_measurement WHERE is_active = 1 ORDER BY code ASC'));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch units of measurement');
    }
  });

  app.post('/api/master/enterprise/uom', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name', 128);
      const uomGroup = String(req.body?.uom_group || 'COUNT').trim().toUpperCase();
      const decimalPrecision = Math.max(0, Math.min(6, Number(req.body?.decimal_precision ?? 0)));
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>('SELECT id FROM units_of_measurement WHERE code = ?', [code]);
        if (dup) throw new HttpError(409, `Unit of measurement "${code}" already exists.`);
        const id = await tx.executeInsert(
          `INSERT INTO units_of_measurement (code, name, uom_group, decimal_precision, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
          [code, name, uomGroup, decimalPrecision, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM units_of_measurement WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: null,
          targetType: 'UNIT_OF_MEASUREMENT',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate unit of measurement code.' });
      return handleRouteError(res, err, 'Failed to create unit of measurement');
    }
  });

  app.get('/api/master/enterprise/classifications', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const clsType = req.query.type ? String(req.query.type).toUpperCase() : null;
      let sql = 'SELECT * FROM asset_classifications WHERE is_active = 1';
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND (scope_company_id IS NULL OR scope_company_id = ?)';
        params.push(scopedCompanyId);
      }
      if (clsType === 'CRITICALITY' || clsType === 'CONDITION') {
        sql += ' AND classification_type = ?';
        params.push(clsType);
      }
      sql += ' ORDER BY classification_type ASC, severity_rank ASC, code ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch asset classifications');
    }
  });

  app.post('/api/master/enterprise/classifications', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopeCompanyId = req.body?.scope_company_id ? resolveTenantCompanyId(user, req.body.scope_company_id, true) : null;
      const clsType = String(req.body?.classification_type || '').toUpperCase();
      if (clsType !== 'CRITICALITY' && clsType !== 'CONDITION') {
        throw new HttpError(400, 'classification_type must be CRITICALITY or CONDITION.');
      }
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name', 160);
      const rank = Number(req.body?.severity_rank ?? 1);
      const now = new Date().toISOString();

      const created = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM asset_classifications WHERE COALESCE(scope_company_id, 0) = COALESCE(?, 0) AND classification_type = ? AND code = ?',
          [scopeCompanyId, clsType, code]
        );
        if (dup) throw new HttpError(409, `Classification "${code}" already exists for ${clsType}.`);
        const id = await tx.executeInsert(
          `INSERT INTO asset_classifications (
             scope_company_id, classification_type, code, name, severity_rank, description, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [scopeCompanyId, clsType, code, name, rank, req.body?.description ?? null, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM asset_classifications WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId: scopeCompanyId,
          targetType: 'ASSET_CLASSIFICATION',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate asset classification code.' });
      return handleRouteError(res, err, 'Failed to create asset classification');
    }
  });

  // =========================================================================
  // 5. FINANCIAL MASTERS (Chart of Accounts / GL, Mappings, Class Profiles, Calendars/Periods, Tax Rules)
  // =========================================================================
  app.get('/api/master/enterprise/gl-accounts', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const includeInactive = String(req.query.include_inactive || '') === 'true';
      let sql = `
        SELECT g.*, c.code AS company_code, c.name AS company_name, p.account_code AS parent_account_code
        FROM gl_accounts g
        JOIN companies c ON c.id = g.company_id
        LEFT JOIN gl_accounts p ON p.id = g.parent_account_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND g.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (!includeInactive) sql += ' AND g.is_active = 1';
      sql += ' ORDER BY g.company_id ASC, g.account_code ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch GL accounts');
    }
  });

  app.post('/api/master/enterprise/gl-accounts', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const accountCode = normalizeCode(req.body?.account_code, 'account_code');
      const accountName = normalizeRequiredText(req.body?.account_name, 'account_name');
      const accountType = String(req.body?.account_type || '').toUpperCase();
      const allowedTypes = [
        'ASSET', 'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE', 'CWIP',
        'DISPOSAL_GAIN_LOSS', 'REVALUATION_RESERVE', 'IMPAIRMENT_LOSS',
        'CLEARING', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE',
      ];
      if (!allowedTypes.includes(accountType)) {
        throw new HttpError(400, `account_type must be one of: ${allowedTypes.join(', ')}`);
      }
      const parentId = req.body?.parent_account_id ? Number(req.body.parent_account_id) : null;
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const p = await tx.queryOne<any>('SELECT id, company_id FROM gl_accounts WHERE id = ?', [parentId]);
          if (!p || Number(p.company_id) !== companyId) throw new HttpError(400, 'Parent GL account must belong to the same company.');
          await assertNoHierarchyCycle(tx, 'gl_accounts', 'parent_account_id', null, parentId);
        }
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM gl_accounts WHERE company_id = ? AND account_code = ?',
          [companyId, accountCode]
        );
        if (dup) throw new HttpError(409, `GL account code "${accountCode}" already exists for this company.`);
        const id = await tx.executeInsert(
          `INSERT INTO gl_accounts (
             company_id, account_code, account_name, account_type, parent_account_id,
             currency_code, is_postable, is_active, effective_from, effective_to, description, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          [
            companyId,
            accountCode,
            accountName,
            accountType,
            parentId,
            req.body?.currency_code ?? null,
            req.body?.is_postable === false ? 0 : 1,
            effectiveFrom,
            effectiveTo,
            req.body?.description ?? null,
            now,
            now,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM gl_accounts WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'GL_ACCOUNT',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate GL account code.' });
      return handleRouteError(res, err, 'Failed to create GL account');
    }
  });

  app.delete('/api/master/enterprise/gl-accounts/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM gl_accounts WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'GL account not found.');
      assertTenantAccess(user, existing.company_id, 'GL account');
      const deps = await checkMasterDependencies(db, 'gl_accounts', id);
      if (!deps.canDeactivate) {
        return res.status(409).json({ error: 'Cannot deactivate GL account while active mappings or postings reference it.', dependencies: deps });
      }
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE gl_accounts SET is_active = 0, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'GL_ACCOUNT',
          targetId: id,
          eventType: 'MASTER_DEACTIVATED',
          actorUserId: user.id,
          before: existing,
        });
      });
      res.json({ success: true, id, is_active: 0 });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to deactivate GL account');
    }
  });
}
