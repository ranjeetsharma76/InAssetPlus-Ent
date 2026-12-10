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
} from '../authHelpers.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import { SqlParam } from '../database/types.ts';
import { assertSiteBelongsToCompany } from '../rbac/authorizationEngine.ts';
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
} from '../services/enterpriseMasterDataService.ts';

function isUniqueConstraintError(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    msg.includes('UNIQUE constraint failed') ||
    msg.includes('Cannot insert duplicate key') ||
    msg.includes('Violation of UNIQUE KEY')
  );
}

export function registerEnterpriseMasterDataRoutes(app: Express): void {
  // =========================================================================
  // 1. PHYSICAL LOCATION HIERARCHY (Building / Floor / Room / Zone / Storage)
  // =========================================================================
  app.get('/api/master/enterprise/locations', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
      const id = Number(req.params.id);
      const existing = await db.queryOne<any>('SELECT * FROM cost_centers WHERE id = ?', [id]);
      if (!existing) throw new HttpError(404, 'Cost centre not found.');
      assertTenantAccess(user, existing.company_id, 'cost centre');

      const code = req.body?.code !== undefined ? normalizeCode(req.body.code) : existing.code;
      const name = req.body?.name !== undefined ? normalizeRequiredText(req.body.name, 'name') : existing.name;
      const siteId = req.body?.site_id !== undefined ? (req.body.site_id ? Number(req.body.site_id) : null) : existing.site_id;
      if (siteId !== null) await assertSiteBelongsToCompany(db, siteId, Number(existing.company_id));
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
      const user: AuthenticatedUser = (req as any).user;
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

  app.get('/api/master/enterprise/profit-centers', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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

  app.get('/api/master/enterprise/gl-mappings', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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
      const user: AuthenticatedUser = (req as any).user;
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

  // =========================================================================
  // 9. BULK CSV EXPORT & IMPORT FOR ENTERPRISE MASTERS
  // =========================================================================
  app.get('/api/master/enterprise/:entity/export.csv', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const entity = String(req.params.entity || '').toLowerCase();
      const scopedCompanyId = resolveTenantCompanyId(user, req.query.company_id, false);
      const params: SqlParam[] = [];

      let headers: string[] = [];
      let rows: any[] = [];

      if (entity === 'cost-centers') {
        headers = ['company_id', 'site_id', 'code', 'name', 'description', 'effective_from', 'effective_to', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, site_id, code, name, description, effective_from, effective_to, is_active FROM cost_centers ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else if (entity === 'profit-centers') {
        headers = ['company_id', 'code', 'name', 'description', 'effective_from', 'effective_to', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, code, name, description, effective_from, effective_to, is_active FROM profit_centers ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else if (entity === 'locations') {
        headers = ['company_id', 'site_id', 'location_type', 'code', 'name', 'description', 'effective_from', 'effective_to', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, site_id, location_type, code, name, description, effective_from, effective_to, is_active FROM locations ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else if (entity === 'gl-accounts') {
        headers = ['company_id', 'account_code', 'account_name', 'account_type', 'currency_code', 'is_postable', 'is_active'];
        rows = await db.queryAll<any>(
          `SELECT company_id, account_code, account_name, account_type, currency_code, is_postable, is_active FROM gl_accounts ${scopedCompanyId !== null ? 'WHERE company_id = ?' : ''} ORDER BY account_code ASC`,
          scopedCompanyId !== null ? [scopedCompanyId] : params
        );
      } else {
        throw new HttpError(400, `Unsupported export entity "${entity}".`);
      }

      const csvLines = [
        headers.join(','),
        ...rows.map((r) => headers.map((h) => escapeCsvField(r[h])).join(',')),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="assetplus-${entity}.csv"`);
      res.send(csvLines.join('\n'));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export enterprise master CSV');
    }
  });

  app.post('/api/master/enterprise/:entity/import-csv', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const user: AuthenticatedUser = (req as any).user;
      const entity = String(req.params.entity || '').toLowerCase();
      const companyId = resolveTenantCompanyId(user, req.body?.company_id, true)!;
      const csvText = String(req.body?.csv || '');
      const parsedRows = parseCsvLines(csvText);
      if (parsedRows.length === 0) {
        throw new HttpError(400, 'CSV payload contains no data rows.');
      }

      const now = new Date().toISOString();
      let inserted = 0;
      const errors: Array<{ row: number; error: string }> = [];

      await db.withTransaction(async (tx) => {
        for (let i = 0; i < parsedRows.length; i++) {
          const row = parsedRows[i];
          const rowNum = i + 2;
          try {
            if (entity === 'cost-centers') {
              const code = normalizeCode(row.code);
              const name = normalizeRequiredText(row.name, 'name');
              const dup = await tx.queryOne<{ id: number }>(
                'SELECT id FROM cost_centers WHERE company_id = ? AND code = ?',
                [companyId, code]
              );
              if (dup) throw new Error(`Duplicate cost centre code "${code}"`);
              await tx.execute(
                `INSERT INTO cost_centers (company_id, code, name, description, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 1, ?, ?)`,
                [companyId, code, name, row.description || null, now, now]
              );
              inserted++;
            } else if (entity === 'profit-centers') {
              const code = normalizeCode(row.code);
              const name = normalizeRequiredText(row.name, 'name');
              const dup = await tx.queryOne<{ id: number }>(
                'SELECT id FROM profit_centers WHERE company_id = ? AND code = ?',
                [companyId, code]
              );
              if (dup) throw new Error(`Duplicate profit centre code "${code}"`);
              await tx.execute(
                `INSERT INTO profit_centers (company_id, code, name, description, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 1, ?, ?)`,
                [companyId, code, name, row.description || null, now, now]
              );
              inserted++;
            } else if (entity === 'gl-accounts') {
              const accountCode = normalizeCode(row.account_code, 'account_code');
              const accountName = normalizeRequiredText(row.account_name, 'account_name');
              const accountType = String(row.account_type || 'ASSET').toUpperCase();
              const dup = await tx.queryOne<{ id: number }>(
                'SELECT id FROM gl_accounts WHERE company_id = ? AND account_code = ?',
                [companyId, accountCode]
              );
              if (dup) throw new Error(`Duplicate GL account code "${accountCode}"`);
              await tx.execute(
                `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, currency_code, is_postable, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)`,
                [companyId, accountCode, accountName, accountType, row.currency_code || null, now, now]
              );
              inserted++;
            } else {
              throw new Error(`Unsupported bulk import entity "${entity}"`);
            }
          } catch (rowErr: any) {
            errors.push({ row: rowNum, error: rowErr?.message || 'Row validation failed' });
          }
        }
      });

      res.status(201).json({ entity, companyId, totalRows: parsedRows.length, inserted, errors });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to import enterprise master CSV');
    }
  });
}
