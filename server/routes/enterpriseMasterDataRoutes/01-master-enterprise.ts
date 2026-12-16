// Routes 01-master-enterprise of registerEnterpriseMasterDataRoutes (moved unchanged from enterpriseMasterDataRoutes.ts; audit A-14).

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

export function registerEnterpriseMasterDataPart1(app: Express) {
  // =========================================================================
  // 1. PHYSICAL LOCATION HIERARCHY (Building / Floor / Room / Zone / Storage)
  // =========================================================================
  app.get('/api/master/enterprise/locations', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const siteId = req.query.site_id ? Number(req.query.site_id) : null;
      const includeInactive = String(req.query.include_inactive || '') === 'true';

      let sql = `
        SELECT l.*, c.code AS company_code, c.name AS company_name,
               s.code AS site_code, s.name AS site_name,
               p.code AS parent_code, p.name AS parent_name
        FROM locations l
        JOIN companies c ON c.id = l.company_id
        JOIN sites s ON s.id = l.site_id
        LEFT JOIN locations p ON p.id = l.parent_location_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND l.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (siteId && Number.isInteger(siteId)) {
        sql += ' AND l.site_id = ?';
        params.push(siteId);
      }
      if (!includeInactive) {
        sql += ' AND l.is_active = 1';
      }
      sql += ' ORDER BY l.company_id ASC, l.site_id ASC, l.location_type ASC, l.code ASC';
      const rows = await db.queryAll<any>(sql, params);
      res.json(rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch locations');
    }
  });

  app.post('/api/master/enterprise/locations', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const siteId = Number(req.body?.site_id);
      if (!Number.isInteger(siteId) || siteId <= 0) {
        throw new HttpError(400, 'Valid site_id is required.');
      }
      await assertSiteBelongsToCompany(db, siteId, companyId);

      const locationType = String(req.body?.location_type || 'PHYSICAL').trim().toUpperCase();
      const allowedTypes = ['BUILDING', 'FLOOR', 'ROOM', 'ZONE', 'STOCKROOM', 'STORAGE', 'PHYSICAL'];
      if (!allowedTypes.includes(locationType)) {
        throw new HttpError(400, `location_type must be one of: ${allowedTypes.join(', ')}`);
      }
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const parentId = req.body?.parent_location_id ? Number(req.body.parent_location_id) : null;
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const parent = await tx.queryOne<any>('SELECT id, company_id, site_id FROM locations WHERE id = ?', [parentId]);
          if (!parent || Number(parent.company_id) !== companyId || Number(parent.site_id) !== siteId) {
            throw new HttpError(400, 'Parent location must belong to the same company and site.');
          }
          await assertNoHierarchyCycle(tx, 'locations', 'parent_location_id', null, parentId);
        }

        const existing = await tx.queryOne<{ id: number }>(
          'SELECT id FROM locations WHERE company_id = ? AND site_id = ? AND code = ?',
          [companyId, siteId, code]
        );
        if (existing) {
          throw new HttpError(409, `Location code "${code}" already exists for this site.`);
        }

        const id = await tx.executeInsert(
          `INSERT INTO locations (
             company_id, site_id, parent_location_id, location_type, code, name, description,
             is_active, effective_from, effective_to, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [companyId, siteId, parentId, locationType, code, name, req.body?.description ?? null, effectiveFrom, effectiveTo, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM locations WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'LOCATION',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate location code in this site.' });
      return handleRouteError(res, err, 'Failed to create location');
    }
  });

  app.put('/api/master/enterprise/locations/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM locations WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Location not found.');
      assertTenantAccess(user, existing.company_id, 'location');

      const code = req.body?.code !== undefined ? normalizeCode(req.body.code) : existing.code;
      const name = req.body?.name !== undefined ? normalizeRequiredText(req.body.name, 'name') : existing.name;
      const locationType = req.body?.location_type ? String(req.body.location_type).trim().toUpperCase() : existing.location_type;
      const parentId =
        req.body?.parent_location_id !== undefined
          ? req.body.parent_location_id === null || req.body.parent_location_id === ''
            ? null
            : Number(req.body.parent_location_id)
          : existing.parent_location_id;
      const effectiveFrom =
        req.body?.effective_from !== undefined
          ? normalizeOptionalDate(req.body.effective_from, 'effective_from')
          : existing.effective_from;
      const effectiveTo =
        req.body?.effective_to !== undefined
          ? normalizeOptionalDate(req.body.effective_to, 'effective_to')
          : existing.effective_to;
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const updated = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const parent = await tx.queryOne<any>('SELECT id, company_id, site_id FROM locations WHERE id = ?', [parentId]);
          if (!parent || Number(parent.company_id) !== Number(existing.company_id) || Number(parent.site_id) !== Number(existing.site_id)) {
            throw new HttpError(400, 'Parent location must belong to the same company and site.');
          }
          await assertNoHierarchyCycle(tx, 'locations', 'parent_location_id', id, parentId);
        }
        await tx.execute(
          `UPDATE locations
           SET parent_location_id = ?, location_type = ?, code = ?, name = ?, description = ?,
               effective_from = ?, effective_to = ?, updated_at = ?
           WHERE id = ?`,
          [parentId, locationType, code, name, req.body?.description ?? existing.description, effectiveFrom, effectiveTo, now, id]
        );
        const row = await tx.queryOne<any>('SELECT * FROM locations WHERE id = ?', [id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'LOCATION',
          targetId: id,
          eventType: 'MASTER_UPDATED',
          actorUserId: user.id,
          before: existing,
          after: row,
        });
        return row;
      });
      res.json(updated);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate location code in this site.' });
      return handleRouteError(res, err, 'Failed to update location');
    }
  });

  app.get('/api/master/enterprise/locations/:id/dependencies', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT id, company_id FROM locations WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Location not found.');
      assertTenantAccess(user, existing.company_id, 'location');
      res.json(await checkMasterDependencies(db, 'locations', id));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to inspect location dependencies');
    }
  });

  app.delete('/api/master/enterprise/locations/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM locations WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Location not found.');
      assertTenantAccess(user, existing.company_id, 'location');

      const deps = await checkMasterDependencies(db, 'locations', id);
      if (!deps.canDeactivate) {
        return res.status(409).json({
          error: 'Cannot deactivate location while active child locations or assets reference it.',
          dependencies: deps,
        });
      }
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE locations SET is_active = 0, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'LOCATION',
          targetId: id,
          eventType: 'MASTER_DEACTIVATED',
          actorUserId: user.id,
          before: existing,
        });
      });
      res.json({ success: true, id, is_active: 0 });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to deactivate location');
    }
  });

  app.post('/api/master/enterprise/locations/:id/restore', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM locations WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Location not found.');
      assertTenantAccess(user, existing.company_id, 'location');
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE locations SET is_active = 1, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'LOCATION',
          targetId: id,
          eventType: 'MASTER_RESTORED',
          actorUserId: user.id,
        });
      });
      res.json({ success: true, id, is_active: 1 });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to restore location');
    }
  });

  // =========================================================================
  // 2. DEPARTMENTS & SUBDEPARTMENTS (Completing CRUD + Governance)
  // =========================================================================
  app.post('/api/master/departments', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const parentId = req.body?.parent_department_id ? Number(req.body.parent_department_id) : null;
      const costCenterId = req.body?.cost_center_id ? Number(req.body.cost_center_id) : null;
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const p = await tx.queryOne<any>('SELECT id, company_id FROM departments WHERE id = ?', [parentId]);
          if (!p || Number(p.company_id) !== companyId) {
            throw new HttpError(400, 'Parent department must belong to the same company.');
          }
          await assertNoHierarchyCycle(tx, 'departments', 'parent_department_id', null, parentId);
        }
        if (costCenterId !== null) {
          const cc = await tx.queryOne<any>('SELECT id, company_id FROM cost_centers WHERE id = ?', [costCenterId]);
          if (!cc || Number(cc.company_id) !== companyId) {
            throw new HttpError(400, 'Cost centre must belong to the same company.');
          }
        }
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM departments WHERE company_id = ? AND code = ?',
          [companyId, code]
        );
        if (dup) throw new HttpError(409, `Department code "${code}" already exists in this company.`);

        const id = await tx.executeInsert(
          `INSERT INTO departments (
             company_id, parent_department_id, code, name, cost_center_id,
             effective_from, effective_to, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          [companyId, parentId, code, name, costCenterId, effectiveFrom, effectiveTo, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM departments WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'DEPARTMENT',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate department code.' });
      return handleRouteError(res, err, 'Failed to create department');
    }
  });

  app.put('/api/master/departments/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM departments WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Department not found.');
      assertTenantAccess(user, existing.company_id, 'department');

      const code = req.body?.code !== undefined ? normalizeCode(req.body.code) : existing.code;
      const name = req.body?.name !== undefined ? normalizeRequiredText(req.body.name, 'name') : existing.name;
      const parentId =
        req.body?.parent_department_id !== undefined
          ? req.body.parent_department_id ? Number(req.body.parent_department_id) : null
          : existing.parent_department_id;
      // A-05: linked records must belong to the same legal entity
      if (req.body?.cost_center_id !== undefined) await assertReferenceInCompany(db, 'cost_centers', req.body.cost_center_id, Number(existing.company_id), 'cost centre');
      const costCenterId =
        req.body?.cost_center_id !== undefined
          ? req.body.cost_center_id ? Number(req.body.cost_center_id) : null
          : existing.cost_center_id;
      const effectiveFrom =
        req.body?.effective_from !== undefined
          ? normalizeOptionalDate(req.body.effective_from, 'effective_from')
          : existing.effective_from;
      const effectiveTo =
        req.body?.effective_to !== undefined
          ? normalizeOptionalDate(req.body.effective_to, 'effective_to')
          : existing.effective_to;
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const updated = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const p = await tx.queryOne<any>('SELECT id, company_id FROM departments WHERE id = ?', [parentId]);
          if (!p || Number(p.company_id) !== Number(existing.company_id)) {
            throw new HttpError(400, 'Parent department must belong to the same company.');
          }
          await assertNoHierarchyCycle(tx, 'departments', 'parent_department_id', id, parentId);
        }
        await tx.execute(
          `UPDATE departments
           SET parent_department_id = ?, code = ?, name = ?, cost_center_id = ?,
               effective_from = ?, effective_to = ?, updated_at = ?
           WHERE id = ?`,
          [parentId, code, name, costCenterId, effectiveFrom, effectiveTo, new Date().toISOString(), id]
        );
        const row = await tx.queryOne<any>('SELECT * FROM departments WHERE id = ?', [id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'DEPARTMENT',
          targetId: id,
          eventType: 'MASTER_UPDATED',
          actorUserId: user.id,
          before: existing,
          after: row,
        });
        return row;
      });
      res.json(updated);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate department code.' });
      return handleRouteError(res, err, 'Failed to update department');
    }
  });

  app.delete('/api/master/departments/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM departments WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Department not found.');
      assertTenantAccess(user, existing.company_id, 'department');
      const deps = await checkMasterDependencies(db, 'departments', id);
      if (!deps.canDeactivate) {
        return res.status(409).json({ error: 'Cannot deactivate department with active dependencies.', dependencies: deps });
      }
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE departments SET is_active = 0, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'DEPARTMENT',
          targetId: id,
          eventType: 'MASTER_DEACTIVATED',
          actorUserId: user.id,
          before: existing,
        });
      });
      res.json({ success: true, id, is_active: 0 });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to deactivate department');
    }
  });

  // =========================================================================
  // 3. COST CENTRES & PROFIT CENTRES
  // =========================================================================
  app.get('/api/master/enterprise/cost-centers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const includeInactive = String(req.query.include_inactive || '') === 'true';
      let sql = `
        SELECT cc.*, c.code AS company_code, c.name AS company_name,
               s.name AS site_name, p.code AS parent_code, p.name AS parent_name,
               e.display_name AS owner_name
        FROM cost_centers cc
        JOIN companies c ON c.id = cc.company_id
        LEFT JOIN sites s ON s.id = cc.site_id
        LEFT JOIN cost_centers p ON p.id = cc.parent_cost_center_id
        LEFT JOIN employees e ON e.id = cc.owner_employee_id
        WHERE 1=1
      `;
      const params: SqlParam[] = [];
      if (scopedCompanyId !== null) {
        sql += ' AND cc.company_id = ?';
        params.push(scopedCompanyId);
      }
      if (!includeInactive) sql += ' AND cc.is_active = 1';
      sql += ' ORDER BY cc.company_id ASC, cc.code ASC';
      res.json(await db.queryAll<any>(sql, params));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch cost centres');
    }
  });

  app.post('/api/master/enterprise/cost-centers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const siteId = req.body?.site_id ? Number(req.body.site_id) : null;
      if (siteId !== null) await assertSiteBelongsToCompany(db, siteId, companyId);
      const code = normalizeCode(req.body?.code);
      const name = normalizeRequiredText(req.body?.name, 'name');
      const parentId = req.body?.parent_cost_center_id ? Number(req.body.parent_cost_center_id) : null;
      const ownerId = req.body?.owner_employee_id ? Number(req.body.owner_employee_id) : null;
      const effectiveFrom = normalizeOptionalDate(req.body?.effective_from, 'effective_from');
      const effectiveTo = normalizeOptionalDate(req.body?.effective_to, 'effective_to');
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const now = new Date().toISOString();
      const created = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const p = await tx.queryOne<any>('SELECT id, company_id FROM cost_centers WHERE id = ?', [parentId]);
          if (!p || Number(p.company_id) !== companyId) throw new HttpError(400, 'Parent cost centre must belong to the same company.');
          await assertNoHierarchyCycle(tx, 'cost_centers', 'parent_cost_center_id', null, parentId);
        }
        const dup = await tx.queryOne<{ id: number }>('SELECT id FROM cost_centers WHERE company_id = ? AND code = ?', [companyId, code]);
        if (dup) throw new HttpError(409, `Cost centre code "${code}" already exists for this company.`);

        const id = await tx.executeInsert(
          `INSERT INTO cost_centers (
             company_id, site_id, parent_cost_center_id, code, name, description, owner_employee_id,
             is_active, effective_from, effective_to, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
          [companyId, siteId, parentId, code, name, req.body?.description ?? null, ownerId, effectiveFrom, effectiveTo, now, now]
        );
        const row = await tx.queryOne<any>('SELECT * FROM cost_centers WHERE id = ?', [Number(id)]);
        await recordMasterAudit(tx, {
          companyId,
          targetType: 'COST_CENTER',
          targetId: Number(id),
          eventType: 'MASTER_CREATED',
          actorUserId: user.id,
          after: row,
        });
        return row;
      });
      res.status(201).json(created);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate cost centre code.' });
      return handleRouteError(res, err, 'Failed to create cost centre');
    }
  });

  app.put('/api/master/enterprise/cost-centers/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM cost_centers WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Cost centre not found.');
      assertTenantAccess(user, existing.company_id, 'cost centre');

      const code = req.body?.code !== undefined ? normalizeCode(req.body.code) : existing.code;
      const name = req.body?.name !== undefined ? normalizeRequiredText(req.body.name, 'name') : existing.name;
      const siteId = req.body?.site_id !== undefined ? (req.body.site_id ? Number(req.body.site_id) : null) : existing.site_id;
      if (siteId !== null) await assertSiteBelongsToCompany(db, siteId, Number(existing.company_id));
      // A-05: linked records must belong to the same legal entity
      if (req.body?.owner_employee_id !== undefined) await assertReferenceInCompany(db, 'employees', req.body.owner_employee_id, Number(existing.company_id), 'owner');
      const parentId =
        req.body?.parent_cost_center_id !== undefined
          ? req.body.parent_cost_center_id ? Number(req.body.parent_cost_center_id) : null
          : existing.parent_cost_center_id;
      const effectiveFrom =
        req.body?.effective_from !== undefined ? normalizeOptionalDate(req.body.effective_from, 'effective_from') : existing.effective_from;
      const effectiveTo =
        req.body?.effective_to !== undefined ? normalizeOptionalDate(req.body.effective_to, 'effective_to') : existing.effective_to;
      assertEffectiveDateOrder(effectiveFrom, effectiveTo);

      const updated = await db.withTransaction(async (tx) => {
        if (parentId !== null) {
          const p = await tx.queryOne<any>('SELECT id, company_id FROM cost_centers WHERE id = ?', [parentId]);
          if (!p || Number(p.company_id) !== Number(existing.company_id)) {
            throw new HttpError(400, 'Parent cost centre must belong to the same company.');
          }
          await assertNoHierarchyCycle(tx, 'cost_centers', 'parent_cost_center_id', id, parentId);
        }
        await tx.execute(
          `UPDATE cost_centers
           SET site_id = ?, parent_cost_center_id = ?, code = ?, name = ?, description = ?,
               owner_employee_id = ?, effective_from = ?, effective_to = ?, updated_at = ?
           WHERE id = ?`,
          [
            siteId,
            parentId,
            code,
            name,
            req.body?.description ?? existing.description,
            req.body?.owner_employee_id !== undefined ? (req.body.owner_employee_id ? Number(req.body.owner_employee_id) : null) : existing.owner_employee_id,
            effectiveFrom,
            effectiveTo,
            new Date().toISOString(),
            id,
          ]
        );
        const row = await tx.queryOne<any>('SELECT * FROM cost_centers WHERE id = ?', [id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'COST_CENTER',
          targetId: id,
          eventType: 'MASTER_UPDATED',
          actorUserId: user.id,
          before: existing,
          after: row,
        });
        return row;
      });
      res.json(updated);
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'Duplicate cost centre code.' });
      return handleRouteError(res, err, 'Failed to update cost centre');
    }
  });

  app.delete('/api/master/enterprise/cost-centers/:id', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = req.user!;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM cost_centers WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Cost centre not found.');
      assertTenantAccess(user, existing.company_id, 'cost centre');
      const deps = await checkMasterDependencies(db, 'cost_centers', id);
      if (!deps.canDeactivate) {
        return res.status(409).json({ error: 'Cannot deactivate cost centre while active records reference it.', dependencies: deps });
      }
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE cost_centers SET is_active = 0, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await recordMasterAudit(tx, {
          companyId: Number(existing.company_id),
          targetType: 'COST_CENTER',
          targetId: id,
          eventType: 'MASTER_DEACTIVATED',
          actorUserId: user.id,
          before: existing,
        });
      });
      res.json({ success: true, id, is_active: 0 });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to deactivate cost centre');
    }
  });
}
