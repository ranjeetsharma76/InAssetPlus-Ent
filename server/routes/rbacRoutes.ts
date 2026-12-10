/**
 * AssetPlus Enterprise RBAC — Governance, Role Management, Assignments, Access Review & Workflow Delegation APIs
 * (Wave 2C / 2D / 2E)
 */

import { Express, Request, Response } from 'express';
import { AuthenticatedUser, handleRouteError, HttpError } from '../authHelpers.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import {
  assertCanGrantPermissionsToRole,
  assertCanManageRoleAssignment,
  assertNotRemovingLastGlobalAdminInTx,
  assertPermissionInScope,
  assertSiteBelongsToCompany,
  clearAuthorizationCache,
  evaluatePermission,
  getActorMaxDelegationRank,
  recordRbacAuditEvent,
  serializeAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import {
  getPermissionDefinition,
  PERMISSION_CATALOGUE,
  SENSITIVITY_RANK,
} from '../rbac/permissionCatalogue.ts';
import { bumpRbacAuthzVersionInTx } from '../rbac/rbacSeedAndMigration.ts';
import { RbacAssignmentScopeType, RbacScopeLevel } from '../rbac/types.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';

const VALID_SCOPE_LEVELS: RbacScopeLevel[] = ['GLOBAL', 'COMPANY', 'SITE', 'SELF'];
const VALID_ASSIGN_SCOPES: RbacAssignmentScopeType[] = ['GLOBAL', 'COMPANY', 'SITE'];

function isScopedAssignmentVisibleToActor(
  actor: AuthenticatedUser,
  scopeType: string | null | undefined,
  companyId: number | null | undefined,
  siteId: number | null | undefined
): boolean {
  if (actor.authz?.isGlobalAdmin) return true;
  if (!actor.authz) return false;
  if (scopeType === 'GLOBAL' || companyId === null || companyId === undefined) return false;
  const cid = Number(companyId);
  if (actor.authz.companyWideCompanyIds.has(cid)) return true;
  if (siteId !== null && siteId !== undefined) {
    return Boolean(actor.authz.companySiteMap.get(cid)?.has(Number(siteId)));
  }
  return false;
}

async function assertActorCanMutateRole(
  db: ReturnType<typeof getActiveDb>,
  actor: AuthenticatedUser,
  role: any
): Promise<void> {
  if (actor.authz?.isGlobalAdmin) return;
  if (!actor.authz) {
    throw new HttpError(403, 'Forbidden: Missing RBAC authorization context.');
  }
  if (role.scope_level === 'GLOBAL' || Number(role.is_system) === 1 || Number(role.is_protected) === 1) {
    throw new HttpError(
      403,
      `Forbidden: Only Global Administrators can modify or deactivate system, protected, or GLOBAL-scoped role '${role.name}'.`
    );
  }
  const actorMaxDelRank = getActorMaxDelegationRank(actor.authz);
  if (actorMaxDelRank < 1 || Number(role.hierarchy_rank || 0) > actorMaxDelRank) {
    throw new HttpError(
      403,
      `Forbidden: Role '${role.name}' (rank ${role.hierarchy_rank}) exceeds your maximum delegation rank (${actorMaxDelRank}).`
    );
  }
  const existingPermRows = await db.queryAll<{ code: string }>(
    `SELECT p.code
     FROM rbac_role_permissions rp
     INNER JOIN rbac_permissions p ON p.id = rp.permission_id
     WHERE rp.role_id = ?`,
    [role.id]
  );
  assertCanGrantPermissionsToRole(
    actor,
    existingPermRows.map((p) => p.code),
    role.scope_level as RbacScopeLevel,
    Number(role.hierarchy_rank || 0)
  );
  const activeScopes = await db.queryAll<{ scope_type: string; company_id: number | null; site_id: number | null }>(
    `SELECT DISTINCT scope_type, company_id, site_id
     FROM rbac_user_role_assignments
     WHERE role_id = ? AND is_active = 1 AND revoked_at IS NULL`,
    [role.id]
  );
  for (const sc of activeScopes) {
    if (
      sc.scope_type === 'GLOBAL' ||
      sc.company_id === null ||
      !actor.authz.companyWideCompanyIds.has(Number(sc.company_id))
    ) {
      throw new HttpError(
        403,
        `Forbidden: Custom role '${role.name}' has active assignments outside your authorized company scope and can only be modified or deactivated by a Global Administrator.`
      );
    }
  }
  if (activeScopes.length === 0 && role.created_by_user_id && Number(role.created_by_user_id) !== actor.id) {
    const creator = await db.queryOne<{ company_id: number | null }>(
      'SELECT company_id FROM users WHERE id = ?',
      [role.created_by_user_id]
    );
    if (!creator || creator.company_id === null || !actor.authz.companyWideCompanyIds.has(Number(creator.company_id))) {
      throw new HttpError(
        403,
        `Forbidden: Custom role '${role.name}' is managed outside your authorized company scope and can only be modified or deactivated by a Global Administrator.`
      );
    }
  }
}

