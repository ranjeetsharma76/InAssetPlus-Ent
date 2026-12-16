/**
 * Authentication, Session Hydration, RBAC & InAsset Hub App-Entitlement Middlewares
 */

import { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { getActiveDb } from '../database/providerRegistry.ts';
import { DatabaseProviderUnavailableError } from '../database/types.ts';
import {
  AuthenticatedUser,
  InAssetAppId,
  hasAnyAppAccess,
} from '../authHelpers.ts';
import { getSecurityPolicySettings } from '../security/passwordPolicy.ts';
import {
  deriveAllowedAppsFromAuthz,
  evaluatePermission,
  resolveUserAuthorizationContext,
  serializeAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import { apiRbacGuard, extractAndValidateRequestScope } from '../rbac/routeAuthorizationRegistry.ts';

const SCRYPT_PREFIX = 'scrypt$';
const SCRYPT_KEYLEN = 64;

// Audit A-18: new hashes keep the password exactly as typed (no trimming). Hashes created before
// this change were made from the trimmed password, so verification also accepts the trimmed form.
function passwordCandidates(input: string): string[] {
  const trimmed = input.trim();
  return trimmed && trimmed !== input ? [input, trimmed] : [input];
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}

export function needsPasswordRehash(storedHash: string | null | undefined): boolean {
  return !storedHash || !storedHash.startsWith(SCRYPT_PREFIX);
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  try {
    const aBuf = Buffer.from(aHex, 'hex');
    const bBuf = Buffer.from(bHex, 'hex');
    if (aBuf.length !== bBuf.length || aBuf.length === 0) return false;
    return crypto.timingSafeEqual(aBuf, bBuf);
  } catch {
    return false;
  }
}

export type PasswordHashFormat =
  | 'scrypt'
  | 'legacy_pbkdf2_placeholder'
  | 'legacy_unsalted_sha256'
  | 'empty'
  | 'unknown';

export function classifyPasswordHashFormat(storedHash: string | null | undefined): PasswordHashFormat {
  if (!storedHash || !storedHash.trim()) return 'empty';
  if (storedHash.startsWith(SCRYPT_PREFIX)) {
    const parts = storedHash.split('$');
    if (
      parts.length === 3 &&
      /^[0-9a-f]{32}$/i.test(parts[1]) &&
      /^[0-9a-f]{128}$/i.test(parts[2])
    ) {
      return 'scrypt';
    }
    return 'unknown';
  }
  if (storedHash === 'pbkdf2_test_hash') return 'legacy_pbkdf2_placeholder';
  if (/^[0-9a-f]{64}$/i.test(storedHash)) return 'legacy_unsalted_sha256';
  return 'unknown';
}

export function hashSessionToken(rawToken: string): string {
  return `sha256$${crypto.createHash('sha256').update(rawToken).digest('hex')}`;
}

export function generateSessionPublicId(): string {
  return `sid_${crypto.randomBytes(12).toString('hex')}`;
}

export function verifyPassword(inputPassword: string, storedHash: string): boolean {
  if (typeof inputPassword !== 'string' || typeof storedHash !== 'string') return false;
  if (!inputPassword || !storedHash) return false;

  // Strictly accept ONLY modern salted scrypt format: scrypt$<32-hex-salt>$<128-hex-derived>
  // All legacy placeholders (e.g. pbkdf2_test_hash), unsalted hashes, and unknown formats are rejected.
  if (!storedHash.startsWith(SCRYPT_PREFIX)) {
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!/^[0-9a-f]{32}$/i.test(salt) || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
    return false;
  }

  try {
    for (const candidate of passwordCandidates(inputPassword)) {
      const derivedHex = crypto.scryptSync(candidate, salt, SCRYPT_KEYLEN).toString('hex');
      if (timingSafeHexEqual(derivedHex, expectedHex)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// A-08: non-blocking variants for request paths. scryptSync takes ~50-100 ms of CPU on the
// event loop; under a burst of sign-ins it froze every other request. Same algorithm, salt
// format and parameters, so stored hashes are fully compatible in both directions.
// ---------------------------------------------------------------------------

function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derived) => (err ? reject(err) : resolve(derived)));
  });
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, SCRYPT_KEYLEN)).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}

