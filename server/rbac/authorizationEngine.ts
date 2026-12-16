/**
 * AssetPlus Enterprise RBAC — Centralized Authorization Engine (Wave 2B / 2D / 2E)
 *
 * Single authoritative authorization engine for the entire application:
 *  - Evaluates effective permissions strictly from normalized `rbac_*` tables
 *    (ZERO permissive fallback to legacy `users.role_code` or `app_access_json`).
 *  - Versioned cache keyed by `rbac_authz_version.version`: every role edit,
 *    permission grant/revoke, user assignment, revocation, or workflow delegation
 *    bumps the version inside the mutation transaction so stale caches are
 *    immediately invalidated across all requests.
 *  - Strict scope separation: never combines a permission from Company A with
 *    a scope assignment from Company B; site-scoped assignments never grant
 *    company-wide access.
 *  - Centralized Maker-Checker segregation-of-duties enforcement (blocks
 *    self-approval even for multi-role users and Global Administrators unless
 *    an explicit, audited `workflow.override.execute` permission is invoked).
 *  - Delegated administration enforcement & transactional last-Global-Admin
 *    protection.
 */

import {
  AuthenticatedUser,
  HttpError,
  InAssetAppId,
  registerRoutePermissionEvaluator,
} from '../authHelpers.ts';
import { filterAllowedAppsByEdition, getServerEditionProfile } from '../../shared/editionProfile.ts';
import { getActiveDb } from '../database/providerRegistry.ts';
import { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  getPermissionDefinition,
  isValidPermissionCode,
  SENSITIVITY_RANK,
} from './permissionCatalogue.ts';
import {
  AuthzDecision,
  EffectiveRoleAssignment,
  EffectiveWorkflowDelegation,
  RbacAssignmentScopeType,
  RbacScopeLevel,
  RbacSensitivity,
  ScopeCheckRequest,
  SerializedAuthorizationSummary,
  UserAuthorizationContext,
} from './types.ts';

interface CachedAuthzEntry {
  ctx: UserAuthorizationContext;
  loadedAtMs: number;
}

// Short TTL + DB version key guarantees zero stale authority even across concurrent requests
const AUTHZ_CACHE_MAX_AGE_MS = 15_000;
const authzCache = new Map<string, CachedAuthzEntry>();
let localCacheEpoch = 0;

export function clearAuthorizationCache(): void {
  authzCache.clear();
  localCacheEpoch++;
}

function getSiteScopeKey(companyId: number, siteId: number): string {
  return `${companyId}:${siteId}`;
}

function isWithinTimeWindow(
  nowMs: number,
  fromIso: string | null | undefined,
  untilIso: string | null | undefined
): boolean {
  if (fromIso) {
    const fromMs = Date.parse(fromIso);
    if (!Number.isNaN(fromMs) && nowMs < fromMs) return false;
  }
  if (untilIso) {
    const untilMs = Date.parse(untilIso);
    if (!Number.isNaN(untilMs) && nowMs > untilMs) return false;
  }
  return true;
}

export async function getCurrentAuthzVersion(db: IDatabaseProvider): Promise<number> {
  try {
    const row = await db.queryOne<{ version: number }>(
      'SELECT version FROM rbac_authz_version WHERE id = 1'
    );
    return Number(row?.version ?? 1);
  } catch {
    return 0;
  }
}

/**
 * Resolves the authoritative `UserAuthorizationContext` for a given user ID
 * directly from normalized RBAC tables. Deny-by-default if user has no active
 * assignments or if their assigned roles are deactivated.
 */