export function registerRbacRoutes(app: Express) {
  // =========================================================================
  // 1. CURRENT USER EFFECTIVE AUTHORIZATION CONTEXT
  // =========================================================================
  app.get('/api/rbac/my-context', async (req: Request, res: Response) => {
    try {
      const user = (req as any).user as AuthenticatedUser;
      if (!user?.authz) {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      const db = getActiveDb();
      const summary = serializeAuthorizationContext(user.authz);

      let authorizedCompanies: Array<{ id: number; code: string; name: string }> = [];
      if (summary.isGlobalAdmin) {
        authorizedCompanies = await db.queryAll<{ id: number; code: string; name: string }>(
          'SELECT id, code, name FROM companies WHERE is_active = 1 ORDER BY id ASC'
        );
      } else if (summary.authorizedCompanyIds.length > 0) {
        const ph = summary.authorizedCompanyIds.map(() => '?').join(',');
        authorizedCompanies = await db.queryAll<{ id: number; code: string; name: string }>(
          `SELECT id, code, name FROM companies WHERE id IN (${ph}) AND is_active = 1 ORDER BY id ASC`,
          summary.authorizedCompanyIds
        );
      }

      res.json({
        ...summary,
        authorizedCompanies,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load user RBAC context');
    }
  });

  // =========================================================================
  // 2. GRANULAR PERMISSION CATALOGUE
  // =========================================================================
  app.get('/api/rbac/permissions', async (req: Request, res: Response) => {
    try {
      const user = (req as any).user as AuthenticatedUser;
      const db = getActiveDb();
      const rows = await db.queryAll<any>(
        `SELECT id, code, module, resource, action, name, description,
                sensitivity, scope_requirement, requires_maker_checker, is_system
         FROM rbac_permissions
         ORDER BY module ASC, code ASC`
      );

      const ctx = user.authz;
      const enriched = rows.map((r) => {
        const isGrantableByActor = Boolean(
          ctx?.isGlobalAdmin ||
            (ctx &&
              r.scope_requirement !== 'GLOBAL' &&
              SENSITIVITY_RANK[r.sensitivity as keyof typeof SENSITIVITY_RANK] < SENSITIVITY_RANK.CRITICAL &&
              ctx.directEffectivePermissions.has(r.code))
        );
        return {
          ...r,
          requires_maker_checker: Boolean(r.requires_maker_checker),
          is_system: Boolean(r.is_system),
          grantable_by_current_user: isGrantableByActor,
        };
      });

      res.json({
        total: enriched.length,
        catalogueTotal: PERMISSION_CATALOGUE.length,
        permissions: enriched,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch permission catalogue');
    }
  });

  // =========================================================================
  // 3. ROLE MANAGEMENT (List, Detail, Create, Edit, Clone, Deactivate/Delete)
  // =========================================================================
  app.get('/api/rbac/roles', async (req: Request, res: Response) => {
    try {
      const db = getActiveDb();
      const roles = await db.queryAll<any>(
        `SELECT r.*,
                (SELECT COUNT(*) FROM rbac_role_permissions rp WHERE rp.role_id = r.id) AS permission_count,
                (SELECT COUNT(*) FROM rbac_user_role_assignments a WHERE a.role_id = r.id AND a.is_active = 1 AND a.revoked_at IS NULL) AS active_assignment_count,
                (SELECT COUNT(DISTINCT a.user_id) FROM rbac_user_role_assignments a WHERE a.role_id = r.id AND a.is_active = 1 AND a.revoked_at IS NULL) AS assigned_user_count
         FROM rbac_roles r
         ORDER BY r.hierarchy_rank DESC, r.is_system DESC, r.name ASC`
      );

      const rpRows = await db.queryAll<{ role_id: number; code: string }>(
        `SELECT rp.role_id, p.code
         FROM rbac_role_permissions rp
         INNER JOIN rbac_permissions p ON p.id = rp.permission_id`
      );
      const permsByRole = new Map<number, string[]>();
      for (const row of rpRows) {
        const rid = Number(row.role_id);
        if (!permsByRole.has(rid)) permsByRole.set(rid, []);
        permsByRole.get(rid)!.push(row.code);
      }

      res.json(
        roles.map((r) => ({
          ...r,
          is_system: Boolean(r.is_system),
          is_protected: Boolean(r.is_protected),
          is_active: Boolean(r.is_active),
          permissions: (permsByRole.get(Number(r.id)) || []).sort(),
        }))
      );
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch RBAC roles');
    }
  });

  app.get('/api/rbac/roles/:id', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const roleId = Number(req.params.id);
      if (!Number.isInteger(roleId) || roleId <= 0) {
        return res.status(400).json({ error: 'Invalid role ID' });
      }
      const db = getActiveDb();
      const role = await db.queryOne<any>('SELECT * FROM rbac_roles WHERE id = ?', [roleId]);
      if (!role) return res.status(404).json({ error: 'Role not found' });

      const permissions = await db.queryAll<any>(
        `SELECT p.id, p.code, p.module, p.resource, p.action, p.name, p.sensitivity, p.requires_maker_checker
         FROM rbac_role_permissions rp
         INNER JOIN rbac_permissions p ON p.id = rp.permission_id
         WHERE rp.role_id = ?
         ORDER BY p.module ASC, p.code ASC`,
        [roleId]
      );

      const rawAssignedUsers = await db.queryAll<any>(
        `SELECT a.id AS assignment_id, a.user_id, u.username, u.display_name, u.email, u.is_active AS user_active,
                a.scope_type, a.company_id, c.code AS company_code, c.name AS company_name,
                a.site_id, s.code AS site_code, s.name AS site_name,
                a.is_active, a.effective_from, a.effective_until, a.created_at,
                EXISTS (
                  SELECT 1 FROM rbac_user_role_assignments ga
                  INNER JOIN rbac_roles gr ON gr.id = ga.role_id
                  WHERE ga.user_id = a.user_id AND ga.is_active = 1 AND ga.revoked_at IS NULL AND gr.code = 'GLOBAL_ADMIN'
                ) AS target_is_global_admin
         FROM rbac_user_role_assignments a
         INNER JOIN users u ON u.id = a.user_id
         LEFT JOIN companies c ON c.id = a.company_id
         LEFT JOIN sites s ON s.id = a.site_id
         WHERE a.role_id = ?
         ORDER BY a.is_active DESC, u.display_name ASC`,
        [roleId]
      );

      const assignedUsers = (
        actor.authz?.isGlobalAdmin
          ? rawAssignedUsers
          : rawAssignedUsers.filter(
              (a) =>
                !Number(a.target_is_global_admin) &&
                isScopedAssignmentVisibleToActor(actor, a.scope_type, a.company_id, a.site_id)
            )
      ).map(({ target_is_global_admin: _ignore, ...rest }) => rest);

      res.json({
        ...role,
        is_system: Boolean(role.is_system),
        is_protected: Boolean(role.is_protected),
        is_active: Boolean(role.is_active),
        permissions: permissions.map((p) => p.code),
        permissionDetails: permissions,
        assignedUsers,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch role details');
    }
  });

  app.post('/api/rbac/roles', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const { code, name, description, scope_level = 'COMPANY', permissions = [], hierarchy_rank } = req.body || {};

      const cleanCode = String(code || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, '_');
      const cleanName = String(name || '').trim();
      if (!cleanCode || cleanCode.length < 3 || !cleanName) {
        return res.status(400).json({ error: 'Valid role code (min 3 chars) and name are required.' });
      }
      if (!VALID_SCOPE_LEVELS.includes(scope_level)) {
        return res.status(400).json({ error: `Invalid scope_level '${scope_level}'.` });
      }
      if (!Array.isArray(permissions)) {
        return res.status(400).json({ error: 'permissions must be an array of permission codes.' });
      }
      const uniquePerms = Array.from(new Set(permissions.map((p: any) => String(p).trim()).filter(Boolean)));
      const actorMaxDelRank = getActorMaxDelegationRank(actor.authz);
      if (!actor.authz?.isGlobalAdmin && actorMaxDelRank < 1) {
        return res.status(403).json({
          error: 'Forbidden: Your current roles do not carry role-delegation authority to create custom roles.',
        });
      }
      const parsedRequestedRank =
        hierarchy_rank !== undefined && hierarchy_rank !== null && String(hierarchy_rank).trim() !== ''
          ? Number(hierarchy_rank)
          : undefined;
      if (parsedRequestedRank !== undefined && (!Number.isFinite(parsedRequestedRank) || parsedRequestedRank < 1 || parsedRequestedRank > 100)) {
        return res.status(400).json({ error: 'hierarchy_rank must be a number between 1 and 100.' });
      }
      const effectiveRequestedRank =
        parsedRequestedRank !== undefined
          ? parsedRequestedRank
          : actor.authz?.isGlobalAdmin
            ? 40
            : Math.min(30, actorMaxDelRank);
      assertCanGrantPermissionsToRole(actor, uniquePerms, scope_level, effectiveRequestedRank);

      const rank = actor.authz?.isGlobalAdmin
        ? Math.min(Math.max(effectiveRequestedRank, 1), 95)
        : Math.min(Math.max(effectiveRequestedRank, 1), actorMaxDelRank);

      const db = getActiveDb();
      const now = new Date().toISOString();

      const createdRoleId = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>(
          'SELECT id FROM rbac_roles WHERE code = ?',
          [cleanCode]
        );
        if (dup) {
          throw new HttpError(409, `Role code '${cleanCode}' already exists.`);
        }

        const roleId = Number(
          await tx.executeInsert(
            `INSERT INTO rbac_roles (
               code, name, description, scope_level, is_system, is_protected,
               is_active, hierarchy_rank, max_delegation_rank, created_by_user_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 0, 0, 1, ?, 0, ?, ?, ?)`,
            [cleanCode, cleanName, description || null, scope_level, rank, actor.id, now, now]
          )
        );

        if (uniquePerms.length > 0) {
          const ph = uniquePerms.map(() => '?').join(',');
          const permRows = await tx.queryAll<{ id: number; code: string }>(
            `SELECT id, code FROM rbac_permissions WHERE code IN (${ph})`,
            uniquePerms
          );
          for (const pRow of permRows) {
            await tx.execute(
              `INSERT INTO rbac_role_permissions (role_id, permission_id, granted_by_user_id, granted_at)
               VALUES (?, ?, ?, ?)`,
              [roleId, pRow.id, actor.id, now]
            );
          }
        }

        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'ROLE_CREATED',
          actorUserId: actor.id,
          targetRoleId: roleId,
          decision: 'CHANGE',
          reason: `Created custom role '${cleanName}' (${cleanCode}, scope=${scope_level}) with ${uniquePerms.length} permission(s).`,
          metadata: { code: cleanCode, scope_level, permissionCount: uniquePerms.length },
          ipAddress: req.ip || null,
        });
        return roleId;
      });

      clearAuthorizationCache();
      res.status(201).json({
        id: createdRoleId,
        code: cleanCode,
        name: cleanName,
        scope_level,
        permissions: uniquePerms,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create custom role');
    }
  });

  app.post('/api/rbac/roles/:id/clone', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const sourceRoleId = Number(req.params.id);
      const { code, name, description } = req.body || {};
      if (!Number.isInteger(sourceRoleId) || sourceRoleId <= 0) {
        return res.status(400).json({ error: 'Invalid source role ID' });
      }
      const db = getActiveDb();
      const source = await db.queryOne<any>('SELECT * FROM rbac_roles WHERE id = ?', [sourceRoleId]);
      if (!source) return res.status(404).json({ error: 'Source role template not found.' });

      if (!actor.authz?.isGlobalAdmin && (source.scope_level === 'GLOBAL' || source.code === 'GLOBAL_ADMIN')) {
        return res.status(403).json({
          error: 'Forbidden: Only Global Administrators can clone GLOBAL system roles.',
        });
      }

      const sourcePerms = await db.queryAll<{ code: string }>(
        `SELECT p.code FROM rbac_role_permissions rp
         INNER JOIN rbac_permissions p ON p.id = rp.permission_id
         WHERE rp.role_id = ?`,
        [sourceRoleId]
      );
      const permCodes = sourcePerms.map((p) => p.code);
      const targetScope: RbacScopeLevel = source.scope_level === 'GLOBAL' ? 'COMPANY' : source.scope_level;

      // Filter or enforce delegation ceiling and rank ceiling on cloned role
      const actorMaxDelRank = getActorMaxDelegationRank(actor.authz);
      if (!actor.authz?.isGlobalAdmin && (actorMaxDelRank < 1 || Number(source.hierarchy_rank || 0) > actorMaxDelRank)) {
        return res.status(403).json({
          error: `Forbidden: Source role '${source.name}' (rank ${source.hierarchy_rank}) exceeds your maximum delegation rank (${actorMaxDelRank}).`,
        });
      }
      const clonedRank = actor.authz?.isGlobalAdmin
        ? Math.min(Math.max(Number(source.hierarchy_rank || 40), 1), 95)
        : Math.min(Math.max(Number(source.hierarchy_rank || 30), 1), actorMaxDelRank);
      assertCanGrantPermissionsToRole(actor, permCodes, targetScope, clonedRank);

      const cleanCode = String(code || `${source.code}_CUSTOM_${Date.now().toString().slice(-4)}`)
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, '_');
      const cleanName = String(name || `${source.name} (Custom)`).trim();
      const now = new Date().toISOString();

      const newRoleId = await db.withTransaction(async (tx) => {
        const dup = await tx.queryOne<{ id: number }>('SELECT id FROM rbac_roles WHERE code = ?', [cleanCode]);
        if (dup) throw new HttpError(409, `Role code '${cleanCode}' already exists.`);

        const id = Number(
          await tx.executeInsert(
            `INSERT INTO rbac_roles (
               code, name, description, scope_level, is_system, is_protected,
               is_active, hierarchy_rank, max_delegation_rank, created_by_user_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 0, 0, 1, ?, 0, ?, ?, ?)`,
            [
              cleanCode,
              cleanName,
              description || `Cloned from ${source.name}`,
              targetScope,
              clonedRank,
              actor.id,
              now,
              now,
            ]
          )
        );
        if (permCodes.length > 0) {
          const ph = permCodes.map(() => '?').join(',');
          const permRows = await tx.queryAll<{ id: number }>(
            `SELECT id FROM rbac_permissions WHERE code IN (${ph})`,
            permCodes
          );
          for (const pr of permRows) {
            await tx.execute(
              `INSERT INTO rbac_role_permissions (role_id, permission_id, granted_by_user_id, granted_at)
               VALUES (?, ?, ?, ?)`,
              [id, pr.id, actor.id, now]
            );
          }
        }
        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'ROLE_CLONED',
          actorUserId: actor.id,
          targetRoleId: id,
          decision: 'CHANGE',
          reason: `Cloned role '${source.code}' -> '${cleanCode}' (${permCodes.length} permissions).`,
          ipAddress: req.ip || null,
        });
        return id;
      });

      clearAuthorizationCache();
      res.status(201).json({ id: newRoleId, code: cleanCode, name: cleanName, scope_level: targetScope, permissions: permCodes });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to clone role');
    }
  });

  app.put('/api/rbac/roles/:id', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const roleId = Number(req.params.id);
      if (!Number.isInteger(roleId) || roleId <= 0) {
        return res.status(400).json({ error: 'Invalid role ID' });
      }
      const { name, description, is_active, permissions } = req.body || {};

      const db = getActiveDb();
      const role = await db.queryOne<any>('SELECT * FROM rbac_roles WHERE id = ?', [roleId]);
      if (!role) return res.status(404).json({ error: 'Role not found' });

      await assertActorCanMutateRole(db, actor, role);

      // Protect system-critical roles from unsafe modification
      if (Number(role.is_protected) === 1) {
        if (!actor.authz?.isGlobalAdmin) {
          return res.status(403).json({
            error: `Forbidden: Protected system role '${role.name}' cannot be modified by delegated administrators.`,
          });
        }
        if (role.code === 'GLOBAL_ADMIN' && is_active !== undefined && !is_active) {
          return res.status(400).json({
            error: 'Global Administrator role cannot be deactivated.',
          });
        }
        if (role.code === 'GLOBAL_ADMIN' && Array.isArray(permissions)) {
          const criticalRequired = ['roles.read', 'roles.assign', 'roles.revoke', 'users.read', 'users.update', 'platform.settings.read'];
          for (const reqP of criticalRequired) {
            if (!permissions.includes(reqP)) {
              return res.status(400).json({
                error: `Protected Global Administrator role must retain critical governance permission '${reqP}'.`,
              });
            }
          }
        }
      }

      if (Array.isArray(permissions)) {
        const uniquePerms = Array.from(new Set(permissions.map((p: any) => String(p).trim()).filter(Boolean)));
        assertCanGrantPermissionsToRole(
          actor,
          uniquePerms,
          role.scope_level as RbacScopeLevel,
          Number(role.hierarchy_rank || 0)
        );
      }

      const now = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE rbac_roles
           SET name = COALESCE(?, name),
               description = COALESCE(?, description),
               is_active = COALESCE(?, is_active),
               updated_at = ?
           WHERE id = ?`,
          [
            name ? String(name).trim() : null,
            description !== undefined ? description : null,
            is_active !== undefined ? (is_active ? 1 : 0) : null,
            now,
            roleId,
          ]
        );

        if (Array.isArray(permissions)) {
          const uniquePerms = Array.from(new Set(permissions.map((p: any) => String(p).trim()).filter(Boolean)));
          await tx.execute('DELETE FROM rbac_role_permissions WHERE role_id = ?', [roleId]);
          if (uniquePerms.length > 0) {
            const ph = uniquePerms.map(() => '?').join(',');
            const permRows = await tx.queryAll<{ id: number }>(
              `SELECT id FROM rbac_permissions WHERE code IN (${ph})`,
              uniquePerms
            );
            for (const pRow of permRows) {
              await tx.execute(
                `INSERT INTO rbac_role_permissions (role_id, permission_id, granted_by_user_id, granted_at)
                 VALUES (?, ?, ?, ?)`,
                [roleId, pRow.id, actor.id, now]
              );
            }
          }
        }

        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'ROLE_UPDATED',
          actorUserId: actor.id,
          targetRoleId: roleId,
          decision: 'CHANGE',
          reason: `Updated role '${role.code}' (active=${is_active !== undefined ? Boolean(is_active) : Boolean(role.is_active)}, permissionsUpdated=${Array.isArray(permissions)}).`,
          ipAddress: req.ip || null,
        });
      });

      clearAuthorizationCache();
      res.json({ success: true, roleId });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update role');
    }
  });

  app.delete('/api/rbac/roles/:id', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const roleId = Number(req.params.id);
      if (!Number.isInteger(roleId) || roleId <= 0) {
        return res.status(400).json({ error: 'Invalid role ID' });
      }
      const db = getActiveDb();
      const role = await db.queryOne<any>('SELECT * FROM rbac_roles WHERE id = ?', [roleId]);
      if (!role) return res.status(404).json({ error: 'Role not found' });

      if (Number(role.is_system) === 1 || Number(role.is_protected) === 1) {
        return res.status(400).json({
          error: `System role '${role.name}' cannot be deleted. Deactivate only non-protected custom roles.`,
        });
      }

      await assertActorCanMutateRole(db, actor, role);

      const activeAssignments = await db.queryOne<{ c: number }>(
        'SELECT COUNT(*) AS c FROM rbac_user_role_assignments WHERE role_id = ? AND is_active = 1 AND revoked_at IS NULL',
        [roleId]
      );
      if (Number(activeAssignments?.c || 0) > 0) {
        return res.status(409).json({
          error: `Role '${role.name}' has ${activeAssignments?.c} active user assignment(s). Revoke them before deleting or deactivate the role instead.`,
        });
      }

      const now = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        await tx.execute('UPDATE rbac_roles SET is_active = 0, updated_at = ? WHERE id = ?', [now, roleId]);
        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'ROLE_DEACTIVATED',
          actorUserId: actor.id,
          targetRoleId: roleId,
          decision: 'CHANGE',
          reason: `Deactivated custom role '${role.code}'.`,
          ipAddress: req.ip || null,
        });
      });

      clearAuthorizationCache();
      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete/deactivate role');
    }
  });

  // =========================================================================
  // 4. USER ROLE ASSIGNMENTS (Scoped Multi-Role Assignment & Revocation)
  // =========================================================================
  app.get('/api/rbac/users/:userId/assignments', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const targetUserId = Number(req.params.userId);
      if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({ error: 'Invalid user ID' });
      }
      const db = getActiveDb();
      const targetUser = await db.queryOne<any>(
        `SELECT id, username, display_name, email, company_id, employee_id, is_active
         FROM users WHERE id = ?`,
        [targetUserId]
      );
      if (!targetUser) return res.status(404).json({ error: 'User not found' });

      const assignments = await db.queryAll<any>(
        `SELECT a.*, r.code AS role_code, r.name AS role_name, r.scope_level, r.hierarchy_rank,
                c.code AS company_code, c.name AS company_name,
                s.code AS site_code, s.name AS site_name,
                u_by.display_name AS assigned_by_name,
                u_rev.display_name AS revoked_by_name
         FROM rbac_user_role_assignments a
         INNER JOIN rbac_roles r ON r.id = a.role_id
         LEFT JOIN companies c ON c.id = a.company_id
         LEFT JOIN sites s ON s.id = a.site_id
         LEFT JOIN users u_by ON u_by.id = a.assigned_by_user_id
         LEFT JOIN users u_rev ON u_rev.id = a.revoked_by_user_id
         WHERE a.user_id = ?
         ORDER BY a.is_active DESC, a.created_at DESC`,
        [targetUserId]
      );

      // Scoped administrator isolation: protect Global Admins, GLOBAL-scoped users, unassigned identities, and cross-company history
      let visibleAssignments = assignments;
      let history: any[] = [];

      if (!actor.authz?.isGlobalAdmin) {
        const hasGlobalPrivilege = assignments.some(
          (a) => Number(a.is_active) === 1 && !a.revoked_at && (a.role_code === 'GLOBAL_ADMIN' || a.scope_type === 'GLOBAL')
        );
        if (hasGlobalPrivilege) {
          return res.status(403).json({
            error: 'Forbidden: Only Global Administrators can inspect Global Administrator or GLOBAL-scoped role assignments.',
          });
        }

        const isUnassigned =
          targetUser.company_id === null &&
          assignments.every((a) => !a.company_id || Number(a.is_active) !== 1 || Boolean(a.revoked_at));
        if (isUnassigned) {
          return res.status(403).json({
            error: 'Forbidden: Unassigned global identities can only be inspected by a Global Administrator.',
          });
        }

        visibleAssignments = assignments.filter((a) =>
          isScopedAssignmentVisibleToActor(actor, a.scope_type, a.company_id, a.site_id)
        );
        const actorCompanies = actor.authz?.authorizedCompanyIds || new Set<number>();
        const userInScope =
          (targetUser.company_id !== null && actorCompanies.has(Number(targetUser.company_id))) ||
          visibleAssignments.length > 0;
        if (!userInScope) {
          return res.status(403).json({
            error: 'Forbidden: Target user is outside your delegated company/site scope.',
          });
        }

        const scopeClauses: string[] = [];
        const scopeParams: any[] = [targetUserId];
        const cwIds = Array.from(actor.authz?.companyWideCompanyIds || []);
        if (cwIds.length > 0) {
          scopeClauses.push(`e.company_id IN (${cwIds.map(() => '?').join(',')})`);
          scopeParams.push(...cwIds);
        }
        if (actor.authz?.companySiteMap) {
          for (const [cid, sids] of actor.authz.companySiteMap.entries()) {
            if (actor.authz.companyWideCompanyIds.has(cid)) continue;
            const siteList = Array.from(sids);
            if (siteList.length > 0) {
              scopeClauses.push(`(e.company_id = ? AND e.site_id IN (${siteList.map(() => '?').join(',')}))`);
              scopeParams.push(cid, ...siteList);
            }
          }
        }
        if (scopeClauses.length > 0) {
          history = await db.queryAll<any>(
            `SELECT e.*, u.display_name AS actor_name, r.name AS role_name
             FROM rbac_audit_events e
             LEFT JOIN users u ON u.id = e.actor_user_id
             LEFT JOIN rbac_roles r ON r.id = e.target_role_id
             WHERE e.target_user_id = ? AND (${scopeClauses.join(' OR ')})
             ORDER BY e.occurred_at DESC
             LIMIT 50`,
            scopeParams
          );
        }
      } else {
        history = await db.queryAll<any>(
          `SELECT e.*, u.display_name AS actor_name, r.name AS role_name
           FROM rbac_audit_events e
           LEFT JOIN users u ON u.id = e.actor_user_id
           LEFT JOIN rbac_roles r ON r.id = e.target_role_id
           WHERE e.target_user_id = ?
           ORDER BY e.occurred_at DESC
           LIMIT 50`,
          [targetUserId]
        );
      }

      res.json({
        user: targetUser,
        assignments: visibleAssignments.map((a) => ({ ...a, is_active: Boolean(a.is_active) })),
        history,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch user role assignments');
    }
  });

  app.post('/api/rbac/assignments', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const {
        user_id,
        role_id,
        role_code,
        scope_type,
        company_id = null,
        site_id = null,
        effective_from = null,
        effective_until = null,
        reason = 'Role assigned via Enterprise RBAC',
      } = req.body || {};

      const targetUserId = Number(user_id);
      if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({ error: 'Valid user_id is required.' });
      }
      if (!VALID_ASSIGN_SCOPES.includes(scope_type)) {
        return res.status(400).json({ error: `scope_type must be GLOBAL, COMPANY, or SITE.` });
      }

      const db = getActiveDb();
      let resolvedRoleId = role_id ? Number(role_id) : 0;
      if (!resolvedRoleId && role_code) {
        const r = await db.queryOne<{ id: number }>(
          'SELECT id FROM rbac_roles WHERE code = ?',
          [String(role_code).trim().toUpperCase()]
        );
        if (r) resolvedRoleId = Number(r.id);
      }
      if (!Number.isInteger(resolvedRoleId) || resolvedRoleId <= 0) {
        return res.status(400).json({ error: 'Valid role_id or role_code is required.' });
      }

      const compId = scope_type === 'GLOBAL' ? null : (company_id ? Number(company_id) : null);
      const sId = scope_type === 'SITE' ? (site_id ? Number(site_id) : null) : null;

      if (effective_from && effective_until && Date.parse(effective_until) <= Date.parse(effective_from)) {
        return res.status(400).json({ error: 'effective_until must be later than effective_from.' });
      }

      const targetUser = await db.queryOne<{ id: number; username: string; is_active: number }>(
        'SELECT id, username, is_active FROM users WHERE id = ?',
        [targetUserId]
      );
      if (!targetUser) return res.status(404).json({ error: 'Target user not found.' });

      await assertCanManageRoleAssignment(db, {
        actor,
        targetUserId,
        targetRoleId: resolvedRoleId,
        scopeType: scope_type,
        companyId: compId,
        siteId: sId,
        operation: 'ASSIGN',
      });

      const now = new Date().toISOString();
      const assignmentId = await db.withTransaction(async (tx) => {
        const existing = await tx.queryOne<{ id: number }>(
          `SELECT id FROM rbac_user_role_assignments
           WHERE user_id = ? AND role_id = ? AND scope_type = ?
             AND ((company_id IS NULL AND ? IS NULL) OR company_id = ?)
             AND ((site_id IS NULL AND ? IS NULL) OR site_id = ?)
             AND is_active = 1 AND revoked_at IS NULL`,
          [targetUserId, resolvedRoleId, scope_type, compId, compId, sId, sId]
        );
        if (existing) {
          throw new HttpError(409, 'User already holds this exact active role assignment in the specified scope.');
        }

        const newId = Number(
          await tx.executeInsert(
            `INSERT INTO rbac_user_role_assignments (
               user_id, role_id, scope_type, company_id, site_id, is_active,
               effective_from, effective_until, assigned_by_user_id, assignment_reason,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
            [
              targetUserId,
              resolvedRoleId,
              scope_type,
              compId,
              sId,
              effective_from || null,
              effective_until || null,
              actor.id,
              String(reason || '').trim() || 'Role assigned',
              now,
              now,
            ]
          )
        );

        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'ROLE_ASSIGNED',
          actorUserId: actor.id,
          targetUserId,
          targetRoleId: resolvedRoleId,
          companyId: compId,
          siteId: sId,
          decision: 'CHANGE',
          reason: `Assigned role #${resolvedRoleId} (${scope_type}) to '${targetUser.username}': ${reason}`,
          ipAddress: req.ip || null,
        });
        await appendAuditLog(tx, {
          companyId: compId,
          siteId: sId,
          targetType: 'USER',
          targetId: targetUserId,
          eventType: 'RBAC_ROLE_ASSIGNED',
          actorUserId: actor.id,
          occurredAt: now,
          reason: `Assigned RBAC role #${resolvedRoleId} (${scope_type}) to '${targetUser.username}'`,
        });
        return newId;
      });

      clearAuthorizationCache();
      res.status(201).json({ id: assignmentId, success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to assign role');
    }
  });

  app.post('/api/rbac/assignments/:id/revoke', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const assignmentId = Number(req.params.id);
      if (!Number.isInteger(assignmentId) || assignmentId <= 0) {
        return res.status(400).json({ error: 'Invalid assignment ID' });
      }
      const reason = String(req.body?.reason || 'Revoked via Enterprise RBAC governance').trim();

      const db = getActiveDb();
      const assignment = await db.queryOne<any>(
        `SELECT a.*, r.code AS role_code, u.username
         FROM rbac_user_role_assignments a
         INNER JOIN rbac_roles r ON r.id = a.role_id
         INNER JOIN users u ON u.id = a.user_id
         WHERE a.id = ?`,
        [assignmentId]
      );
      if (!assignment) return res.status(404).json({ error: 'Role assignment not found.' });
      if (!assignment.is_active || assignment.revoked_at) {
        return res.status(400).json({ error: 'Role assignment is already inactive/revoked.' });
      }

      await assertCanManageRoleAssignment(db, {
        actor,
        targetUserId: Number(assignment.user_id),
        targetRoleId: Number(assignment.role_id),
        scopeType: assignment.scope_type,
        companyId: assignment.company_id !== null ? Number(assignment.company_id) : null,
        siteId: assignment.site_id !== null ? Number(assignment.site_id) : null,
        operation: 'REVOKE',
      });

      const now = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        if (assignment.role_code === 'GLOBAL_ADMIN' && assignment.scope_type === 'GLOBAL') {
          await assertNotRemovingLastGlobalAdminInTx(tx, { excludingAssignmentId: assignmentId });
        }

        await tx.execute(
          `UPDATE rbac_user_role_assignments
           SET is_active = 0, revoked_by_user_id = ?, revoked_at = ?, revocation_reason = ?, updated_at = ?
           WHERE id = ?`,
          [actor.id, now, reason, now, assignmentId]
        );
        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'ROLE_REVOKED',
          actorUserId: actor.id,
          targetUserId: Number(assignment.user_id),
          targetRoleId: Number(assignment.role_id),
          companyId: assignment.company_id !== null ? Number(assignment.company_id) : null,
          siteId: assignment.site_id !== null ? Number(assignment.site_id) : null,
          decision: 'CHANGE',
          reason: `Revoked role '${assignment.role_code}' (${assignment.scope_type}) from '${assignment.username}': ${reason}`,
          ipAddress: req.ip || null,
        });
        await appendAuditLog(tx, {
          companyId: assignment.company_id !== null && assignment.company_id !== undefined ? Number(assignment.company_id) : null,
          siteId: assignment.site_id !== null && assignment.site_id !== undefined ? Number(assignment.site_id) : null,
          targetType: 'USER',
          targetId: Number(assignment.user_id),
          eventType: 'RBAC_ROLE_REVOKED',
          actorUserId: actor.id,
          occurredAt: now,
          reason: `Revoked RBAC role '${assignment.role_code}' from '${assignment.username}': ${reason}`,
        });
      });

      clearAuthorizationCache();
      res.json({ success: true, assignmentId, revokedAt: now });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to revoke role assignment');
    }
  });

  // =========================================================================
  // 5. ACCESS REVIEW DASHBOARD (Users, Roles, Companies, Sites, Privileged, Anomalies)
  // =========================================================================
  app.get('/api/rbac/access-review', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const db = getActiveDb();
      const nowIso = new Date().toISOString();

      const allAssignments = await db.queryAll<any>(
        `SELECT a.id, a.user_id, u.username, u.display_name, u.email, u.is_active AS user_active,
                a.role_id, r.code AS role_code, r.name AS role_name, r.hierarchy_rank, r.is_protected, r.is_active AS role_active,
                a.scope_type, a.company_id, c.code AS company_code, c.name AS company_name,
                a.site_id, s.code AS site_code, s.name AS site_name,
                a.is_active, a.effective_from, a.effective_until, a.revoked_at, a.created_at
         FROM rbac_user_role_assignments a
         INNER JOIN users u ON u.id = a.user_id
         INNER JOIN rbac_roles r ON r.id = a.role_id
         LEFT JOIN companies c ON c.id = a.company_id
         LEFT JOIN sites s ON s.id = a.site_id
         ORDER BY r.hierarchy_rank DESC, u.username ASC`
      );

      const isGlobal = Boolean(actor.authz?.isGlobalAdmin);

      const scopedAssignments = isGlobal
        ? allAssignments
        : allAssignments.filter((a) =>
            isScopedAssignmentVisibleToActor(actor, a.scope_type, a.company_id, a.site_id)
          );

      const privileged = scopedAssignments.filter(
        (a) =>
          Number(a.is_active) === 1 &&
          !a.revoked_at &&
          (a.scope_type === 'GLOBAL' || Number(a.hierarchy_rank) >= 65 || Number(a.is_protected) === 1)
      );

      const invalidOrInactive = scopedAssignments.filter((a) => {
        const expired = Boolean(a.effective_until && a.effective_until < nowIso);
        return (
          Number(a.is_active) === 0 ||
          Boolean(a.revoked_at) ||
          Number(a.user_active) === 0 ||
          Number(a.role_active) === 0 ||
          expired
        );
      });

      const usersWithoutActiveRoles = await db.queryAll<any>(
        `SELECT u.id, u.username, u.display_name, u.company_id, u.is_active
         FROM users u
         WHERE NOT EXISTS (
           SELECT 1 FROM rbac_user_role_assignments a
           WHERE a.user_id = u.id AND a.is_active = 1 AND a.revoked_at IS NULL
         )`
      );
      const scopedUnassigned = isGlobal
        ? usersWithoutActiveRoles
        : usersWithoutActiveRoles.filter(
            (u) => u.company_id !== null && Boolean(actor.authz?.companyWideCompanyIds.has(Number(u.company_id)))
          );

      res.json({
        generatedAt: nowIso,
        summary: {
          totalAssignments: scopedAssignments.length,
          activeAssignments: scopedAssignments.filter((a) => Number(a.is_active) === 1 && !a.revoked_at).length,
          privilegedAssignments: privileged.length,
          invalidOrInactiveAssignments: invalidOrInactive.length,
          usersWithoutActiveRoles: scopedUnassigned.length,
        },
        assignments: scopedAssignments.map((a) => ({
          ...a,
          is_active: Boolean(a.is_active),
          user_active: Boolean(a.user_active),
          role_active: Boolean(a.role_active),
          is_protected: Boolean(a.is_protected),
          is_expired: Boolean(a.effective_until && a.effective_until < nowIso),
        })),
        privilegedAssignments: privileged,
        invalidOrInactiveAssignments: invalidOrInactive,
        usersWithoutActiveRoles: scopedUnassigned,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to generate access review');
    }
  });

  // =========================================================================
  // 6. RBAC AUDIT EVENTS
  // =========================================================================
  app.get('/api/rbac/audit-events', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const db = getActiveDb();
      const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
      const isGlobal = Boolean(actor.authz?.isGlobalAdmin);

      let whereSql = '';
      const params: any[] = [];
      if (!isGlobal) {
        const scopeClauses: string[] = [];
        const cwIds = Array.from(actor.authz?.companyWideCompanyIds || []);
        if (cwIds.length > 0) {
          scopeClauses.push(`e.company_id IN (${cwIds.map(() => '?').join(',')})`);
          params.push(...cwIds);
        }
        if (actor.authz?.companySiteMap) {
          for (const [cid, sids] of actor.authz.companySiteMap.entries()) {
            if (actor.authz.companyWideCompanyIds.has(cid)) continue;
            const siteList = Array.from(sids);
            if (siteList.length > 0) {
              scopeClauses.push(`(e.company_id = ? AND e.site_id IN (${siteList.map(() => '?').join(',')}))`);
              params.push(cid, ...siteList);
            }
          }
        }
        if (scopeClauses.length === 0) {
          return res.json([]);
        }
        whereSql = `WHERE e.company_id IS NOT NULL AND (${scopeClauses.join(' OR ')})`;
      }

      const rows = await db.queryAll<any>(
        `SELECT e.*,
                ua.username AS actor_username, ua.display_name AS actor_name,
                ut.username AS target_username, ut.display_name AS target_user_name,
                r.code AS role_code, r.name AS role_name,
                c.code AS company_code, c.name AS company_name
         FROM rbac_audit_events e
         LEFT JOIN users ua ON ua.id = e.actor_user_id
         LEFT JOIN users ut ON ut.id = e.target_user_id
         LEFT JOIN rbac_roles r ON r.id = e.target_role_id
         LEFT JOIN companies c ON c.id = e.company_id
         ${whereSql}
         ORDER BY e.id DESC
         LIMIT ?`,
        [...params, limit]
      );

      res.json(rows);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch RBAC audit events');
    }
  });

  // =========================================================================
  // 7. WAVE 2D: TIME-LIMITED, SCOPE-LIMITED WORKFLOW DELEGATIONS
  // =========================================================================
  app.get('/api/rbac/workflow-delegations', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const db = getActiveDb();
      const rows = await db.queryAll<any>(
        `SELECT d.*,
                u1.username AS delegator_username, u1.display_name AS delegator_name,
                u2.username AS delegate_username, u2.display_name AS delegate_name,
                c.code AS company_code, c.name AS company_name,
                s.code AS site_code, s.name AS site_name
         FROM rbac_workflow_delegations d
         INNER JOIN users u1 ON u1.id = d.delegator_user_id
         INNER JOIN users u2 ON u2.id = d.delegate_user_id
         INNER JOIN companies c ON c.id = d.company_id
         LEFT JOIN sites s ON s.id = d.site_id
         ORDER BY d.created_at DESC`
      );

      const isGlobal = Boolean(actor.authz?.isGlobalAdmin);
      const allowedCompanies = actor.authz?.authorizedCompanyIds || new Set<number>();
      const filtered = isGlobal
        ? rows
        : rows.filter(
            (r) =>
              Number(r.delegator_user_id) === actor.id ||
              Number(r.delegate_user_id) === actor.id ||
              allowedCompanies.has(Number(r.company_id))
          );

      res.json(filtered.map((r) => ({ ...r, is_active: Boolean(r.is_active) })));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list workflow delegations');
    }
  });

  app.post('/api/rbac/workflow-delegations', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const {
        delegate_user_id,
        permission_code,
        scope_type = 'COMPANY',
        company_id,
        site_id = null,
        valid_from,
        valid_until,
        reason,
      } = req.body || {};

      const delegateId = Number(delegate_user_id);
      const compId = Number(company_id);
      const sId = scope_type === 'SITE' ? Number(site_id) : null;
      const permCode = String(permission_code || '').trim();
      const cleanReason = String(reason || '').trim();

      if (!Number.isInteger(delegateId) || delegateId <= 0) {
        return res.status(400).json({ error: 'Valid delegate_user_id is required.' });
      }
      if (delegateId === actor.id) {
        return res.status(400).json({ error: 'You cannot delegate approval authority to yourself.' });
      }
      if (!Number.isInteger(compId) || compId <= 0) {
        return res.status(400).json({ error: 'Valid company_id is required for workflow delegation.' });
      }
      if (scope_type !== 'COMPANY' && scope_type !== 'SITE') {
        return res.status(400).json({ error: 'Workflow delegation scope_type must be COMPANY or SITE.' });
      }
      const permDef = getPermissionDefinition(permCode);
      if (!permDef || !permDef.requiresMakerChecker) {
        return res.status(400).json({
          error: `Permission '${permCode}' is not a delegatable workflow approval permission.`,
        });
      }
      if (!valid_from || !valid_until || Number.isNaN(Date.parse(valid_from)) || Number.isNaN(Date.parse(valid_until))) {
        return res.status(400).json({ error: 'Valid ISO timestamps valid_from and valid_until are required.' });
      }
      if (Date.parse(valid_until) <= Date.parse(valid_from)) {
        return res.status(400).json({ error: 'valid_until must be after valid_from.' });
      }
      if (cleanReason.length < 10) {
        return res.status(400).json({ error: 'A business justification reason (minimum 10 characters) is required.' });
      }

      // CRITICAL WAVE 2D RULE: Delegator MUST directly possess the exact permission in the exact scope
      // (delegated authority cannot exceed delegator's own scope and cannot be re-delegated from another delegation!)
      const directDecision = evaluatePermission(
        actor.authz,
        {
          permission: permCode,
          companyId: compId,
          siteId: sId,
          requiresCompanyWide: scope_type === 'COMPANY',
        },
        actor
      );
      if (!directDecision.allowed || directDecision.matchedScope === 'DELEGATION') {
        return res.status(403).json({
          error: `Forbidden: You cannot delegate '${permCode}' beyond your own directly held authority in company ${compId}${sId ? `, site ${sId}` : ''}.`,
        });
      }

      const db = getActiveDb();
      if (scope_type === 'SITE') {
        if (!sId) return res.status(400).json({ error: 'site_id is required for SITE-scoped delegation.' });
        await assertSiteBelongsToCompany(db, compId, sId);
      }
      const delegateUser = await db.queryOne<{ id: number; username: string; is_active: number }>(
        'SELECT id, username, is_active FROM users WHERE id = ?',
        [delegateId]
      );
      if (!delegateUser || Number(delegateUser.is_active) !== 1) {
        return res.status(404).json({ error: 'Active delegate user not found.' });
      }

      const now = new Date().toISOString();
      const delegationId = await db.withTransaction(async (tx) => {
        const id = Number(
          await tx.executeInsert(
            `INSERT INTO rbac_workflow_delegations (
               delegator_user_id, delegate_user_id, permission_code,
               scope_type, company_id, site_id, valid_from, valid_until,
               reason, is_active, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [actor.id, delegateId, permCode, scope_type, compId, sId, valid_from, valid_until, cleanReason, now]
          )
        );
        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'WORKFLOW_DELEGATION_CREATED',
          actorUserId: actor.id,
          targetUserId: delegateId,
          companyId: compId,
          siteId: sId,
          permissionCode: permCode,
          decision: 'CHANGE',
          reason: `Delegated '${permCode}' (${scope_type}, company=${compId}${sId ? `, site=${sId}` : ''}) to '${delegateUser.username}' from ${valid_from} to ${valid_until}: ${cleanReason}`,
          ipAddress: req.ip || null,
        });
        return id;
      });

      clearAuthorizationCache();
      res.status(201).json({ id: delegationId, success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create workflow delegation');
    }
  });

  app.post('/api/rbac/workflow-delegations/:id/revoke', async (req: Request, res: Response) => {
    try {
      const actor = (req as any).user as AuthenticatedUser;
      const delegationId = Number(req.params.id);
      if (!Number.isInteger(delegationId) || delegationId <= 0) {
        return res.status(400).json({ error: 'Invalid delegation ID' });
      }
      const db = getActiveDb();
      const del = await db.queryOne<any>(
        'SELECT * FROM rbac_workflow_delegations WHERE id = ?',
        [delegationId]
      );
      if (!del) return res.status(404).json({ error: 'Workflow delegation not found.' });

      if (Number(del.delegator_user_id) !== actor.id && !actor.authz?.isGlobalAdmin) {
        assertPermissionInScope(actor, 'roles.revoke', { companyId: Number(del.company_id) });
      }

      const now = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE rbac_workflow_delegations
           SET is_active = 0, revoked_by_user_id = ?, revoked_at = ?
           WHERE id = ?`,
          [actor.id, now, delegationId]
        );
        await bumpRbacAuthzVersionInTx(tx, now);
        await recordRbacAuditEvent(tx, {
          eventType: 'WORKFLOW_DELEGATION_REVOKED',
          actorUserId: actor.id,
          targetUserId: Number(del.delegate_user_id),
          companyId: Number(del.company_id),
          siteId: del.site_id !== null ? Number(del.site_id) : null,
          permissionCode: del.permission_code,
          decision: 'CHANGE',
          reason: `Revoked workflow delegation #${delegationId} (${del.permission_code}).`,
          ipAddress: req.ip || null,
        });
      });

      clearAuthorizationCache();
      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to revoke workflow delegation');
    }
  });
}
