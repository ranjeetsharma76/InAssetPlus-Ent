/**
 * AssetPlus Enterprise Edition — Wave 4F Normalized External Identity Mapping Service
 *
 * Separates external identity claims (provider + validated issuer/tenant + immutable subject)
 * from internal AssetPlus user accounts, sessions, and Enterprise RBAC assignments.
 *
 * Security invariants:
 *  - NEVER relies solely on mutable email addresses or display names as the identity key.
 *  - External authentication success NEVER automatically creates accounts, grants data access,
 *    or assigns administrator roles.
 *  - Unmapped external identities are denied access and optionally recorded in an explicit
 *    administrator-reviewed pending-access queue (`pending_external_identities`).
 *  - Revoking an external identity immediately invalidates all active sessions tied to it.
 */

import type { IDatabaseProvider } from '../database/types.ts';
import { AuthenticatedUser, HttpError } from '../authHelpers.ts';
import { resolveUserAuthorizationContext } from '../rbac/authorizationEngine.ts';
import { revokeSessionsForExternalIdentity } from './sessionService.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import type {
  ExternalAuthProviderId,
  ExternalIdentityRecord,
  PendingExternalIdentityRecord,
  VerifiedExternalClaims,
} from './types.ts';

const VALID_EXTERNAL_PROVIDERS = new Set<ExternalAuthProviderId>([
  'IIS_WINDOWS_AUTH',
  'MICROSOFT_ENTRA_OIDC',
  'ADFS_OIDC',
]);

export function assertValidExternalProviderId(
  providerId: string
): asserts providerId is ExternalAuthProviderId {
  if (!VALID_EXTERNAL_PROVIDERS.has(providerId as ExternalAuthProviderId)) {
    throw new HttpError(400, `Unsupported external identity provider '${providerId}'.`);
  }
}

export function normalizeIssuerOrTenant(
  providerId: ExternalAuthProviderId,
  rawIssuerOrTenant: string
): string {
  const trimmed = String(rawIssuerOrTenant || '').trim();
  if (!trimmed || trimmed.length > 250 || /[\r\n\0]/.test(trimmed)) {
    throw new HttpError(400, 'Invalid issuer or tenant identifier.');
  }
  if (providerId === 'IIS_WINDOWS_AUTH') {
    return trimmed.toUpperCase();
  }
  return trimmed.replace(/\/+$/, '').toLowerCase();
}

export function normalizeExternalSubject(
  providerId: ExternalAuthProviderId,
  rawSubject: string
): string {
  const trimmed = String(rawSubject || '').trim();
  if (!trimmed || trimmed.length > 250 || /[\r\n\0]/.test(trimmed)) {
    throw new HttpError(400, 'Invalid external subject identifier.');
  }
  if (providerId === 'IIS_WINDOWS_AUTH') {
    // Normalize DOMAIN\username -> DOMAIN\username (domain uppercase, samAccountName lowercase)
    if (trimmed.includes('\\')) {
      const [dom, user] = trimmed.split('\\');
      if (!dom || !user) throw new HttpError(400, 'Malformed Windows domain identity.');
      return `${dom.trim().toUpperCase()}\\${user.trim().toLowerCase()}`;
    }
    return trimmed.toLowerCase();
  }
  return trimmed;
}

function mapRowToExternalIdentity(row: any): ExternalIdentityRecord {
  let metadata: Record<string, unknown> = {};
  try {
    if (row.metadata_json) metadata = JSON.parse(row.metadata_json);
  } catch {
    metadata = {};
  }
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    username: row.username ?? undefined,
    userDisplayName: row.user_display_name ?? undefined,
    userEmail: row.user_email ?? null,
    userIsActive: row.user_is_active !== undefined ? Boolean(row.user_is_active) : undefined,
    providerId: row.provider_id as ExternalAuthProviderId,
    issuerOrTenant: row.issuer_or_tenant,
    externalSubject: row.external_subject,
    externalUsername: row.external_username ?? null,
    externalEmail: row.external_email ?? null,
    displayName: row.display_name ?? null,
    status: row.status as 'ACTIVE' | 'REVOKED',
    linkedAt: row.linked_at,
    linkedByUserId: row.linked_by_user_id ? Number(row.linked_by_user_id) : null,
    revokedAt: row.revoked_at ?? null,
    revokedByUserId: row.revoked_by_user_id ? Number(row.revoked_by_user_id) : null,
    lastLoginAt: row.last_login_at ?? null,
    metadata,
  };
}