export async function verifyPasswordAsync(inputPassword: string, storedHash: string): Promise<boolean> {
  if (typeof inputPassword !== 'string' || typeof storedHash !== 'string') return false;
  if (!inputPassword || !storedHash) return false;
  if (!storedHash.startsWith(SCRYPT_PREFIX)) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!/^[0-9a-f]{32}$/i.test(salt) || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
    return false;
  }
  try {
    for (const candidate of passwordCandidates(inputPassword)) {
      const derivedHex = (await scryptAsync(candidate, salt, SCRYPT_KEYLEN)).toString('hex');
      if (timingSafeHexEqual(derivedHex, expectedHex)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Equal-cost dummy derivation for unknown/locked accounts (timing equalisation), off the event loop. */
export async function runDummyScryptAsync(passwordInput: string, dummySalt: string): Promise<void> {
  try {
    await scryptAsync(String(passwordInput || '').slice(0, 128), dummySalt, SCRYPT_KEYLEN);
  } catch {
    // Timing equalisation only
  }
}

export function getCookieOptions(req: Request) {
  // Rely strictly on Express req.secure (only honors X-Forwarded-Proto when trust proxy trusts the peer)
  const isHttps = Boolean(req.secure);
  // A-06: SameSite=None is only needed when the app is embedded in a cross-site iframe.
  // Set ASSETPLUS_COOKIE_SAMESITE=lax (recommended for IIS/intranet installs) or strict to tighten it.
  // Unset keeps the previous behaviour (None on HTTPS, Lax on HTTP).
  const configured = String(process.env.ASSETPLUS_COOKIE_SAMESITE || '').trim().toLowerCase();
  const sameSite: 'none' | 'lax' | 'strict' =
    configured === 'lax' || configured === 'strict'
      ? configured
      : configured === 'none'
      ? isHttps
        ? 'none'
        : 'lax'
      : isHttps
      ? 'none'
      : 'lax';
  return {
    httpOnly: true,
    sameSite,
    secure: isHttps,
    partitioned: isHttps && sameSite === 'none',
    path: '/',
  };
}

export async function sessionHydrationMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers['authorization'];
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null;
    const headerSessionToken =
      typeof req.headers['x-inasset-session-token'] === 'string'
        ? req.headers['x-inasset-session-token'].trim()
        : null;
    const cookieSessionToken = req.cookies['InAsset.Auth.SessionToken'] || null;

    const sessionToken = bearerToken || headerSessionToken || cookieSessionToken;
    (req as any).authTransport = bearerToken
      ? 'bearer'
      : headerSessionToken
      ? 'header'
      : cookieSessionToken
      ? 'cookie'
      : 'none';
    const cookieOpts = getCookieOptions(req);

    const lowerPath = req.path.toLowerCase();
    if (
      !sessionToken ||
      lowerPath.startsWith('/api/provisioning/') ||
      lowerPath === '/api/provisioning' ||
      sessionToken.startsWith('prov_setup_') ||
      sessionToken.startsWith('prov_recov_')
    ) {
      (req as any).user = null;
      return next();
    }

    const activeDb = getActiveDb();
    const sessionTokenHash = hashSessionToken(sessionToken);
    const activeSessionRow = await activeDb.queryOne<any>(
      `SELECT id, user_id, session_public_id, session_token_hash, created_at, last_seen_at, expires_at, absolute_expires_at, revoked_at
       FROM user_sessions
       WHERE session_token_hash = ?`,
      [sessionTokenHash]
    );

    if (!activeSessionRow) {
      if (cookieSessionToken && cookieSessionToken === sessionToken) {
        res.clearCookie('InAsset.Auth.SessionToken', cookieOpts);
        res.clearCookie('InAsset.Auth.UserId', cookieOpts);
      }
      (req as any).user = null;
      return next();
    }

    const policy = await getSecurityPolicySettings(activeDb);
    const idleTimeoutMs = policy.sessionTimeoutMinutes * 60_000;
    const absoluteLifetimeMs = policy.absoluteSessionHours * 3_600_000;

    const nowMs = Date.now();
    const createdMs = new Date(activeSessionRow.created_at).getTime();
    const lastSeenMs = new Date(activeSessionRow.last_seen_at || activeSessionRow.created_at).getTime();
    const storedExpiresMs = new Date(activeSessionRow.expires_at).getTime();
    const absoluteDeadlineMs = activeSessionRow.absolute_expires_at
      ? new Date(activeSessionRow.absolute_expires_at).getTime()
      : createdMs + absoluteLifetimeMs;
    const effectiveIdleDeadlineMs = Math.min(storedExpiresMs, lastSeenMs + idleTimeoutMs);

    const isRevoked = Boolean(activeSessionRow.revoked_at);
    const isExpired = nowMs >= effectiveIdleDeadlineMs || nowMs >= absoluteDeadlineMs;

    if (isRevoked || isExpired) {
      if (cookieSessionToken && cookieSessionToken === sessionToken) {
        res.clearCookie('InAsset.Auth.SessionToken', cookieOpts);
        res.clearCookie('InAsset.Auth.UserId', cookieOpts);
      }
      (req as any).user = null;
      (req as any).sessionRevoked = true;
      (req as any).sessionExpired = !isRevoked && isExpired;
      return next();
    }

    const currentId = activeSessionRow.user_id;
    (req as any).currentSessionId = activeSessionRow.id;
    (req as any).currentSessionPublicId = activeSessionRow.session_public_id ?? null;
    (req as any).currentSessionTokenHash = sessionTokenHash;

    // Controlled sliding activity update: avoid excessive DB writes during rapid SPA bursts
    // while keeping DB-backed expiration accurate across multi-instance deployments.
    const nextIdleExpiresMs = Math.min(nowMs + idleTimeoutMs, absoluteDeadlineMs);
    const writeThrottleMs = Math.min(30_000, Math.max(5_000, Math.floor(idleTimeoutMs / 4)));
    if (nowMs - lastSeenMs >= writeThrottleMs || Math.abs(nextIdleExpiresMs - storedExpiresMs) >= 30_000) {
      await activeDb.execute(
        'UPDATE user_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?',
        [new Date(nowMs).toISOString(), new Date(nextIdleExpiresMs).toISOString(), activeSessionRow.id]
      );
    }

    if (currentId && !isNaN(currentId) && currentId > 0) {
      const userRow = await activeDb.queryOne<AuthenticatedUser & { app_access_json?: string | null }>(
        `SELECT u.id, u.company_id, u.username, u.display_name, u.role_code, u.sub_role,
                u.employee_id, u.email, u.auth_provider, u.ad_domain, u.ad_upn, u.is_active,
                COALESCE(u.must_change_password, 0) as must_change_password,
                u.app_access_json,
                c.code as company_code, c.name as company_name
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.id = ? AND u.is_active = 1`,
        [currentId]
      );

      if (userRow) {
        const { app_access_json: _legacyApps, ...restUser } = userRow;
        const authz = await resolveUserAuthorizationContext(userRow.id, activeDb);
        const authzSummary = serializeAuthorizationContext(authz);
        const derivedApps = deriveAllowedAppsFromAuthz(authz);
        const hydratedUser: AuthenticatedUser = {
          ...restUser,
          must_change_password: Boolean(userRow.must_change_password),
          app_access: derivedApps,
          authz,
          authzSummary,
        };
        if (policy.emergencyMaintenanceMode && !authz.isGlobalAdmin) {
          (req as any).maintenanceBlocked = true;
          (req as any).user = null;
        } else {
          (req as any).user = hydratedUser;
        }
      } else {
        (req as any).user = null;
      }
    } else {
      (req as any).user = null;
    }

    return next();
  } catch (err) {
    if (err instanceof DatabaseProviderUnavailableError) {
      if (req.path.toLowerCase().startsWith('/api/')) {
        return res.status(503).json({
          error: err.message,
          code: 'DB_PROVIDER_UNAVAILABLE',
        });
      }
      (req as any).user = null;
      return next();
    }
    return next(err);
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const user = req.user!;
  if (!user) {
    if ((req as any).maintenanceBlocked) {
      return res
        .status(403)
        .json({ error: 'Emergency Maintenance Lockout is active. Non-administrator access is temporarily restricted.' });
    }
    return res.status(401).json({ error: 'Authentication required. Please log in to proceed.' });
  }
  next();
}

/**
 * Compatibility middleware delegating strictly to Enterprise RBAC role assignments (no legacy `users.role_code` fallback).
 */
export function requireRole(...allowedRoles: string[]) {
  const legacyToRbacMap: Record<string, string[]> = {
    Administrator: ['GLOBAL_ADMIN'],
    Finance: ['FINANCE_MANAGER', 'ACCOUNTANT'],
    AssetManager: ['ASSET_MANAGER', 'IT_ASSET_MANAGER', 'MAINTENANCE_MANAGER', 'PROCUREMENT_MANAGER', 'VERIFICATION_MANAGER'],
    Viewer: ['VIEWER', 'AUDITOR', 'EMPLOYEE_CUSTODIAN'],
  };
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user ?? null;
    if (!user || !user.authz) {
      return res.status(401).json({ error: 'Authentication required. Please log in to proceed.' });
    }
    if (user.authz.isGlobalAdmin) {
      return next();
    }
    const expandedCodes = new Set<string>();
    for (const r of allowedRoles) {
      expandedCodes.add(r);
      for (const mapped of legacyToRbacMap[r] || []) {
        expandedCodes.add(mapped);
      }
    }
    const hasMatch = user.authz.assignments.some((a) => expandedCodes.has(a.roleCode));
    if (hasMatch) {
      return next();
    }
    return res.status(403).json({ error: `Forbidden: requires one of roles [${allowedRoles.join(', ')}]` });
  };
}

export async function requireCompanyScope(req: Request, res: Response, next: NextFunction) {
  const user = req.user ?? null;
  if (!user || !user.authz) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  try {
    const paramCid = req.params?.company_id ? Number(req.params.company_id) : null;
    const scope = await extractAndValidateRequestScope(req, {
      pathCompanyId: paramCid && Number.isInteger(paramCid) && paramCid > 0 ? paramCid : null,
    });
    if (!user.authz.isGlobalAdmin && scope.companyId !== null) {
      if (!user.authz.authorizedCompanyIds.has(scope.companyId)) {
        return res.status(403).json({ error: 'Forbidden: Access to specified company tenant is restricted.' });
      }
    }
    return next();
  } catch (err: any) {
    const status = err?.status || 400;
    const msg = err?.message || 'Invalid company/site scope parameters.';
    return res.status(status).json({
      error: msg,
      code: msg.includes('CONFLICTING_SCOPE_PARAMS') ? 'CONFLICTING_SCOPE_PARAMS' : 'INVALID_SCOPE_PARAMS',
    });
  }
}

export function requireAppAccess(...allowedApps: InAssetAppId[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user ?? null;
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Please log in to proceed.' });
    }
    if (hasAnyAppAccess(user, allowedApps)) {
      return next();
    }
    return res.status(403).json({
      error: `Forbidden: Your account is not entitled to the required application workspace (${allowedApps.join(' or ')}).`,
    });
  };
}

