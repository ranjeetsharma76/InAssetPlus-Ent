/**
 * AssetPlus Enterprise RBAC — Idempotent Seeder & Conservative Legacy User Migration (Wave 2A)
 *
 * Guarantees:
 *  - Idempotent across SQLite and Microsoft SQL Server via IDatabaseProvider.
 *  - Seeds all permission codes, 15 enterprise role templates, role-permission mappings,
 *    and administrative delegation rules.
 *  - Preserves administrator customizations on already-seeded roles (only seeds role_permissions
 *    when a role is newly inserted, or adds newly introduced system permissions to GLOBAL_ADMIN).
 *  - Conservatively migrates legacy `users` rows that have ZERO rows in `rbac_user_role_assignments`:
 *      * `Administrator` -> explicit `GLOBAL_ADMIN` (`scope_type='GLOBAL'`, `company_id=NULL`)
 *      * `Finance` + concrete `company_id` -> `FINANCE_MANAGER` (`scope_type='COMPANY'`)
 *      * `AssetManager` + concrete `company_id` -> `ASSET_MANAGER` (`scope_type='COMPANY'`)
 *      * `Viewer` + concrete `company_id` -> `VIEWER` (`scope_type='COMPANY'`)
 *      * Non-Administrator with `company_id IS NULL` -> NEVER granted GLOBAL scope!
 *        Only assigned `EMPLOYEE_CUSTODIAN` if linked to an employee with a valid company,
 *        otherwise left unassigned (deny-by-default).
 *  - Never alters existing user IDs, credentials, account status, or company restrictions.
 */