function mapRowToPendingIdentity(row: any): PendingExternalIdentityRecord {
  return {
    id: Number(row.id),
    providerId: row.provider_id as ExternalAuthProviderId,
    issuerOrTenant: row.issuer_or_tenant,
    externalSubject: row.external_subject,
    externalUsername: row.external_username ?? null,
    externalEmail: row.external_email ?? null,
    displayName: row.display_name ?? null,
    status: row.status as 'PENDING' | 'APPROVED' | 'DENIED',
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    attemptCount: Number(row.attempt_count || 1),
    reviewedAt: row.reviewed_at ?? null,
    reviewedByUserId: row.reviewed_by_user_id ? Number(row.reviewed_by_user_id) : null,
    linkedUserId: row.linked_user_id ? Number(row.linked_user_id) : null,
    reviewNotes: row.review_notes ?? null,
  };
}

/**
 * Resolves a cryptographically/channel-verified external identity strictly by
 * (provider_id, issuer_or_tenant, external_subject) to an active internal AssetPlus user.
 *
 * NEVER falls back to matching by email or display name alone.
 * NEVER auto-creates accounts or grants privileges.
 */
export async function resolveVerifiedExternalIdentity(
  db: IDatabaseProvider,
  claims: VerifiedExternalClaims,
  options?: { recordUnmappedAsPending?: boolean; clientIp?: string }
): Promise<{ externalIdentityId: number; userRow: any }> {
  assertValidExternalProviderId(claims.providerId);
  const issuerOrTenant = normalizeIssuerOrTenant(claims.providerId, claims.issuerOrTenant);
  const externalSubject = normalizeExternalSubject(claims.providerId, claims.externalSubject);
  const nowIso = new Date().toISOString();

  const mapping = await db.queryOne<any>(
    `SELECT *
     FROM user_external_identities
     WHERE provider_id = ?
       AND issuer_or_tenant = ?
       AND external_subject = ?
       AND status = 'ACTIVE'`,
    [claims.providerId, issuerOrTenant, externalSubject]
  );

  if (!mapping) {
    if (options?.recordUnmappedAsPending) {
      await recordPendingExternalIdentity(db, {
        ...claims,
        issuerOrTenant,
        externalSubject,
      });
    }
    try {
      await appendAuditLog(db, {
        companyId: null,
        targetType: 'AUTH',
        targetId: 0,
        eventType: 'EXTERNAL_IDENTITY_UNMAPPED_DENIED',
        actorUserId: null,
        occurredAt: nowIso,
        reason: `Denied unmapped external identity (${claims.providerId}, issuer=${issuerOrTenant}, subject=${externalSubject.slice(
          0,
          80
        )}) from ${options?.clientIp || 'unknown'}.`,
      });
    } catch {
      // Non-blocking audit
    }
    throw new HttpError(
      403,
      options?.recordUnmappedAsPending
        ? 'Your external identity was verified, but it is not linked to an authorized AssetPlus account. Your request has been logged for administrator review.'
        : 'Access denied: Your external identity is not mapped to an authorized AssetPlus account. Contact your administrator.'
    );
  }

  const userRow = await db.queryOne<any>(
    `SELECT u.*, c.code as company_code, c.name as company_name
     FROM users u
     LEFT JOIN companies c ON c.id = u.company_id
     WHERE u.id = ?`,
    [mapping.user_id]
  );

  if (!userRow || !userRow.is_active) {
    try {
      await appendAuditLog(db, {
        companyId: null,
        targetType: 'AUTH',
        targetId: Number(mapping.user_id),
        eventType: 'EXTERNAL_LOGIN_INACTIVE_ACCOUNT_DENIED',
        actorUserId: null,
        occurredAt: nowIso,
        reason: `Denied external sign-in (${claims.providerId}) because internal account #${mapping.user_id} is disabled or missing.`,
      });
    } catch {
      // Non-blocking audit
    }
    throw new HttpError(
      403,
      'Access denied: The linked internal AssetPlus account is disabled or inactive. Contact your administrator.'
    );
  }

  return {
    externalIdentityId: Number(mapping.id),
    userRow,
  };
}