/**
 * Explicit granular permission middleware for domain route handlers.
 */
export function requirePermission(
  permissionOrList: string | string[],
  opts?: { requiresCompanyWide?: boolean; allowSiteScopedWithinCompany?: boolean }
) {
  const perms = Array.isArray(permissionOrList) ? permissionOrList : [permissionOrList];
  return async (req: Request, res: Response, next: NextFunction) => {
    const user = req.user ?? null;
    if (!user || !user.authz) {
      return res.status(401).json({ error: 'Authentication required. Please log in to proceed.' });
    }

    let companyId: number | null = null;
    let siteId: number | null = null;
    try {
      const scope = await extractAndValidateRequestScope(req);
      companyId = scope.companyId;
      siteId = scope.siteId;
    } catch (err: any) {
      const status = err?.status || 400;
      const msg = err?.message || 'Invalid or conflicting company/site scope parameters.';
      return res.status(status).json({
        error: msg,
        code: msg.includes('CONFLICTING_SCOPE_PARAMS') ? 'CONFLICTING_SCOPE_PARAMS' : 'INVALID_SCOPE_PARAMS',
      });
    }

    for (const perm of perms) {
      const decision = evaluatePermission(
        user.authz,
        {
          permission: perm,
          companyId,
          siteId,
          requiresCompanyWide: opts?.requiresCompanyWide,
          allowSiteScopedWithinCompany: opts?.allowSiteScopedWithinCompany,
        },
        user
      );
      if (decision.allowed) {
        return next();
      }
    }
    return res.status(403).json({
      error: `Forbidden: Missing required permission (${perms.join(' or ')}).`,
      code: 'RBAC_PERMISSION_DENIED',
    });
  };
}

