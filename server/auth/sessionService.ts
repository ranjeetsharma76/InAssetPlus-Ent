/**
 * AssetPlus Enterprise Edition — Wave 4 Centralized Session Service
 *
 * Unifies application session issuance, session rotation (session fixation defense),
 * RBAC context hydration, and provider/identity-scoped session revocation across all
 * four authentication providers (Local, IIS Windows Auth, Microsoft Entra ID, AD FS).
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { IDatabaseProvider, ITransactionContext } from '../database/types.ts';
import {
  generateSessionPublicId,
  getCookieOptions,
  hashSessionToken,
} from '../middleware/authMiddleware.ts';
import { getSecurityPolicySettings } from '../security/passwordPolicy.ts';
import {
  deriveAllowedAppsFromAuthz,
  resolveUserAuthorizationContext,
  serializeAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import { HttpError } from '../authHelpers.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import type { EnterpriseAuthProviderId } from './types.ts';

export interface IssueSessionParams {
  db: IDatabaseProvider;
  req: Request;
  res: Response;
  userRow: any;
  authProvider: EnterpriseAuthProviderId;
  externalIdentityId?: number | null;
  isEmergencySession?: boolean;
  auditEventType?: string;
  auditReason?: string;
  resetLocalLockout?: boolean;
}

export interface IssuedSessionResult {
  user: Record<string, any>;
  sessionToken: string;
  sessionPublicId: string;
  authProvider: EnterpriseAuthProviderId;
  expiresAt: string;
  absoluteExpiresAt: string;
}

export function resolveRequestClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || '127.0.0.1';
}

export function extractPresentedSessionToken(req: Request): string | null {
  const authHeader = req.headers['authorization'];
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : null;
  const headerSessionToken =
    typeof req.headers['x-inasset-session-token'] === 'string'
      ? req.headers['x-inasset-session-token'].trim()
      : null;
  const cookieSessionToken = req.cookies?.['InAsset.Auth.SessionToken'] || null;
  return bearerToken || headerSessionToken || cookieSessionToken || null;
}

/**
 * Issues a fresh digest-backed application session after verifying the internal user is active,
 * resolving authoritative Enterprise RBAC permissions, enforcing Emergency Maintenance mode,
 * and revoking any prior session presented on the same request (session fixation protection).
 */