export async function resolveUserAuthorizationContext(
  userId: number,
  dbOverride?: IDatabaseProvider
): Promise<UserAuthorizationContext> {
  const db = dbOverride ?? getActiveDb();
  const authzVersion = await getCurrentAuthzVersion(db);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cacheKey = `${db.dialect}:${localCacheEpoch}:${authzVersion}:${userId}`;

  const cached = authzCache.get(cacheKey);
  if (cached && nowMs - cached.loadedAtMs < AUTHZ_CACHE_MAX_AGE_MS) {
    // Re-check time-bounded assignments/delegations if any exist
    const hasTimeBound =
      cached.ctx.assignments.some((a) => a.effectiveFrom || a.effectiveUntil) ||
      cached.ctx.workflowDelegations.length > 0;
    if (!hasTimeBound) {
      return cached.ctx;
    }
  }

  const assignmentRows = await db.queryAll<{
    assignment_id: number;
    role_id: number;
    role_code: string;
    role_name: string;
    scope_level: RbacScopeLevel;
    hierarchy_rank: number;
    max_delegation_rank: number;
    scope_type: RbacAssignmentScopeType;
    company_id: number | null;
    company_code: string | null;
    company_name: string | null;
    site_id: number | null;
    site_code: string | null;
    site_name: string | null;
    effective_from: string | null;
    effective_until: string | null;
  }>(
    `SELECT a.id AS assignment_id,
            a.role_id,
            r.code AS role_code,
            r.name AS role_name,
            r.scope_level,
            r.hierarchy_rank,
            r.max_delegation_rank,
            a.scope_type,
            a.company_id,
            c.code AS company_code,
            c.name AS company_name,
            a.site_id,
            s.code AS site_code,
            s.name AS site_name,
            a.effective_from,
            a.effective_until
     FROM rbac_user_role_assignments a
     INNER JOIN rbac_roles r ON r.id = a.role_id
     LEFT JOIN companies c ON c.id = a.company_id
     LEFT JOIN sites s ON s.id = a.site_id
     WHERE a.user_id = ?
       AND a.is_active = 1
       AND a.revoked_at IS NULL
       AND r.is_active = 1
     ORDER BY r.hierarchy_rank DESC, a.id ASC`,
    [userId]
  );

  // Filter strictly to active time window & valid company/site ownership
  const activeAssignments = assignmentRows.filter((row) => {
    if (!isWithinTimeWindow(nowMs, row.effective_from, row.effective_until)) return false;
    if (row.scope_type === 'GLOBAL' && (row.company_id !== null || row.site_id !== null)) return false;
    if (row.scope_type === 'COMPANY' && (row.company_id === null || row.site_id !== null)) return false;
    if (row.scope_type === 'SITE' && (row.company_id === null || row.site_id === null)) return false;
    return true;
  });

  const roleIds = Array.from(new Set(activeAssignments.map((a) => Number(a.role_id))));
  const permsByRoleId = new Map<number, string[]>();

  if (roleIds.length > 0) {
    const placeholders = roleIds.map(() => '?').join(',');
    const rpRows = await db.queryAll<{ role_id: number; code: string }>(
      `SELECT rp.role_id, p.code
       FROM rbac_role_permissions rp
       INNER JOIN rbac_permissions p ON p.id = rp.permission_id
       WHERE rp.role_id IN (${placeholders})`,
      roleIds
    );
    for (const r of rpRows) {
      const rid = Number(r.role_id);
      if (!permsByRoleId.has(rid)) permsByRoleId.set(rid, []);
      permsByRoleId.get(rid)!.push(r.code);
    }
  }

  // Active workflow delegations granted TO this user (time-bound & scope-limited)
  const delRows = await db.queryAll<{
    id: number;
    delegator_user_id: number;
    delegate_user_id: number;
    permission_code: string;
    scope_type: 'COMPANY' | 'SITE';
    company_id: number;
    site_id: number | null;
    valid_from: string;
    valid_until: string;
    reason: string;
  }>(
    `SELECT d.id, d.delegator_user_id, d.delegate_user_id, d.permission_code,
            d.scope_type, d.company_id, d.site_id, d.valid_from, d.valid_until, d.reason
     FROM rbac_workflow_delegations d
     INNER JOIN users delegator ON delegator.id = d.delegator_user_id
     WHERE d.delegate_user_id = ?
       AND d.is_active = 1
       AND d.revoked_at IS NULL
       AND delegator.is_active = 1
       AND d.valid_from <= ?
       AND d.valid_until >= ?`,
    [userId, nowIso, nowIso]
  );

  const globalPermissions = new Set<string>();
  const companyPermissions = new Map<number, Set<string>>();
  const sitePermissions = new Map<string, Set<string>>();
  const companySiteMap = new Map<number, Set<number>>();
  const authorizedCompanyIds = new Set<number>();
  const companyWideCompanyIds = new Set<number>();
  const allEffectivePermissions = new Set<string>();
  const directEffectivePermissions = new Set<string>();
  const maxCompanyRank = new Map<number, number>();
  const maxSiteRank = new Map<string, number>();

  let isGlobalAdmin = false;
  let maxGlobalRank = 0;
  let maxDelegationRank = 0;

  const effectiveAssignments: EffectiveRoleAssignment[] = activeAssignments.map((row) => {
    const perms = permsByRoleId.get(Number(row.role_id)) || [];
    const rank = Number(row.hierarchy_rank || 0);
    const delRank = Number(row.max_delegation_rank || 0);
    const compId = row.company_id !== null ? Number(row.company_id) : null;
    const siteId = row.site_id !== null ? Number(row.site_id) : null;

    if (delRank > maxDelegationRank) {
      maxDelegationRank = delRank;
    }

    if (row.scope_type === 'GLOBAL') {
      if (row.role_code === 'GLOBAL_ADMIN') isGlobalAdmin = true;
      if (rank > maxGlobalRank) maxGlobalRank = rank;
      for (const code of perms) {
        globalPermissions.add(code);
        allEffectivePermissions.add(code);
        directEffectivePermissions.add(code);
      }
    } else if (row.scope_type === 'COMPANY' && compId !== null) {
      authorizedCompanyIds.add(compId);
      // EMPLOYEE_CUSTODIAN is self-service only; does NOT grant company-wide operational scope
      if (row.scope_level !== 'SELF') {
        companyWideCompanyIds.add(compId);
      }
      if (!companyPermissions.has(compId)) companyPermissions.set(compId, new Set());
      const set = companyPermissions.get(compId)!;
      for (const code of perms) {
        set.add(code);
        allEffectivePermissions.add(code);
        directEffectivePermissions.add(code);
      }
      if (rank > (maxCompanyRank.get(compId) || 0)) {
        maxCompanyRank.set(compId, rank);
      }
    } else if (row.scope_type === 'SITE' && compId !== null && siteId !== null) {
      authorizedCompanyIds.add(compId);
      if (!companySiteMap.has(compId)) companySiteMap.set(compId, new Set());
      companySiteMap.get(compId)!.add(siteId);
      const sKey = getSiteScopeKey(compId, siteId);
      if (!sitePermissions.has(sKey)) sitePermissions.set(sKey, new Set());
      const set = sitePermissions.get(sKey)!;
      for (const code of perms) {
        set.add(code);
        allEffectivePermissions.add(code);
        directEffectivePermissions.add(code);
      }
      if (rank > (maxSiteRank.get(sKey) || 0)) {
        maxSiteRank.set(sKey, rank);
      }
    }

    return {
      assignmentId: Number(row.assignment_id),
      roleId: Number(row.role_id),
      roleCode: row.role_code,
      roleName: row.role_name,
      scopeLevel: row.scope_level,
      hierarchyRank: rank,
      maxDelegationRank: Number(row.max_delegation_rank || 0),
      scopeType: row.scope_type,
      companyId: compId,
      companyCode: row.company_code,
      companyName: row.company_name,
      siteId,
      siteCode: row.site_code,
      siteName: row.site_name,
      effectiveFrom: row.effective_from,
      effectiveUntil: row.effective_until,
      permissions: perms,
    };
  });

  const workflowDelegations: EffectiveWorkflowDelegation[] = delRows.map((d) => {
    const compId = Number(d.company_id);
    const siteId = d.site_id !== null ? Number(d.site_id) : null;
    authorizedCompanyIds.add(compId);
    allEffectivePermissions.add(d.permission_code);
    if (d.scope_type === 'SITE' && siteId !== null) {
      if (!companySiteMap.has(compId)) companySiteMap.set(compId, new Set());
      companySiteMap.get(compId)!.add(siteId);
    }
    return {
      id: Number(d.id),
      delegatorUserId: Number(d.delegator_user_id),
      delegateUserId: Number(d.delegate_user_id),
      permissionCode: d.permission_code,
      scopeType: d.scope_type,
      companyId: compId,
      siteId,
      validFrom: d.valid_from,
      validUntil: d.valid_until,
      reason: d.reason,
    };
  });

  const ctx: UserAuthorizationContext = {
    userId,
    authzVersion,
    isGlobalAdmin,
    globalPermissions,
    companyPermissions,
    sitePermissions,
    companySiteMap,
    authorizedCompanyIds,
    companyWideCompanyIds,
    assignments: effectiveAssignments,
    workflowDelegations,
    allEffectivePermissions,
    directEffectivePermissions,
    maxGlobalRank,
    maxCompanyRank,
    maxSiteRank,
    maxDelegationRank: isGlobalAdmin ? 100 : maxDelegationRank,
  };

  // Bound memory footprint
  if (authzCache.size > 2000) {
    authzCache.clear();
  }
  authzCache.set(cacheKey, { ctx, loadedAtMs: nowMs });
  return ctx;
}

export function serializeAuthorizationContext(
  ctx: UserAuthorizationContext
): SerializedAuthorizationSummary {
  const companyPermissions: Record<string, string[]> = {};
  for (const [compId, perms] of ctx.companyPermissions.entries()) {
    companyPermissions[String(compId)] = Array.from(perms).sort();
  }
  const sitePermissions: Record<string, string[]> = {};
  for (const [key, perms] of ctx.sitePermissions.entries()) {
    sitePermissions[key] = Array.from(perms).sort();
  }
  const companySites: Record<string, number[]> = {};
  for (const [compId, sites] of ctx.companySiteMap.entries()) {
    companySites[String(compId)] = Array.from(sites).sort((a, b) => a - b);
  }

  return {
    authzVersion: ctx.authzVersion,
    isGlobalAdmin: ctx.isGlobalAdmin,
    authorizedCompanyIds: Array.from(ctx.authorizedCompanyIds).sort((a, b) => a - b),
    companyWideCompanyIds: Array.from(ctx.companyWideCompanyIds).sort((a, b) => a - b),
    companySites,
    globalPermissions: Array.from(ctx.globalPermissions).sort(),
    companyPermissions,
    sitePermissions,
    allPermissions: Array.from(ctx.allEffectivePermissions).sort(),
    roles: ctx.assignments.map((a) => ({
      assignmentId: a.assignmentId,
      roleId: a.roleId,
      roleCode: a.roleCode,
      roleName: a.roleName,
      scopeType: a.scopeType,
      companyId: a.companyId,
      companyCode: a.companyCode ?? null,
      companyName: a.companyName ?? null,
      siteId: a.siteId,
      siteCode: a.siteCode ?? null,
      siteName: a.siteName ?? null,
      effectiveFrom: a.effectiveFrom,
      effectiveUntil: a.effectiveUntil,
    })),
    activeDelegations: ctx.workflowDelegations.map((d) => ({
      id: d.id,
      delegatorUserId: d.delegatorUserId,
      permissionCode: d.permissionCode,
      scopeType: d.scopeType,
      companyId: d.companyId,
      siteId: d.siteId,
      validFrom: d.validFrom,
      validUntil: d.validUntil,
    })),
  };
}