function resolveTrustedHost(req: Request): string {
  const trustProxy = req.app?.get?.('trust proxy');
  const trustEnabled = Boolean(trustProxy && trustProxy !== false);
  const directHost = String(req.headers['host'] || '').split(',')[0].trim().toLowerCase();
  if (!trustEnabled) {
    return directHost;
  }
  // Only honor x-forwarded-host when Express trust proxy actually trusts the socket peer
  const remoteIp = String(req.socket?.remoteAddress || '').toLowerCase();
  const isLoopbackPeer =
    remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
  const proxyTrustsPeer = trustProxy === 'loopback' ? isLoopbackPeer : true;
  if (proxyTrustsPeer && typeof req.headers['x-forwarded-host'] === 'string' && req.headers['x-forwarded-host'].trim()) {
    return req.headers['x-forwarded-host'].split(',')[0].trim().toLowerCase();
  }
  return directHost;
}

function isSameOriginRequest(req: Request): boolean {
  const expectedHost = resolveTrustedHost(req);
  if (!expectedHost) return false;
  const originHeader = req.headers['origin'];
  if (typeof originHeader === 'string' && originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      return originHost === expectedHost;
    } catch {
      return false;
    }
  }
  const refererHeader = req.headers['referer'];
  if (typeof refererHeader === 'string' && refererHeader) {
    try {
      const refererHost = new URL(refererHeader).host.toLowerCase();
      return refererHost === expectedHost;
    } catch {
      return false;
    }
  }
  return false;
}