async function recordPendingExternalIdentity(
  db: IDatabaseProvider,
  claims: VerifiedExternalClaims
): Promise<void> {
  const nowIso = new Date().toISOString();
  const existing = await db.queryOne<{ id: number; status: string; attempt_count: number }>(
    `SELECT id, status, attempt_count
     FROM pending_external_identities
     WHERE provider_id = ? AND issuer_or_tenant = ? AND external_subject = ?`,
    [claims.providerId, claims.issuerOrTenant, claims.externalSubject]
  );

  if (existing) {
    await db.execute(
      `UPDATE pending_external_identities
       SET external_username = COALESCE(?, external_username),
           external_email = COALESCE(?, external_email),
           display_name = COALESCE(?, display_name),
           last_seen_at = ?,
           attempt_count = attempt_count + 1
       WHERE id = ?`,
      [
        claims.externalUsername || null,
        claims.externalEmail || null,
        claims.displayName || null,
        nowIso,
        existing.id,
      ]
    );
  } else {
    await db.execute(
      `INSERT INTO pending_external_identities (
         provider_id, issuer_or_tenant, external_subject, external_username,
         external_email, display_name, status, first_seen_at, last_seen_at, attempt_count
       ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, 1)`,
      [
        claims.providerId,
        claims.issuerOrTenant,
        claims.externalSubject,
        claims.externalUsername || null,
        claims.externalEmail || null,
        claims.displayName || null,
        nowIso,
        nowIso,
      ]
    );
  }
}

async function assertActorCanManageTargetUserIdentity(
  db: IDatabaseProvider,
  actor: AuthenticatedUser,
  targetUserId: number
): Promise<{ id: number; username: string; company_id: number | null; is_active: number }> {
  const targetUser = await db.queryOne<{
    id: number;
    username: string;
    company_id: number | null;
    is_active: number;
  }>('SELECT id, username, company_id, is_active FROM users WHERE id = ?', [targetUserId]);

  if (!targetUser) {
    throw new HttpError(404, 'Target internal user account not found.');
  }

  const targetAuthz = await resolveUserAuthorizationContext(targetUserId, db);
  if (targetAuthz.isGlobalAdmin && !actor.authz?.isGlobalAdmin) {
    throw new HttpError(
      403,
      'Forbidden: Only a Global Administrator can link or revoke external identities on a Global Administrator account.'
    );
  }

  if (!actor.authz?.isGlobalAdmin) {
    const actorAuthz = actor.authz;
    if (!actorAuthz) {
      throw new HttpError(403, 'Forbidden: Missing resolved RBAC authorization context.');
    }

    // Target must have at least one company scope and EVERY company accessible to target must be
    // within the actor's authorized companies (blocks cross-company account takeover of multi-company users).
    const targetCompanyIds = new Set<number>(targetAuthz.authorizedCompanyIds);
    if (targetUser.company_id) targetCompanyIds.add(Number(targetUser.company_id));

    if (targetCompanyIds.size === 0 || targetAuthz.globalPermissions.size > 0) {
      throw new HttpError(
        403,
        'Forbidden: Only a Global Administrator can manage external identities for globally scoped accounts.'
      );
    }

    for (const cid of targetCompanyIds) {
      const actorHasCompanyUsersUpdate =
        actorAuthz.companyPermissions.get(cid)?.has('users.update') ||
        actorAuthz.globalPermissions.has('users.update') ||
        actorAuthz.globalPermissions.has('platform.settings.update');
      if (!actorHasCompanyUsersUpdate) {
        throw new HttpError(
          403,
          'Forbidden: Cannot manage external identity links for users who hold access outside your authorized company scope.'
        );
      }

      // Enforce RBAC hierarchy ceiling: actor cannot link/revoke an identity onto a peer or higher-ranked user
      // (prevents vertical privilege escalation such as Site Admin taking over Company Admin).
      const actorRank = Math.max(
        actorAuthz.maxGlobalRank || 0,
        actorAuthz.maxCompanyRank.get(cid) || 0
      );
      const targetCompanyRank = targetAuthz.maxCompanyRank.get(cid) || 0;
      const targetSiteMaxRank = targetAuthz.assignments
        .filter((a) => a.companyId === cid)
        .reduce((max, a) => Math.max(max, a.hierarchyRank || 0), 0);
      const targetEffectiveRank = Math.max(
        targetAuthz.maxGlobalRank || 0,
        targetCompanyRank,
        targetSiteMaxRank
      );

      if (targetUserId !== actor.id && targetEffectiveRank >= actorRank) {
        throw new HttpError(
          403,
          'Forbidden: Cannot manage external identity links for an account with equal or higher RBAC privilege rank.'
        );
      }
    }
  }

  return targetUser;
}