/**
 * Evaluates a permission check strictly within the requested scope.
 * NEVER mixes an action permission from Company A with a scope assignment from Company B.
 */
export function evaluatePermission(
  ctx: UserAuthorizationContext | null | undefined,
  req: ScopeCheckRequest,
  actorUser?: { id: number; employee_id?: number | null } | null
): AuthzDecision {
  if (!ctx) {
    return { allowed: false, reason: 'No active authorization context (deny-by-default).' };
  }

  const permCode = req.permission;
  const permDef = getPermissionDefinition(permCode);
  if (!permDef) {
    return { allowed: false, reason: `Unknown permission code '${permCode}' (deny-by-default).` };
  }

  // 1. Self-service ownership check (fail-closed when owner ID is supplied!)
  if (permDef.scopeRequirement === 'SELF') {
    const hasOwnerConstraint = req.ownerUserId !== undefined || req.ownerEmployeeId !== undefined;
    const compIdCheck = req.companyId !== undefined && req.companyId !== null ? Number(req.companyId) : null;
    const hasSelfInScope =
      ctx.globalPermissions.has(permCode) ||
      (compIdCheck !== null && !Number.isNaN(compIdCheck) && compIdCheck > 0
        ? Boolean(ctx.companyPermissions.get(compIdCheck)?.has(permCode)) ||
          Boolean(
            ctx.companySiteMap.get(compIdCheck) &&
              Array.from(ctx.companySiteMap.get(compIdCheck) || []).some((sid) =>
                ctx.sitePermissions.get(getSiteScopeKey(compIdCheck, sid))?.has(permCode)
              )
          )
        : ctx.allEffectivePermissions.has(permCode));

    if (!hasSelfInScope) {
      return {
        allowed: false,
        reason: `Forbidden: Missing self-service permission '${permCode}' in requested scope.`,
      };
    }

    if (hasOwnerConstraint) {
      const userMatches =
        req.ownerUserId !== undefined &&
        req.ownerUserId !== null &&
        actorUser &&
        Number(req.ownerUserId) === Number(actorUser.id);
      const empMatches =
        req.ownerEmployeeId !== undefined &&
        req.ownerEmployeeId !== null &&
        actorUser?.employee_id !== undefined &&
        actorUser?.employee_id !== null &&
        Number(req.ownerEmployeeId) === Number(actorUser.employee_id);
      if (userMatches || empMatches) {
        return {
          allowed: true,
          reason: userMatches
            ? 'Self-service permission matched owner user'
            : 'Self-service permission matched linked employee',
          matchedScope: 'SELF',
        };
      }
      return {
        allowed: false,
        reason: `Forbidden: Self-service permission '${permCode}' only permits access to your own assigned records.`,
      };
    }

    return { allowed: true, reason: 'Self-service permission granted', matchedScope: 'SELF' };
  }

  // 2. Global scope permission
  if (ctx.globalPermissions.has(permCode)) {
    return { allowed: true, reason: `Granted via GLOBAL role for '${permCode}'`, matchedScope: 'GLOBAL' };
  }

  // Global-only permissions cannot be satisfied by Company/Site assignments
  if (permDef.scopeRequirement === 'GLOBAL') {
    return {
      allowed: false,
      reason: `Permission '${permCode}' requires GLOBAL authorization.`,
    };
  }

  const compId = req.companyId !== undefined && req.companyId !== null ? Number(req.companyId) : null;
  const siteId = req.siteId !== undefined && req.siteId !== null ? Number(req.siteId) : null;

  // 3. Concrete company specified
  if (compId !== null && !Number.isNaN(compId) && compId > 0) {
    // 3a. Direct company-wide role permission for this exact company
    if (ctx.companyPermissions.get(compId)?.has(permCode)) {
      return {
        allowed: true,
        reason: `Granted via COMPANY(${compId}) role for '${permCode}'`,
        matchedScope: 'COMPANY',
      };
    }

    // 3b. Active company-scoped workflow delegation for this exact company
    const compDelegation = ctx.workflowDelegations.find(
      (d) => d.permissionCode === permCode && d.scopeType === 'COMPANY' && d.companyId === compId
    );
    if (compDelegation) {
      return {
        allowed: true,
        reason: `Granted via active COMPANY(${compId}) workflow delegation #${compDelegation.id}`,
        matchedScope: 'DELEGATION',
        delegationId: compDelegation.id,
      };
    }

    // 3c. Concrete site specified inside this company
    if (siteId !== null && !Number.isNaN(siteId) && siteId > 0) {
      if (ctx.sitePermissions.get(getSiteScopeKey(compId, siteId))?.has(permCode)) {
        return {
          allowed: true,
          reason: `Granted via SITE(${compId}:${siteId}) role for '${permCode}'`,
          matchedScope: 'SITE',
        };
      }
      const siteDelegation = ctx.workflowDelegations.find(
        (d) =>
          d.permissionCode === permCode &&
          d.scopeType === 'SITE' &&
          d.companyId === compId &&
          d.siteId === siteId
      );
      if (siteDelegation) {
        return {
          allowed: true,
          reason: `Granted via active SITE(${compId}:${siteId}) workflow delegation #${siteDelegation.id}`,
          matchedScope: 'DELEGATION',
          delegationId: siteDelegation.id,
        };
      }
      return {
        allowed: false,
        reason: `Forbidden: Missing '${permCode}' permission for company ${compId}, site ${siteId}.`,
      };
    }

    // 3d. Company specified without site: only allow site-scoped roles if route explicitly supports site-filtered queries
    if (!req.requiresCompanyWide && req.allowSiteScopedWithinCompany) {
      const authorizedSites = ctx.companySiteMap.get(compId);
      if (authorizedSites) {
        for (const sid of authorizedSites) {
          if (ctx.sitePermissions.get(getSiteScopeKey(compId, sid))?.has(permCode)) {
            return {
              allowed: true,
              reason: `Granted via SITE-filtered access within COMPANY(${compId}) for '${permCode}'`,
              matchedScope: 'SITE',
            };
          }
        }
      }
      const anySiteDelegation = ctx.workflowDelegations.find(
        (d) => d.permissionCode === permCode && d.scopeType === 'SITE' && d.companyId === compId
      );
      if (anySiteDelegation) {
        return {
          allowed: true,
          reason: `Granted via active SITE delegation #${anySiteDelegation.id} in COMPANY(${compId})`,
          matchedScope: 'DELEGATION',
          delegationId: anySiteDelegation.id,
        };
      }
    }

    return {
      allowed: false,
      reason: req.requiresCompanyWide
        ? `Forbidden: '${permCode}' requires company-wide authorization in company ${compId} (site-scoped roles cannot access company-wide resources).`
        : `Forbidden: Missing '${permCode}' permission in company ${compId}.`,
    };
  }

  // 4. No concrete company specified (e.g., list endpoint or resource-ID endpoint where handler loads record & asserts scope)
  for (const [cid, perms] of ctx.companyPermissions.entries()) {
    if (perms.has(permCode)) {
      return {
        allowed: true,
        reason: `Granted via COMPANY(${cid}) role for '${permCode}' (handler must enforce record scope)`,
        matchedScope: 'COMPANY',
      };
    }
  }
  const anyCompDel = ctx.workflowDelegations.find(
    (d) => d.permissionCode === permCode && d.scopeType === 'COMPANY'
  );
  if (anyCompDel) {
    return {
      allowed: true,
      reason: `Granted via active COMPANY workflow delegation #${anyCompDel.id}`,
      matchedScope: 'DELEGATION',
      delegationId: anyCompDel.id,
    };
  }

  if (!req.requiresCompanyWide && req.allowSiteScopedWithinCompany !== false) {
    for (const [sKey, perms] of ctx.sitePermissions.entries()) {
      if (perms.has(permCode)) {
        return {
          allowed: true,
          reason: `Granted via SITE(${sKey}) role for '${permCode}' (handler must enforce site scope)`,
          matchedScope: 'SITE',
        };
      }
    }
    const anySiteDel = ctx.workflowDelegations.find(
      (d) => d.permissionCode === permCode && d.scopeType === 'SITE'
    );
    if (anySiteDel) {
      return {
        allowed: true,
        reason: `Granted via active SITE workflow delegation #${anySiteDel.id}`,
        matchedScope: 'DELEGATION',
        delegationId: anySiteDel.id,
      };
    }
  }

  return {
    allowed: false,
    reason: `Forbidden: Missing required permission '${permCode}'.`,
  };
}