export async function issueApplicationSession(
  params: IssueSessionParams
): Promise<IssuedSessionResult> {
  const {
    db,
    req,
    res,
    userRow,
    authProvider,
    externalIdentityId = null,
    isEmergencySession = false,
    auditEventType = 'LOGIN_SUCCESS',
    resetLocalLockout = false,
  } = params;

  if (!userRow || !userRow.is_active) {
    throw new HttpError(403, 'Account is disabled or inactive. Contact your administrator.');
  }

  const policy = await getSecurityPolicySettings(db);
  const authz = await resolveUserAuthorizationContext(Number(userRow.id), db);

  if (policy.emergencyMaintenanceMode && !authz.isGlobalAdmin) {
    throw new HttpError(
      403,
      'Emergency Maintenance Lockout is active. Non-administrator access is temporarily restricted.'
    );
  }

  // Ensure the internal account has at least one active RBAC assignment (external auth alone never grants access)
  if (!authz.isGlobalAdmin && authz.assignments.length === 0) {
    throw new HttpError(
      403,
      'Your account has no active Enterprise RBAC role assignments. Contact your administrator.'
    );
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const clientIp = resolveRequestClientIp(req);
  const clientUserAgent = String(req.headers['user-agent'] || 'Corporate Browser Client').slice(0, 500);

  const sessionToken = `sess_${crypto.randomBytes(24).toString('hex')}`;
  const sessionTokenHash = hashSessionToken(sessionToken);
  const sessionPublicId = generateSessionPublicId();

  const idleTimeoutMs = policy.sessionTimeoutMinutes * 60_000;
  const absoluteLifetimeMs = policy.absoluteSessionHours * 3_600_000;
  const effectiveInitialTtlMs = Math.min(idleTimeoutMs, absoluteLifetimeMs);
  const expiresAt = new Date(nowMs + effectiveInitialTtlMs).toISOString();
  const absoluteExpiresAt = new Date(nowMs + absoluteLifetimeMs).toISOString();

  // Session fixation protection: revoke any prior presented session token before binding the new one
  const priorToken = extractPresentedSessionToken(req);
  const priorTokenHash = priorToken ? hashSessionToken(priorToken) : null;

  const auditReason =
    params.auditReason ||
    `Authenticated session ${sessionPublicId} established via ${authProvider}${
      isEmergencySession ? ' (protected local emergency administrator)' : ''
    } from ${clientIp}`;

  await db.withTransaction(async (tx) => {
    if (priorTokenHash) {
      await tx.execute(
        'UPDATE user_sessions SET revoked_at = ? WHERE session_token_hash = ? AND revoked_at IS NULL',
        [nowIso, priorTokenHash]
      );
    }

    if (resetLocalLockout) {
      await tx.execute(
        'UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
        [nowIso, userRow.id]
      );
    }

    if (externalIdentityId) {
      await tx.execute(
        'UPDATE user_external_identities SET last_login_at = ? WHERE id = ?',
        [nowIso, externalIdentityId]
      );
    }

    await tx.execute(
      `INSERT INTO user_sessions (
         user_id, session_token, session_token_hash, session_public_id,
         ip_address, user_agent, created_at, last_seen_at, expires_at, absolute_expires_at,
         auth_provider, external_identity_id, is_emergency_session
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userRow.id,
        sessionTokenHash,
        sessionTokenHash,
        sessionPublicId,
        clientIp,
        clientUserAgent,
        nowIso,
        nowIso,
        expiresAt,
        absoluteExpiresAt,
        authProvider,
        externalIdentityId,
        isEmergencySession ? 1 : 0,
      ]
    );

    await appendAuditLog(tx, {
      companyId: null,
      targetType: 'AUTH',
      targetId: Number(userRow.id),
      eventType: auditEventType,
      actorUserId: Number(userRow.id),
      occurredAt: nowIso,
      reason: auditReason,
    });
  });

  const cookieOpts = getCookieOptions(req);
  res.cookie('InAsset.Auth.SessionToken', sessionToken, {
    ...cookieOpts,
    maxAge: effectiveInitialTtlMs,
  });
  res.clearCookie('InAsset.Auth.UserId', cookieOpts);

  const { password_hash: _ph, app_access_json: _aa, ...sanitizedUser } = userRow;
  const authzSummary = serializeAuthorizationContext(authz);
  const derivedApps = deriveAllowedAppsFromAuthz(authz);

  return {
    user: {
      ...sanitizedUser,
      must_change_password: Boolean(userRow.must_change_password),
      failed_login_count: 0,
      locked_until: null,
      active_auth_provider: authProvider,
      is_emergency_session: isEmergencySession,
      app_access: derivedApps,
      authzSummary,
    },
    sessionToken,
    sessionPublicId,
    authProvider,
    expiresAt,
    absoluteExpiresAt,
  };
}

/**
 * Immediately revokes all active sessions created through a specific authentication provider
 * (called when a provider is disabled or its trust boundary changes).
 */
export async function revokeSessionsForAuthProvider(
  dbOrTx: IDatabaseProvider | ITransactionContext,
  providerId: EnterpriseAuthProviderId,
  options?: { excludeSessionId?: number | null; preserveEmergencySessions?: boolean }
): Promise<number> {
  const nowIso = new Date().toISOString();
  let sql = `UPDATE user_sessions SET revoked_at = ? WHERE auth_provider = ? AND revoked_at IS NULL`;
  const params: any[] = [nowIso, providerId];

  if (options?.excludeSessionId && options.excludeSessionId > 0) {
    sql += ` AND id != ?`;
    params.push(options.excludeSessionId);
  }
  if (options?.preserveEmergencySessions) {
    sql += ` AND COALESCE(is_emergency_session, 0) = 0`;
  }

  const result = await dbOrTx.execute(sql, params);
  return Number((result as any)?.changes ?? (result as any)?.rowsAffected ?? 0);
}

/**
 * Immediately revokes all active sessions tied to a revoked external identity link.
 */
export async function revokeSessionsForExternalIdentity(
  dbOrTx: IDatabaseProvider | ITransactionContext,
  externalIdentityId: number
): Promise<number> {
  const nowIso = new Date().toISOString();
  const result = await dbOrTx.execute(
    'UPDATE user_sessions SET revoked_at = ? WHERE external_identity_id = ? AND revoked_at IS NULL',
    [nowIso, externalIdentityId]
  );
  return Number((result as any)?.changes ?? (result as any)?.rowsAffected ?? 0);
}