export async function linkExternalIdentityToUser(
  db: IDatabaseProvider,
  params: {
    actor: AuthenticatedUser;
    userId: number;
    providerId: string;
    issuerOrTenant: string;
    externalSubject: string;
    externalUsername?: string | null;
    externalEmail?: string | null;
    displayName?: string | null;
    pendingId?: number | null;
    metadata?: Record<string, unknown>;
  }
): Promise<ExternalIdentityRecord> {
  assertValidExternalProviderId(params.providerId);
  const issuerOrTenant = normalizeIssuerOrTenant(params.providerId, params.issuerOrTenant);
  const externalSubject = normalizeExternalSubject(params.providerId, params.externalSubject);
  const targetUser = await assertActorCanManageTargetUserIdentity(db, params.actor, params.userId);

  if (!targetUser.is_active) {
    throw new HttpError(400, 'Cannot link an external identity to a deactivated internal account.');
  }

  const nowIso = new Date().toISOString();

  const insertedId = await db.withTransaction(async (tx) => {
    const conflict = await tx.queryOne<{ id: number; user_id: number }>(
      `SELECT id, user_id
       FROM user_external_identities
       WHERE provider_id = ? AND issuer_or_tenant = ? AND external_subject = ? AND status = 'ACTIVE'`,
      [params.providerId, issuerOrTenant, externalSubject]
    );
    if (conflict) {
      throw new HttpError(
        409,
        conflict.user_id === params.userId
          ? 'This external identity is already actively linked to this user account.'
          : 'Conflict: This external identity is already actively assigned to another internal user account.'
      );
    }

    const newId = await tx.executeInsert(
      `INSERT INTO user_external_identities (
         user_id, provider_id, issuer_or_tenant, external_subject,
         external_username, external_email, display_name, status,
         linked_at, linked_by_user_id, metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
      [
        params.userId,
        params.providerId,
        issuerOrTenant,
        externalSubject,
        params.externalUsername?.trim() || null,
        params.externalEmail?.trim() || null,
        params.displayName?.trim() || null,
        nowIso,
        params.actor.id,
        JSON.stringify(params.metadata || {}),
      ]
    );

    if (params.pendingId) {
      await tx.execute(
        `UPDATE pending_external_identities
         SET status = 'APPROVED', reviewed_at = ?, reviewed_by_user_id = ?, linked_user_id = ?, review_notes = ?
         WHERE id = ?`,
        [
          nowIso,
          params.actor.id,
          params.userId,
          `Linked to internal user '${targetUser.username}' by ${params.actor.username}`,
          params.pendingId,
        ]
      );
    } else {
      await tx.execute(
        `UPDATE pending_external_identities
         SET status = 'APPROVED', reviewed_at = ?, reviewed_by_user_id = ?, linked_user_id = ?
         WHERE provider_id = ? AND issuer_or_tenant = ? AND external_subject = ? AND status = 'PENDING'`,
        [nowIso, params.actor.id, params.userId, params.providerId, issuerOrTenant, externalSubject]
      );
    }

    await appendAuditLog(tx, {
      companyId: targetUser.company_id,
      targetType: 'USER_IDENTITY',
      targetId: Number(newId),
      eventType: 'EXTERNAL_IDENTITY_LINKED',
      actorUserId: params.actor.id,
      occurredAt: nowIso,
      reason: `Linked external identity (${params.providerId}, issuer=${issuerOrTenant}, subject=${externalSubject}) to internal user '${targetUser.username}' (#${targetUser.id}).`,
    });

    return Number(newId);
  });

  const row = await db.queryOne<any>(
    `SELECT uei.*, u.username, u.display_name as user_display_name, u.email as user_email, u.is_active as user_is_active
     FROM user_external_identities uei
     JOIN users u ON u.id = uei.user_id
     WHERE uei.id = ?`,
    [insertedId]
  );
  return mapRowToExternalIdentity(row);
}