export function hasPermissionInScope(
  user: AuthenticatedUser | null | undefined,
  permission: string,
  opts?: Omit<ScopeCheckRequest, 'permission'>
): boolean {
  return evaluatePermission(user?.authz, { permission, ...(opts || {}) }, user).allowed;
}

export function assertPermissionInScope(
  user: AuthenticatedUser | null | undefined,
  permission: string,
  opts?: Omit<ScopeCheckRequest, 'permission'>
): AuthzDecision {
  if (!user) {
    throw new HttpError(401, 'Authentication required. Please log in to proceed.');
  }
  const decision = evaluatePermission(user.authz, { permission, ...(opts || {}) }, user);
  if (!decision.allowed) {
    throw new HttpError(403, decision.reason);
  }
  return decision;
}

/**
 * Returns the exact authorized company IDs and site IDs for a SPECIFIC permission.
 * Critical Wave 2E safeguard: never mixes Company A's permissions with Company B's scope!
 */
export function resolveAuthorizedScopeForPermission(
  user: AuthenticatedUser | null | undefined,
  permission: string,
  opts?: {
    requestedCompanyId?: any;
    requestedSiteId?: any;
    requiresCompanyWide?: boolean;
  }
): {
  isUnrestrictedGlobal: boolean;
  /** Companies where user has full company-wide permission */
  companyWideIds: number[];
  /** Specific (companyId, siteId) pairs where user only has site-scoped permission */
  sitePairs: Array<{ companyId: number; siteId: number }>;
  /** All authorized company IDs (union of companyWideIds and sitePairs.companyId) */
  allCompanyIds: number[];
  /** Selected concrete companyId if requested or uniquely resolved */
  resolvedCompanyId: number | null;
  /** Selected concrete siteId if requested or uniquely constrained */
  resolvedSiteId: number | null;
} {
  if (!user || !user.authz) {
    throw new HttpError(401, 'Authentication required. Please log in to proceed.');
  }
  const ctx = user.authz;
  const rawComp =
    opts?.requestedCompanyId !== undefined && opts?.requestedCompanyId !== null
      ? String(opts.requestedCompanyId).trim()
      : '';
  const reqCompId =
    rawComp !== '' && rawComp.toUpperCase() !== 'ALL' && rawComp.toUpperCase() !== 'NULL'
      ? Number(rawComp)
      : null;
  if (reqCompId !== null && (!Number.isInteger(reqCompId) || reqCompId <= 0)) {
    throw new HttpError(400, 'Invalid company_id parameter');
  }

  const rawSite =
    opts?.requestedSiteId !== undefined && opts?.requestedSiteId !== null
      ? String(opts.requestedSiteId).trim()
      : '';
  const reqSiteId =
    rawSite !== '' && rawSite.toUpperCase() !== 'ALL' && rawSite.toUpperCase() !== 'NULL'
      ? Number(rawSite)
      : null;
  if (reqSiteId !== null && (!Number.isInteger(reqSiteId) || reqSiteId <= 0)) {
    throw new HttpError(400, 'Invalid site_id parameter');
  }

  if (ctx.globalPermissions.has(permission)) {
    return {
      isUnrestrictedGlobal: true,
      companyWideIds: reqCompId ? [reqCompId] : [],
      sitePairs: reqCompId && reqSiteId ? [{ companyId: reqCompId, siteId: reqSiteId }] : [],
      allCompanyIds: reqCompId ? [reqCompId] : [],
      resolvedCompanyId: reqCompId,
      resolvedSiteId: reqSiteId,
    };
  }

  const companyWideSet = new Set<number>();
  for (const [cid, perms] of ctx.companyPermissions.entries()) {
    if (perms.has(permission)) companyWideSet.add(cid);
  }
  for (const d of ctx.workflowDelegations) {
    if (d.permissionCode === permission && d.scopeType === 'COMPANY') {
      companyWideSet.add(d.companyId);
    }
  }

  const sitePairs: Array<{ companyId: number; siteId: number }> = [];
  if (!opts?.requiresCompanyWide) {
    for (const [sKey, perms] of ctx.sitePermissions.entries()) {
      if (!perms.has(permission)) continue;
      const [cidStr, sidStr] = sKey.split(':');
      const cid = Number(cidStr);
      const sid = Number(sidStr);
      if (!companyWideSet.has(cid)) {
        sitePairs.push({ companyId: cid, siteId: sid });
      }
    }
    for (const d of ctx.workflowDelegations) {
      if (d.permissionCode === permission && d.scopeType === 'SITE' && d.siteId !== null) {
        if (!companyWideSet.has(d.companyId)) {
          sitePairs.push({ companyId: d.companyId, siteId: d.siteId });
        }
      }
    }
  }

  const allCompanySet = new Set<number>([...companyWideSet, ...sitePairs.map((p) => p.companyId)]);

  if (reqCompId !== null) {
    if (!allCompanySet.has(reqCompId)) {
      throw new HttpError(
        403,
        `Forbidden: You do not hold '${permission}' authorization for company ${reqCompId}.`
      );
    }
    if (reqSiteId !== null) {
      const allowedViaCompany = companyWideSet.has(reqCompId);
      const allowedViaSite = sitePairs.some(
        (p) => p.companyId === reqCompId && p.siteId === reqSiteId
      );
      if (!allowedViaCompany && !allowedViaSite) {
        throw new HttpError(
          403,
          `Forbidden: You do not hold '${permission}' authorization for site ${reqSiteId} in company ${reqCompId}.`
        );
      }
    }
    const filteredSitePairs = sitePairs.filter(
      (p) => p.companyId === reqCompId && (reqSiteId === null || p.siteId === reqSiteId)
    );
    return {
      isUnrestrictedGlobal: false,
      companyWideIds: companyWideSet.has(reqCompId) ? [reqCompId] : [],
      sitePairs: filteredSitePairs,
      allCompanyIds: [reqCompId],
      resolvedCompanyId: reqCompId,
      resolvedSiteId: reqSiteId,
    };
  }

  if (allCompanySet.size === 0) {
    throw new HttpError(403, `Forbidden: Missing '${permission}' permission in any authorized scope.`);
  }

  // If multi-company user did NOT pass company_id, check if they have only 1 authorized company
  const allCompanyIds = Array.from(allCompanySet).sort((a, b) => a - b);
  return {
    isUnrestrictedGlobal: false,
    companyWideIds: Array.from(companyWideSet).sort((a, b) => a - b),
    sitePairs,
    allCompanyIds,
    resolvedCompanyId: allCompanyIds.length === 1 ? allCompanyIds[0] : null,
    resolvedSiteId: reqSiteId,
  };
}