export function apiAuthGuard(req: Request, res: Response, next: NextFunction) {
  const lowerPath = req.path.toLowerCase();
  const method = req.method.toUpperCase();
  const isMutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

  // Protect cookie-authenticated logout and switch-user against cross-site request forgery
  if (
    isMutation &&
    (lowerPath === '/auth/logout' || lowerPath === '/auth/switch-user') &&
    (req as any).authTransport === 'cookie'
  ) {
    const hasCustomHeader = Boolean(req.headers['x-requested-with']);
    if (!hasCustomHeader && !isSameOriginRequest(req)) {
      return res.status(403).json({
        error: 'Forbidden: Cross-site request verification failed. Include X-Requested-With or same-origin header.',
        code: 'CSRF_VERIFICATION_FAILED',
      });
    }
  }

  if (
    lowerPath === '/auth/me' ||
    lowerPath === '/auth/login' ||
    lowerPath === '/auth/logout' ||
    lowerPath === '/auth/switch-user' ||
    lowerPath === '/auth/providers' ||
    lowerPath === '/auth/iis/login' ||
    lowerPath === '/auth/local/emergency-login' ||
    (method === 'POST' && /^\/auth\/mfa\/challenge\/(verify|enroll\/start|enroll\/confirm)$/.test(lowerPath)) ||
    (method === 'POST' && lowerPath === '/auth/password-reset/redeem') ||
    lowerPath === '/auth/oidc/exchange' ||
    /^\/auth\/oidc\/(MICROSOFT_ENTRA_OIDC|ADFS_OIDC)\/(start|callback)\/?$/i.test(lowerPath) ||
    (method === 'GET' && lowerPath === '/appearance/public') ||
    lowerPath === '/provisioning' ||
    lowerPath.startsWith('/provisioning/')
  ) {
    return next();
  }

  return requireAuth(req, res, () => {
    // Enforce CSRF check on cookie-only state-changing API requests
    if (isMutation && (req as any).authTransport === 'cookie') {
      const hasCustomHeader = Boolean(req.headers['x-requested-with']);
      if (!hasCustomHeader && !isSameOriginRequest(req)) {
        return res.status(403).json({
          error: 'Forbidden: Cross-site request verification failed. Include X-Requested-With or same-origin header.',
          code: 'CSRF_VERIFICATION_FAILED',
        });
      }
    }
    return next();
  });
}

/**
 * Deprecated legacy alias retained for imports — delegates directly to authoritative `apiRbacGuard`.
 */
export function apiAppEntitlementGuard(req: Request, res: Response, next: NextFunction) {
  return apiRbacGuard(req, res, next);
}