import { buildUpsertSql } from '../database/dialectSql.ts';
import { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { PERMISSION_CATALOGUE } from './permissionCatalogue.ts';
import { DEFAULT_DELEGATION_RULES, ENTERPRISE_ROLE_TEMPLATES } from './roleTemplates.ts';

export interface RbacSeedSummary {
  seededPermissions: number;
  seededRoles: number;
  seededRolePermissions: number;
  seededDelegationRules: number;
  migratedLegacyUsers: number;
  skippedLegacyUsersNoScope: number;
}

export async function bumpRbacAuthzVersionInTx(tx: ITransactionContext, nowIso?: string): Promise<number> {
  const now = nowIso || new Date().toISOString();
  const row = await tx.queryOne<{ version: number }>('SELECT version FROM rbac_authz_version WHERE id = 1');
  if (!row) {
    await tx.execute(
      'INSERT INTO rbac_authz_version (id, version, updated_at) VALUES (1, 1, ?)',
      [now]
    );
    return 1;
  }
  const nextVersion = Number(row.version || 0) + 1;
  await tx.execute(
    'UPDATE rbac_authz_version SET version = ?, updated_at = ? WHERE id = 1',
    [nextVersion, now]
  );
  return nextVersion;
}

export async function assignRoleToUserInTx(
  tx: ITransactionContext,
  params: {
    userId: number;
    roleCode: string;
    scopeType: 'GLOBAL' | 'COMPANY' | 'SITE';
    companyId?: number | null;
    siteId?: number | null;
    assignedByUserId?: number | null;
    reason?: string;
    nowIso?: string;
  }
): Promise<number | null> {
  const now = params.nowIso || new Date().toISOString();
  const roleRow = await tx.queryOne<{ id: number }>(
    'SELECT id FROM rbac_roles WHERE code = ?',
    [params.roleCode]
  );
  if (!roleRow) {
    throw new Error(`RBAC role '${params.roleCode}' does not exist.`);
  }
  const compId = params.scopeType === 'GLOBAL' ? null : (params.companyId ?? null);
  const siteId = params.scopeType === 'SITE' ? (params.siteId ?? null) : null;

  // Deduplicate active identical assignment
  const existing = await tx.queryOne<{ id: number }>(
    `SELECT id FROM rbac_user_role_assignments
     WHERE user_id = ? AND role_id = ? AND scope_type = ?
       AND ((company_id IS NULL AND ? IS NULL) OR company_id = ?)
       AND ((site_id IS NULL AND ? IS NULL) OR site_id = ?)
       AND is_active = 1`,
    [params.userId, roleRow.id, params.scopeType, compId, compId, siteId, siteId]
  );
  if (existing) {
    return Number(existing.id);
  }

  const insertedId = await tx.executeInsert(
    `INSERT INTO rbac_user_role_assignments (
       user_id, role_id, scope_type, company_id, site_id, is_active,
       assigned_by_user_id, assignment_reason, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    [
      params.userId,
      roleRow.id,
      params.scopeType,
      compId,
      siteId,
      params.assignedByUserId ?? null,
      params.reason || 'Enterprise RBAC role assignment',
      now,
      now,
    ]
  );
  await bumpRbacAuthzVersionInTx(tx, now);
  return Number(insertedId);
}

/**
 * Maps a legacy 4-role `users.role_code` value conservatively to an Enterprise RBAC template.
 * NEVER infers GLOBAL access from `company_id IS NULL` for non-Administrator accounts.
 */
export function mapLegacyRoleConservatively(user: {
  role_code: string;
  sub_role?: string | null;
  app_access_json?: string | null;
  company_id: number | null;
  employee_id?: number | null;
}): { roleCode: string; scopeType: 'GLOBAL' | 'COMPANY'; companyId: number | null } | null {
  const roleCode = String(user.role_code || '').trim();
  const concreteCompanyId =
    user.company_id !== null && user.company_id !== undefined && Number(user.company_id) > 0
      ? Number(user.company_id)
      : null;

  if (roleCode === 'Administrator') {
    return { roleCode: 'GLOBAL_ADMIN', scopeType: 'GLOBAL', companyId: null };
  }

  // Non-Administrator without a concrete company_id MUST NOT receive GLOBAL scope
  if (concreteCompanyId === null) {
    return null;
  }

  let parsedApps: string[] = [];
  if (typeof user.app_access_json === 'string' && user.app_access_json.trim()) {
    try {
      const candidate = JSON.parse(user.app_access_json);
      if (Array.isArray(candidate)) {
        parsedApps = candidate.map((a) => String(a).toLowerCase());
      }
    } catch {
      parsedApps = [];
    }
  }
  const hasItam = parsedApps.includes('itam');
  const hasEam = parsedApps.includes('eam');
  const isPortalOnly = parsedApps.length > 0 && parsedApps.every((a) => a === 'portal');

  if (roleCode === 'Finance') {
    return { roleCode: 'FINANCE_MANAGER', scopeType: 'COMPANY', companyId: concreteCompanyId };
  }
  if (roleCode === 'AssetManager') {
    // Preserve strict single-domain restriction (DEF-09) — never widen ITAM-only or EAM-only legacy accounts
    if (hasItam && !hasEam) {
      return { roleCode: 'IT_ASSET_MANAGER', scopeType: 'COMPANY', companyId: concreteCompanyId };
    }
    if (hasEam && !hasItam) {
      return { roleCode: 'MAINTENANCE_MANAGER', scopeType: 'COMPANY', companyId: concreteCompanyId };
    }
    return { roleCode: 'ASSET_MANAGER', scopeType: 'COMPANY', companyId: concreteCompanyId };
  }
  if (roleCode === 'Viewer') {
    const sub = String(user.sub_role || '').toUpperCase();
    if (isPortalOnly || sub.includes('EMPLOYEE') || sub.includes('CUSTODIAN')) {
      return { roleCode: 'EMPLOYEE_CUSTODIAN', scopeType: 'COMPANY', companyId: concreteCompanyId };
    }
    return { roleCode: 'VIEWER', scopeType: 'COMPANY', companyId: concreteCompanyId };
  }

  return null;
}

export async function seedEnterpriseRbacInTx(
  tx: ITransactionContext,
  nowIso?: string
): Promise<RbacSeedSummary> {
  const now = nowIso || new Date().toISOString();
  const dialect = tx.dialect;
  const summary: RbacSeedSummary = {
    seededPermissions: 0,
    seededRoles: 0,
    seededRolePermissions: 0,
    seededDelegationRules: 0,
    migratedLegacyUsers: 0,
    skippedLegacyUsersNoScope: 0,
  };

  // Ensure rbac_roles table exists (skip safely if database is at a pre-2026.11.008 schema during legacy restore tests)
  try {
    await tx.queryOne('SELECT id FROM rbac_roles LIMIT 1');
  } catch {
    return summary;
  }

  // 1. Upsert all granular permissions
  const permUpsert = buildUpsertSql(dialect, {
    table: 'rbac_permissions',
    columns: [
      'code',
      'module',
      'resource',
      'action',
      'name',
      'description',
      'sensitivity',
      'scope_requirement',
      'requires_maker_checker',
      'is_system',
      'created_at',
    ],
    conflictColumns: ['code'],
    ignoreOnConflict: true,
  });

  for (const perm of PERMISSION_CATALOGUE) {
    const res = await tx.execute(
      permUpsert.sql,
      permUpsert.buildParams({
        code: perm.code,
        module: perm.module,
        resource: perm.resource,
        action: perm.action,
        name: perm.name,
        description: perm.description,
        sensitivity: perm.sensitivity,
        scope_requirement: perm.scopeRequirement,
        requires_maker_checker: perm.requiresMakerChecker ? 1 : 0,
        is_system: 1,
        created_at: now,
      })
    );
    if (res.rowsAffected > 0) summary.seededPermissions++;
  }

  const allPermRows = await tx.queryAll<{ id: number; code: string }>(
    'SELECT id, code FROM rbac_permissions'
  );
  const permIdByCode = new Map(allPermRows.map((r) => [r.code, Number(r.id)]));

  // 2. Seed all 15 enterprise role templates (idempotent; only populates role_permissions for newly created roles or GLOBAL_ADMIN sync)
  const existingRoleRows = await tx.queryAll<{ id: number; code: string }>(
    'SELECT id, code FROM rbac_roles'
  );
  const roleIdByCode = new Map(existingRoleRows.map((r) => [r.code, Number(r.id)]));
  const newlyCreatedRoleCodes = new Set<string>();

  for (const tpl of ENTERPRISE_ROLE_TEMPLATES) {
    if (!roleIdByCode.has(tpl.code)) {
      const insertedId = await tx.executeInsert(
        `INSERT INTO rbac_roles (
           code, name, description, scope_level, is_system, is_protected,
           is_active, hierarchy_rank, max_delegation_rank, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        [
          tpl.code,
          tpl.name,
          tpl.description,
          tpl.scopeLevel,
          tpl.isSystem ? 1 : 0,
          tpl.isProtected ? 1 : 0,
          tpl.hierarchyRank,
          tpl.maxDelegationRank,
          now,
          now,
        ]
      );
      roleIdByCode.set(tpl.code, Number(insertedId));
      newlyCreatedRoleCodes.add(tpl.code);
      summary.seededRoles++;
    }
  }

  const rpUpsert = buildUpsertSql(dialect, {
    table: 'rbac_role_permissions',
    columns: ['role_id', 'permission_id', 'granted_by_user_id', 'granted_at'],
    conflictColumns: ['role_id', 'permission_id'],
    ignoreOnConflict: true,
  });

  for (const tpl of ENTERPRISE_ROLE_TEMPLATES) {
    const roleId = roleIdByCode.get(tpl.code);
    if (!roleId) continue;
    // Populate mappings when role was freshly seeded, OR ensure GLOBAL_ADMIN always has newly introduced platform permissions
    const shouldSyncMappings = newlyCreatedRoleCodes.has(tpl.code) || tpl.code === 'GLOBAL_ADMIN';
    if (!shouldSyncMappings) continue;

    for (const permCode of tpl.permissions) {
      const permId = permIdByCode.get(permCode);
      if (!permId) continue;
      const res = await tx.execute(
        rpUpsert.sql,
        rpUpsert.buildParams({
          role_id: roleId,
          permission_id: permId,
          granted_by_user_id: null,
          granted_at: now,
        })
      );
      if (res.rowsAffected > 0) summary.seededRolePermissions++;
    }
  }

  // 3. Seed administrative delegation rules
  const delUpsert = buildUpsertSql(dialect, {
    table: 'rbac_delegation_rules',
    columns: [
      'delegator_role_id',
      'target_role_id',
      'allowed_scope_types',
      'can_grant_custom_roles',
      'can_manage_role_permissions',
      'max_sensitivity',
      'is_active',
      'created_at',
      'updated_at',
    ],
    conflictColumns: ['delegator_role_id', 'target_role_id'],
    ignoreOnConflict: true,
  });

  for (const rule of DEFAULT_DELEGATION_RULES) {
    const delegatorId = roleIdByCode.get(rule.delegatorRoleCode);
    const targetId = roleIdByCode.get(rule.targetRoleCode);
    if (!delegatorId || !targetId) continue;
    const res = await tx.execute(
      delUpsert.sql,
      delUpsert.buildParams({
        delegator_role_id: delegatorId,
        target_role_id: targetId,
        allowed_scope_types: JSON.stringify(rule.allowedScopeTypes),
        can_grant_custom_roles: rule.canGrantCustomRoles ? 1 : 0,
        can_manage_role_permissions: rule.canManageRolePermissions ? 1 : 0,
        max_sensitivity: rule.maxSensitivity,
        is_active: 1,
        created_at: now,
        updated_at: now,
      })
    );
    if (res.rowsAffected > 0) summary.seededDelegationRules++;
  }

  // 4. Conservative migration of existing legacy users who have ZERO rows (active OR revoked) in rbac_user_role_assignments.
  //    CRITICAL: Users whose assignments were intentionally revoked (is_active = 0) are NEVER re-migrated!
  const unmigratedUsers = await tx.queryAll<{
    id: number;
    username: string;
    role_code: string;
    sub_role: string | null;
    app_access_json: string | null;
    company_id: number | null;
    employee_id: number | null;
    is_active: number;
  }>(
    `SELECT u.id, u.username, u.role_code, u.sub_role, u.app_access_json, u.company_id, u.employee_id, u.is_active
     FROM users u
     WHERE NOT EXISTS (
       SELECT 1 FROM rbac_user_role_assignments a WHERE a.user_id = u.id
     )
     ORDER BY u.id ASC`
  );

  for (const u of unmigratedUsers) {
    const mapped = mapLegacyRoleConservatively(u);
    if (!mapped) {
      // Non-admin without concrete company_id: check if linked employee has an active company for self-service only
      if (u.employee_id) {
        const emp = await tx.queryOne<{ company_id: number }>(
          'SELECT company_id FROM employees WHERE id = ?',
          [u.employee_id]
        );
        if (emp?.company_id) {
          const empRoleId = roleIdByCode.get('EMPLOYEE_CUSTODIAN');
          if (empRoleId) {
            await tx.execute(
              `INSERT INTO rbac_user_role_assignments (
                 user_id, role_id, scope_type, company_id, site_id, is_active,
                 assignment_reason, created_at, updated_at
               ) VALUES (?, ?, 'COMPANY', ?, NULL, ?, ?, ?, ?)`,
              [
                u.id,
                empRoleId,
                Number(emp.company_id),
                Number(u.is_active) === 1 ? 1 : 0,
                `Conservative legacy migration (non-admin without company_id restricted to EMPLOYEE_CUSTODIAN via employee link)`,
                now,
                now,
              ]
            );
            summary.migratedLegacyUsers++;
            continue;
          }
        }
      }
      summary.skippedLegacyUsersNoScope++;
      continue;
    }

    // Verify target company exists if COMPANY-scoped
    if (mapped.scopeType === 'COMPANY' && mapped.companyId !== null) {
      const compExists = await tx.queryOne<{ id: number }>(
        'SELECT id FROM companies WHERE id = ?',
        [mapped.companyId]
      );
      if (!compExists) {
        summary.skippedLegacyUsersNoScope++;
        continue;
      }
    }

    const roleId = roleIdByCode.get(mapped.roleCode);
    if (!roleId) continue;

    await tx.execute(
      `INSERT INTO rbac_user_role_assignments (
         user_id, role_id, scope_type, company_id, site_id, is_active,
         assignment_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      [
        u.id,
        roleId,
        mapped.scopeType,
        mapped.companyId,
        Number(u.is_active) === 1 ? 1 : 0,
        `Conservative legacy migration from role_code='${u.role_code}'`,
        now,
        now,
      ]
    );

    await tx.execute(
      `INSERT INTO rbac_audit_events (
         event_type, actor_user_id, target_user_id, target_role_id, company_id,
         decision, reason, occurred_at
       ) VALUES ('LEGACY_USER_MIGRATED', NULL, ?, ?, ?, 'CHANGE', ?, ?)`,
      [
        u.id,
        roleId,
        mapped.companyId,
        `Conservatively migrated legacy user '${u.username}' (${u.role_code}) -> ${mapped.roleCode} (${mapped.scopeType})`,
        now,
      ]
    );
    summary.migratedLegacyUsers++;
  }

  if (
    summary.seededPermissions > 0 ||
    summary.seededRoles > 0 ||
    summary.seededRolePermissions > 0 ||
    summary.migratedLegacyUsers > 0
  ) {
    await bumpRbacAuthzVersionInTx(tx, now);
  }

  return summary;
}

export async function ensureEnterpriseRbacSeeded(provider: IDatabaseProvider): Promise<RbacSeedSummary> {
  return provider.withTransaction(async (tx) => seedEnterpriseRbacInTx(tx));
}