/**
 * Builds a parameterized SQL WHERE clause enforcing BOTH company and site scope
 * for a given table alias (e.g., `a.company_id`, `a.site_id`).
 * Site-scoped users NEVER see records from other sites OR records with `site_id IS NULL`.
 */
export function buildScopedSqlFilter(
  user: AuthenticatedUser | null | undefined,
  permission: string,
  cols: { companyCol: string; siteCol?: string | null },
  opts?: { requestedCompanyId?: any; requestedSiteId?: any; requiresCompanyWide?: boolean }
): { clause: string; params: any[]; isUnrestrictedGlobal: boolean } {
  const scope = resolveAuthorizedScopeForPermission(user, permission, opts);
  const params: any[] = [];

  if (scope.isUnrestrictedGlobal) {
    const parts: string[] = [];
    if (scope.resolvedCompanyId !== null) {
      parts.push(`${cols.companyCol} = ?`);
      params.push(scope.resolvedCompanyId);
    }
    if (cols.siteCol && scope.resolvedSiteId !== null) {
      parts.push(`${cols.siteCol} = ?`);
      params.push(scope.resolvedSiteId);
    }
    return {
      clause: parts.length ? `(${parts.join(' AND ')})` : '1=1',
      params,
      isUnrestrictedGlobal: true,
    };
  }

  const orParts: string[] = [];
  if (scope.companyWideIds.length > 0) {
    const ph = scope.companyWideIds.map(() => '?').join(',');
    if (cols.siteCol && scope.resolvedSiteId !== null) {
      orParts.push(`(${cols.companyCol} IN (${ph}) AND ${cols.siteCol} = ?)`);
      params.push(...scope.companyWideIds, scope.resolvedSiteId);
    } else {
      orParts.push(`(${cols.companyCol} IN (${ph}))`);
      params.push(...scope.companyWideIds);
    }
  }

  if (cols.siteCol && scope.sitePairs.length > 0) {
    for (const pair of scope.sitePairs) {
      orParts.push(`(${cols.companyCol} = ? AND ${cols.siteCol} = ?)`);
      params.push(pair.companyId, pair.siteId);
    }
  } else if (!cols.siteCol && scope.sitePairs.length > 0 && !opts?.requiresCompanyWide) {
    // Table has no site column (e.g. reference lookup); allow company match only when caller opted in
    const uniqueSiteCompanies = Array.from(new Set(scope.sitePairs.map((p) => p.companyId)));
    const ph = uniqueSiteCompanies.map(() => '?').join(',');
    orParts.push(`(${cols.companyCol} IN (${ph}))`);
    params.push(...uniqueSiteCompanies);
  }

  if (orParts.length === 0) {
    return { clause: '1=0', params: [], isUnrestrictedGlobal: false };
  }

  return {
    clause: `(${orParts.join(' OR ')})`,
    params,
    isUnrestrictedGlobal: false,
  };
}

/**
 * Validates that a concrete `site_id` belongs to `company_id`.
 */
export async function assertSiteBelongsToCompany(
  db: IDatabaseProvider | ITransactionContext,
  companyId: number,
  siteId: number
): Promise<{ id: number; company_id: number; code: string; name: string }> {
  const site = await db.queryOne<{ id: number; company_id: number; code: string; name: string }>(
    'SELECT id, company_id, code, name FROM sites WHERE id = ?',
    [siteId]
  );
  if (!site) {
    throw new HttpError(400, `Site #${siteId} does not exist.`);
  }
  if (Number(site.company_id) !== Number(companyId)) {
    throw new HttpError(
      400,
      `Site '${site.code}' (#${siteId}) does not belong to company #${companyId}. Cross-company site assignment is prohibited.`
    );
  }
  return site;
}

/**
 * Wave 2D: Centralized Maker-Checker Segregation-of-Duties Guard.
 *
 * - Blocks self-approval (`actorUserId === makerUserId`) even when the actor
 *   holds multiple roles OR is a Global Administrator.
 * - Exceptional override requires ALL of:
 *     1. `allowExplicitOverride === true`
 *     2. Caller explicitly passes `overrideMakerChecker === true` AND non-empty `overrideReason` (>= 15 chars)
 *     3. Caller holds the explicit `workflow.override.execute` permission (NOT granted by default!)
 *     4. Immutable audit event written to `rbac_audit_events` (`decision = 'OVERRIDE'`).
 */
export async function assertMakerCheckerSeparation(params: {
  db: IDatabaseProvider | ITransactionContext;
  actor: AuthenticatedUser;
  makerUserId: number | null | undefined;
  workflowName: string;
  targetType: string;
  targetId: number;
  companyId?: number | null;
  permissionCode: string;
  allowExplicitOverride?: boolean;
  overrideMakerChecker?: boolean;
  overrideReason?: string;
}): Promise<{ overridden: boolean }> {
  const makerId =
    params.makerUserId !== null && params.makerUserId !== undefined
      ? Number(params.makerUserId)
      : null;

  if (makerId === null || makerId !== Number(params.actor.id)) {
    return { overridden: false };
  }

  const nowIso = new Date().toISOString();
  const wantsOverride = Boolean(params.allowExplicitOverride && params.overrideMakerChecker);

  if (wantsOverride) {
    const canOverride = hasPermissionInScope(params.actor, 'workflow.override.execute', {
      companyId: params.companyId ?? null,
    });
    const cleanReason = typeof params.overrideReason === 'string' ? params.overrideReason.trim() : '';
    if (!canOverride) {
      await recordRbacAuditEvent(params.db, {
        eventType: 'MAKER_CHECKER_OVERRIDE_DENIED',
        actorUserId: params.actor.id,
        companyId: params.companyId ?? null,
        permissionCode: 'workflow.override.execute',
        decision: 'DENY',
        reason: `Attempted Maker-Checker override on ${params.workflowName} #${params.targetId} without workflow.override.execute permission`,
      });
      throw new HttpError(
        403,
        `MAKER-CHECKER VIOLATION: Exceptional override on ${params.workflowName} requires explicit 'workflow.override.execute' authorization.`
      );
    }
    if (cleanReason.length < 15) {
      throw new HttpError(
        400,
        'Exceptional Maker-Checker override requires a detailed audit reason (minimum 15 characters).'
      );
    }

    await recordRbacAuditEvent(params.db, {
      eventType: 'MAKER_CHECKER_OVERRIDE_EXECUTED',
      actorUserId: params.actor.id,
      companyId: params.companyId ?? null,
      permissionCode: params.permissionCode,
      decision: 'OVERRIDE',
      reason: `Authorized Maker-Checker override on ${params.workflowName} (${params.targetType}#${params.targetId}): ${cleanReason}`,
      metadata: { targetType: params.targetType, targetId: params.targetId, workflowName: params.workflowName },
    });
    await appendAuditLog(params.db, {
      companyId: params.companyId ?? null,
      targetType: params.targetType,
      targetId: params.targetId,
      eventType: 'MAKER_CHECKER_OVERRIDE',
      actorUserId: params.actor.id,
      occurredAt: nowIso,
      reason: `Authorized Maker-Checker override on ${params.workflowName}: ${cleanReason}`,
    });
    return { overridden: true };
  }

  await recordRbacAuditEvent(params.db, {
    eventType: 'MAKER_CHECKER_SELF_APPROVAL_BLOCKED',
    actorUserId: params.actor.id,
    companyId: params.companyId ?? null,
    permissionCode: params.permissionCode,
    decision: 'DENY',
    reason: `Blocked self-approval by user #${params.actor.id} on ${params.workflowName} (${params.targetType}#${params.targetId}).`,
    metadata: { targetType: params.targetType, targetId: params.targetId },
  });

  throw new HttpError(
    403,
    `MAKER-CHECKER VIOLATION: The creator/submitter cannot approve their own ${params.workflowName}. An independent authorized Checker must approve.`
  );
}