export async function revokeExternalIdentityLink(
  db: IDatabaseProvider,
  params: {
    actor: AuthenticatedUser;
    identityId: number;
    reason?: string;
  }
): Promise<{ identityId: number; revokedSessionsCount: number }> {
  const existing = await db.queryOne<any>(
    'SELECT * FROM user_external_identities WHERE id = ?',
    [params.identityId]
  );
  if (!existing) {
    throw new HttpError(404, 'External identity link not found.');
  }
  if (existing.status === 'REVOKED') {
    return { identityId: params.identityId, revokedSessionsCount: 0 };
  }

  const targetUser = await assertActorCanManageTargetUserIdentity(
    db,
    params.actor,
    Number(existing.user_id)
  );
  const nowIso = new Date().toISOString();

  let revokedSessionsCount = 0;
  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE user_external_identities
       SET status = 'REVOKED', revoked_at = ?, revoked_by_user_id = ?
       WHERE id = ?`,
      [nowIso, params.actor.id, params.identityId]
    );

    revokedSessionsCount = await revokeSessionsForExternalIdentity(tx, params.identityId);

    await appendAuditLog(tx, {
      companyId: targetUser.company_id,
      targetType: 'USER_IDENTITY',
      targetId: params.identityId,
      eventType: 'EXTERNAL_IDENTITY_REVOKED',
      actorUserId: params.actor.id,
      occurredAt: nowIso,
      reason: `Revoked external identity (${existing.provider_id}, subject=${existing.external_subject}) from user '${targetUser.username}'. Active sessions revoked: ${revokedSessionsCount}.${
        params.reason ? ` Note: ${params.reason.slice(0, 200)}` : ''
      }`,
    });
  });

  return { identityId: params.identityId, revokedSessionsCount };
}

export async function listExternalIdentities(
  db: IDatabaseProvider,
  filters?: {
    actor?: AuthenticatedUser;
    userId?: number;
    providerId?: ExternalAuthProviderId;
    includeRevoked?: boolean;
  }
): Promise<ExternalIdentityRecord[]> {
  const clauses: string[] = ['1=1'];
  const params: any[] = [];

  if (filters?.userId) {
    clauses.push('uei.user_id = ?');
    params.push(filters.userId);
  }
  if (filters?.providerId) {
    clauses.push('uei.provider_id = ?');
    params.push(filters.providerId);
  }
  if (!filters?.includeRevoked) {
    clauses.push(`uei.status = 'ACTIVE'`);
  }

  const actor = filters?.actor;
  if (actor && !actor.authz?.isGlobalAdmin) {
    const allowedCompanies = Array.from(actor.authz?.authorizedCompanyIds || []);
    if (allowedCompanies.length === 0) {
      return [];
    }
    const ph = allowedCompanies.map(() => '?').join(',');
    clauses.push(`u.company_id IN (${ph})`);
    params.push(...allowedCompanies);
    // Never expose Global Administrator identity links to non-Global Administrators
    clauses.push(
      `NOT EXISTS (
         SELECT 1 FROM rbac_user_role_assignments ura
         JOIN rbac_roles r ON r.id = ura.role_id
         WHERE ura.user_id = u.id AND ura.is_active = 1 AND r.code = 'GLOBAL_ADMIN'
       )`
    );
  }

  const rows = await db.queryAll<any>(
    `SELECT uei.*, u.username, u.display_name as user_display_name, u.email as user_email, u.is_active as user_is_active
     FROM user_external_identities uei
     JOIN users u ON u.id = uei.user_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY uei.status ASC, uei.linked_at DESC`,
    params
  );

  return rows.map(mapRowToExternalIdentity);
}

export async function listPendingExternalIdentities(
  db: IDatabaseProvider,
  statusFilter: 'PENDING' | 'ALL' = 'PENDING'
): Promise<PendingExternalIdentityRecord[]> {
  const sql =
    statusFilter === 'ALL'
      ? 'SELECT * FROM pending_external_identities ORDER BY last_seen_at DESC'
      : `SELECT * FROM pending_external_identities WHERE status = 'PENDING' ORDER BY last_seen_at DESC`;
  const rows = await db.queryAll<any>(sql);
  return rows.map(mapRowToPendingIdentity);
}

export async function denyPendingExternalIdentity(
  db: IDatabaseProvider,
  params: {
    actor: AuthenticatedUser;
    pendingId: number;
    notes?: string;
  }
): Promise<void> {
  const row = await db.queryOne<any>('SELECT * FROM pending_external_identities WHERE id = ?', [
    params.pendingId,
  ]);
  if (!row) {
    throw new HttpError(404, 'Pending external identity request not found.');
  }
  const nowIso = new Date().toISOString();
  await db.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE pending_external_identities
       SET status = 'DENIED', reviewed_at = ?, reviewed_by_user_id = ?, review_notes = ?
       WHERE id = ?`,
      [nowIso, params.actor.id, params.notes?.slice(0, 400) || 'Denied by administrator', params.pendingId]
    );
    await appendAuditLog(tx, {
      companyId: null,
      targetType: 'USER_IDENTITY',
      targetId: params.pendingId,
      eventType: 'EXTERNAL_IDENTITY_PENDING_DENIED',
      actorUserId: params.actor.id,
      occurredAt: nowIso,
      reason: `Denied pending external identity (${row.provider_id}, subject=${row.external_subject}) by ${params.actor.username}.`,
    });
  });
}