/**
 * Records an immutable authorization governance event in `rbac_audit_events`.
 */
export async function recordRbacAuditEvent(
  db: IDatabaseProvider | ITransactionContext,
  event: {
    eventType: string;
    actorUserId?: number | null;
    targetUserId?: number | null;
    targetRoleId?: number | null;
    companyId?: number | null;
    siteId?: number | null;
    permissionCode?: string | null;
    decision: 'ALLOW' | 'DENY' | 'CHANGE' | 'OVERRIDE';
    reason?: string | null;
    metadata?: Record<string, any> | null;
    ipAddress?: string | null;
  }
): Promise<void> {
  try {
    await db.execute(
      `INSERT INTO rbac_audit_events (
         event_type, actor_user_id, target_user_id, target_role_id,
         company_id, site_id, permission_code, decision, reason,
         metadata_json, ip_address, occurred_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.eventType,
        event.actorUserId ?? null,
        event.targetUserId ?? null,
        event.targetRoleId ?? null,
        event.companyId ?? null,
        event.siteId ?? null,
        event.permissionCode ?? null,
        event.decision,
        event.reason ?? null,
        event.metadata ? JSON.stringify(event.metadata) : null,
        event.ipAddress ?? null,
        new Date().toISOString(),
      ]
    );
  } catch {
    // Best-effort audit logging must not crash read paths; transactional mutations should call directly
  }
}

/**
 * Wave 2E: Scoped Administrative Delegation Check.
 * Verifies whether `actor` is permitted to assign or revoke `targetRole` at `(scopeType, companyId, siteId)`
 * for `targetUserId`. Blocks privilege escalation, self-elevation, unauthorized scopes, and Global Admin spoofing.
 */
export async function assertCanManageRoleAssignment(
  db: IDatabaseProvider | ITransactionContext,
  params: {
    actor: AuthenticatedUser;
    targetUserId: number;
    targetRoleId: number;
    scopeType: RbacAssignmentScopeType;
    companyId: number | null;
    siteId: number | null;
    operation: 'ASSIGN' | 'REVOKE';
  }
): Promise<void> {
  const ctx = params.actor.authz;
  if (!ctx) {
    throw new HttpError(403, 'Authorization context unavailable.');
  }

  const requiredPerm = params.operation === 'ASSIGN' ? 'roles.assign' : 'roles.revoke';
  assertPermissionInScope(params.actor, requiredPerm, {
    companyId: params.companyId,
    siteId: params.siteId,
    allowSiteScopedWithinCompany: params.scopeType === 'SITE',
  });

  // Prevent self privilege-escalation
  if (params.operation === 'ASSIGN' && Number(params.targetUserId) === Number(params.actor.id) && !ctx.isGlobalAdmin) {
    throw new HttpError(403, 'Forbidden: Administrators cannot assign additional roles to their own account.');
  }

  // Stage 1: Protect Global Admins, unassigned identities, and cross-company target users
  if (params.targetUserId > 0 && !ctx.isGlobalAdmin) {
    await assertActorCanManageTargetUser(db, {
      actor: params.actor,
      targetUserId: params.targetUserId,
      requiredPermission: requiredPerm,
      mode: 'ROLE_ASSIGNMENT',
      targetCompanyIdForRoleOp: params.companyId,
      allowSiteScoped: params.scopeType === 'SITE',
    });
  }

  const targetRole = await db.queryOne<{
    id: number;
    code: string;
    name: string;
    scope_level: RbacScopeLevel;
    is_system: number;
    is_protected: number;
    is_active: number;
    hierarchy_rank: number;
  }>('SELECT * FROM rbac_roles WHERE id = ?', [params.targetRoleId]);

  if (!targetRole) {
    throw new HttpError(404, 'Target role not found.');
  }
  if (params.operation === 'ASSIGN' && Number(targetRole.is_active) !== 1) {
    throw new HttpError(400, `Cannot assign inactive role '${targetRole.name}'.`);
  }

  // Scope compatibility check
  if (params.scopeType === 'GLOBAL' && targetRole.scope_level !== 'GLOBAL') {
    throw new HttpError(
      400,
      `Role '${targetRole.name}' has scope level '${targetRole.scope_level}' and cannot be assigned at GLOBAL scope.`
    );
  }
  if (targetRole.scope_level === 'GLOBAL' && params.scopeType !== 'GLOBAL') {
    throw new HttpError(
      400,
      `Role '${targetRole.name}' is a GLOBAL role and must be assigned with GLOBAL scope.`
    );
  }
  if (params.scopeType === 'SITE') {
    if (!params.companyId || !params.siteId) {
      throw new HttpError(400, 'SITE-scoped assignment requires both company_id and site_id.');
    }
    await assertSiteBelongsToCompany(db, params.companyId, params.siteId);
  } else if (params.scopeType === 'COMPANY') {
    if (!params.companyId || params.siteId !== null) {
      throw new HttpError(400, 'COMPANY-scoped assignment requires company_id and site_id = null.');
    }
    const comp = await db.queryOne<{ id: number }>(
      'SELECT id FROM companies WHERE id = ?',
      [params.companyId]
    );
    if (!comp) {
      throw new HttpError(400, `Company #${params.companyId} does not exist.`);
    }
  }

  // Global Administrator passes delegation ceiling checks (still subject to last-Global-Admin guard on revoke)
  if (ctx.isGlobalAdmin) {
    return;
  }

  // Non-Global Admins can NEVER assign or revoke GLOBAL scope or protected global roles
  if (params.scopeType === 'GLOBAL' || targetRole.scope_level === 'GLOBAL' || targetRole.code === 'GLOBAL_ADMIN') {
    throw new HttpError(
      403,
      'Forbidden: Only a Global Administrator can assign or revoke Global Administrator or global-scoped roles.'
    );
  }

  // Determine actor's delegating role(s) strictly within the target company/site scope
  const relevantActorRoleIds: number[] = [];
  let actorMaxDelegationRank = 0;

  for (const a of ctx.assignments) {
    const scopeMatches =
      a.scopeType === 'GLOBAL' ||
      (a.scopeType === 'COMPANY' && a.companyId === params.companyId) ||
      (a.scopeType === 'SITE' &&
        params.scopeType === 'SITE' &&
        a.companyId === params.companyId &&
        a.siteId === params.siteId);

    if (scopeMatches && a.permissions.includes(requiredPerm)) {
      relevantActorRoleIds.push(a.roleId);
      if (a.maxDelegationRank > actorMaxDelegationRank) {
        actorMaxDelegationRank = a.maxDelegationRank;
      }
    }
  }

  if (relevantActorRoleIds.length === 0) {
    throw new HttpError(
      403,
      'Forbidden: You do not hold administrative delegation authority for the requested company/site scope.'
    );
  }

  // Hierarchy ceiling: cannot assign/revoke a role at or above own delegation ceiling
  if (Number(targetRole.hierarchy_rank) > actorMaxDelegationRank) {
    throw new HttpError(
      403,
      `Forbidden: Role '${targetRole.name}' exceeds your administrative delegation authority.`
    );
  }

  // Check explicit rbac_delegation_rules (for system roles) or custom-role delegation flag
  const ph = relevantActorRoleIds.map(() => '?').join(',');
  if (Number(targetRole.is_system) === 1) {
    const rule = await db.queryOne<{ allowed_scope_types: string }>(
      `SELECT allowed_scope_types
       FROM rbac_delegation_rules
       WHERE delegator_role_id IN (${ph})
         AND target_role_id = ?
         AND is_active = 1
       LIMIT 1`,
      [...relevantActorRoleIds, targetRole.id]
    );
    if (!rule) {
      throw new HttpError(
        403,
        `Forbidden: Your role is not delegated to manage assignments for '${targetRole.name}'.`
      );
    }
    let allowedScopes: string[] = [];
    try {
      allowedScopes = JSON.parse(rule.allowed_scope_types || '[]');
    } catch {
      allowedScopes = [];
    }
    if (!allowedScopes.includes(params.scopeType)) {
      throw new HttpError(
        403,
        `Forbidden: Your delegation rule does not permit '${params.scopeType}' scope for role '${targetRole.name}'.`
      );
    }
  } else {
    // Custom role: actor must hold can_grant_custom_roles AND every permission in the custom role must be held by actor in that scope!
    const canCustom = await db.queryOne<{ id: number }>(
      `SELECT id FROM rbac_delegation_rules
       WHERE delegator_role_id IN (${ph})
         AND can_grant_custom_roles = 1
         AND is_active = 1
       LIMIT 1`,
      relevantActorRoleIds
    );
    if (!canCustom) {
      throw new HttpError(
        403,
        'Forbidden: Your role is not authorized to assign custom roles.'
      );
    }
    const targetPerms = await db.queryAll<{ code: string; sensitivity: RbacSensitivity }>(
      `SELECT p.code, p.sensitivity
       FROM rbac_role_permissions rp
       INNER JOIN rbac_permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = ?`,
      [targetRole.id]
    );
    for (const tp of targetPerms) {
      if (tp.sensitivity === 'CRITICAL') {
        throw new HttpError(
          403,
          `Forbidden: Custom role '${targetRole.name}' includes CRITICAL permission '${tp.code}' outside delegated authority.`
        );
      }
      const permDecision = evaluatePermission(
        ctx,
        {
          permission: tp.code,
          companyId: params.companyId,
          siteId: params.siteId,
          allowSiteScopedWithinCompany: params.scopeType === 'SITE',
        },
        params.actor
      );
      if (!permDecision.allowed || permDecision.matchedScope === 'DELEGATION') {
        throw new HttpError(
          403,
          `Forbidden: Cannot assign custom role '${targetRole.name}' containing permission '${tp.code}' that you do not directly hold in this scope.`
        );
      }
    }
  }
}

export function getActorMaxDelegationRank(ctx: UserAuthorizationContext | null | undefined): number {
  if (!ctx) return 0;
  if (ctx.isGlobalAdmin) return 100;
  return Number(ctx.maxDelegationRank || 0);
}

/**
 * Stage 1: Centralized Target-User Authority Guard.
 * Protects Global Administrators, global/unassigned identities (company_id IS NULL with no company assignments),
 * higher/peer-rank targets, and multi-company users from unauthorized cross-company administration.
 */
export async function assertActorCanManageTargetUser(
  db: IDatabaseProvider | ITransactionContext,
  params: {
    actor: AuthenticatedUser;
    targetUserId: number;
    requiredPermission: string;
    mode: 'ACCOUNT_WIDE' | 'ROLE_ASSIGNMENT';
    targetCompanyIdForRoleOp?: number | null;
    allowSiteScoped?: boolean;
  }
): Promise<{
  targetUser: {
    id: number;
    username: string;
    role_code: string;
    company_id: number | null;
    employee_id: number | null;
    auth_provider: string;
    is_active: number;
  };
  targetAuthz: UserAuthorizationContext;
  targetCompanies: number[];
}> {
  const actorCtx = params.actor.authz;
  if (!actorCtx) {
    throw new HttpError(403, 'Authorization context unavailable.');
  }

  const targetUser = await db.queryOne<{
    id: number;
    username: string;
    role_code: string;
    company_id: number | null;
    employee_id: number | null;
    auth_provider: string;
    is_active: number;
  }>(
    'SELECT id, username, role_code, company_id, employee_id, auth_provider, is_active FROM users WHERE id = ?',
    [params.targetUserId]
  );
  if (!targetUser) {
    throw new HttpError(404, 'User account not found');
  }

  // Note: resolveUserAuthorizationContext requires IDatabaseProvider; use getActiveDb() if db is a tx
  const targetAuthz = await resolveUserAuthorizationContext(
    params.targetUserId,
    typeof (db as any).withTransaction === 'function' ? (db as IDatabaseProvider) : getActiveDb()
  );

  const targetCompanySet = new Set<number>();
  if (targetUser.company_id !== null && Number(targetUser.company_id) > 0) {
    targetCompanySet.add(Number(targetUser.company_id));
  }
  for (const cid of targetAuthz.authorizedCompanyIds) {
    targetCompanySet.add(Number(cid));
  }
  const targetCompanies = Array.from(targetCompanySet).sort((a, b) => a - b);

  if (actorCtx.isGlobalAdmin) {
    return { targetUser, targetAuthz, targetCompanies };
  }

  // 1. Non-Global Admins can NEVER manage Global Admins or users holding any GLOBAL role/permission
  if (
    targetAuthz.isGlobalAdmin ||
    targetAuthz.globalPermissions.size > 0 ||
    targetAuthz.assignments.some((a) => a.scopeType === 'GLOBAL')
  ) {
    throw new HttpError(
      403,
      'Forbidden: Only a Global Administrator can manage a Global Administrator or global-scoped user account.'
    );
  }

  // 2. Non-Global Admins can NEVER claim, mutate, unlock, or assign roles to unassigned/global identities
  if (targetCompanies.length === 0) {
    throw new HttpError(
      403,
      'Forbidden: Unassigned or global-scope identities without company tenancy can only be managed by a Global Administrator.'
    );
  }

  if (params.mode === 'ACCOUNT_WIDE') {
    // 3. Multi-company target protection: for account-wide mutations (edit, password reset, deactivate, unlock),
    // actor MUST hold the required permission in EVERY company the target user belongs to.
    for (const cid of targetCompanies) {
      const decision = evaluatePermission(
        actorCtx,
        {
          permission: params.requiredPermission,
          companyId: cid,
          allowSiteScopedWithinCompany: Boolean(params.allowSiteScoped),
        },
        params.actor
      );
      if (!decision.allowed) {
        throw new HttpError(
          403,
          `Forbidden: Target user holds access in company #${cid} outside your authorized administrative scope. Account-wide changes require authority across all of the user's companies.`
        );
      }
    }

    // 4. Rank ceiling check for other users: prevent lower/peer-rank admin from resetting/disabling higher-rank admin
    if (Number(params.targetUserId) !== Number(params.actor.id)) {
      const actorMaxDelRank = getActorMaxDelegationRank(actorCtx);
      let targetHighestRank = 0;
      for (const a of targetAuthz.assignments) {
        if (a.hierarchyRank > targetHighestRank) targetHighestRank = a.hierarchyRank;
      }
      if (targetHighestRank > 0 && targetHighestRank > actorMaxDelRank) {
        throw new HttpError(
          403,
          'Forbidden: Target user holds a role rank exceeding your administrative delegation authority.'
        );
      }
    }
  } else {
    // ROLE_ASSIGNMENT mode: target user must ALREADY belong to a company managed by the actor,
    // and for ASSIGN into company C, cannot pull an unrelated Company B user into Company A unless
    // the target already belongs to Company A or actor is authorized over all of target's existing companies.
    const actorAuthorizedOverAllExisting = targetCompanies.every((cid) =>
      actorCtx.authorizedCompanyIds.has(cid)
    );
    const targetAlreadyInOpCompany =
      params.targetCompanyIdForRoleOp !== null &&
      params.targetCompanyIdForRoleOp !== undefined &&
      targetCompanySet.has(Number(params.targetCompanyIdForRoleOp));

    if (!actorAuthorizedOverAllExisting && !targetAlreadyInOpCompany) {
      throw new HttpError(
        403,
        'Forbidden: Target user belongs to another company outside your delegated scope and cannot be assigned or revoked roles here.'
      );
    }
  }

  return { targetUser, targetAuthz, targetCompanies };
}

/**
 * Validates that a role creation or modification does not exceed the caller's
 * direct permission, sensitivity, and delegation-rank ceilings (prevents privilege
 * escalation via custom role crafting or temporary workflow delegations).
 */
export function assertCanGrantPermissionsToRole(
  actor: AuthenticatedUser,
  permissionCodes: string[],
  scopeLevel: RbacScopeLevel,
  requestedHierarchyRank?: number
): void {
  const ctx = actor.authz;
  if (!ctx) throw new HttpError(403, 'Authorization context unavailable.');

  for (const code of permissionCodes) {
    if (!isValidPermissionCode(code)) {
      throw new HttpError(400, `Invalid permission code '${code}'.`);
    }
  }

  if (ctx.isGlobalAdmin) {
    return;
  }

  if (scopeLevel === 'GLOBAL') {
    throw new HttpError(403, 'Forbidden: Only Global Administrators can create or modify GLOBAL roles.');
  }

  const actorMaxDelRank = getActorMaxDelegationRank(ctx);
  if (
    requestedHierarchyRank !== undefined &&
    Number.isFinite(requestedHierarchyRank) &&
    Number(requestedHierarchyRank) > actorMaxDelRank
  ) {
    throw new HttpError(
      403,
      `Forbidden: Requested role hierarchy rank (${requestedHierarchyRank}) exceeds your administrative delegation ceiling (${actorMaxDelRank}).`
    );
  }

  for (const code of permissionCodes) {
    const def = getPermissionDefinition(code)!;
    if (def.scopeRequirement === 'GLOBAL') {
      throw new HttpError(
        403,
        `Forbidden: Global platform permission '${code}' cannot be granted by a non-Global Administrator.`
      );
    }
    if (SENSITIVITY_RANK[def.sensitivity] >= SENSITIVITY_RANK.CRITICAL) {
      throw new HttpError(
        403,
        `Forbidden: CRITICAL permission '${code}' exceeds delegated role-editing authority.`
      );
    }
    if (!ctx.directEffectivePermissions.has(code)) {
      throw new HttpError(
        403,
        `Forbidden: Cannot grant permission '${code}' that your own direct role assignments do not hold (temporary delegations cannot be minted into custom roles).`
      );
    }
  }
}

/**
 * Wave 2E Concurrency-Safe Last-Global-Administrator Guard.
 * Must be called INSIDE a database transaction before revoking a GLOBAL_ADMIN assignment,
 * deactivating the GLOBAL_ADMIN role, or disabling a user who holds GLOBAL_ADMIN.
 */
export async function assertNotRemovingLastGlobalAdminInTx(
  tx: ITransactionContext,
  opts: {
    excludingAssignmentId?: number;
    excludingUserId?: number;
  }
): Promise<void> {
  const whereClauses: string[] = [
    `r.code = 'GLOBAL_ADMIN'`,
    `r.is_active = 1`,
    `a.scope_type = 'GLOBAL'`,
    `a.is_active = 1`,
    `a.revoked_at IS NULL`,
    `u.is_active = 1`,
  ];
  const params: any[] = [];

  if (opts.excludingAssignmentId) {
    whereClauses.push(`a.id <> ?`);
    params.push(opts.excludingAssignmentId);
  }
  if (opts.excludingUserId) {
    whereClauses.push(`u.id <> ?`);
    params.push(opts.excludingUserId);
  }

  const row = await tx.queryOne<{ remaining: number }>(
    `SELECT COUNT(DISTINCT u.id) AS remaining
     FROM rbac_user_role_assignments a
     INNER JOIN rbac_roles r ON r.id = a.role_id
     INNER JOIN users u ON u.id = a.user_id
     WHERE ${whereClauses.join(' AND ')}`,
    params
  );

  if (Number(row?.remaining ?? 0) < 1) {
    throw new HttpError(
      409,
      'LAST_GLOBAL_ADMIN_PROTECTED: Cannot revoke or deactivate the last active Global Administrator.'
    );
  }
}

/**
 * Derives allowed InAsset Hub workspaces strictly from effective RBAC permissions.
 */
export function deriveAllowedAppsFromAuthz(ctx: UserAuthorizationContext | null | undefined): InAssetAppId[] {
  if (!ctx) return [];
  const p = ctx.allEffectivePermissions;
  const apps: InAssetAppId[] = [];

  const hasAny = (codes: string[]) => codes.some((c) => p.has(c));

  if (hasAny(['itam.hardware.read', 'itam.software.read', 'itam.workflows.read', 'itam.incidents.read'])) {
    apps.push('itam');
  }
  if (hasAny(['eam.assets.read', 'eam.meters.read', 'eam.spare_parts.read', 'eam.work_orders.read', 'eam.rma.read'])) {
    apps.push('eam');
  }
  if (
    hasAny([
      'assets.read',
      'catalog.read',
      'contracts.read',
      'procurement.read',
      'budget.read',
      'verification.campaigns.read',
      'reports.operational.read',
      'alerts.read',
    ])
  ) {
    apps.push('operations');
  }
  if (
    hasAny([
      'financial.books.read',
      'financial.profiles.read',
      'financial.depreciation.read',
      'financial.tax.read',
      'financial.close.read',
      'financial.reconciliation.read',
      'disposal.read',
    ])
  ) {
    apps.push('finance');
  }
  if (
    hasAny([
      'users.read',
      'roles.read',
      'roles.review',
      'audit.logs.read',
      'platform.settings.read',
      'platform.secrets.read',
      'platform.db_migration.read',
      'backups.read',
      'master.companies.create',
      'master.companies.update',
      'master.sites.create',
      'master.employees.create',
    ])
  ) {
    apps.push('admin');
  }
  if (hasAny(['portal.my_assets.read', 'verification.self.confirm', 'assets.self.read', 'portal.preferences.manage'])) {
    apps.push('portal');
  }

  return filterAllowedAppsByEdition(apps, getServerEditionProfile());
}

// A-01: lets record-level tenant checks (`assertTenantAccess`, `resolveTenantCompanyId`) confirm that
// the permission the central guard matched for the route also holds in the record's own scope.
registerRoutePermissionEvaluator((user, permission, scope) =>
  evaluatePermission(
    user.authz,
    {
      permission,
      companyId: scope.companyId,
      siteId: scope.siteId,
      requiresCompanyWide: scope.requiresCompanyWide,
      allowSiteScopedWithinCompany: scope.allowSiteScopedWithinCompany,
    },
    user
  ).allowed
);
