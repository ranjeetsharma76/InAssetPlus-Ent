/**
 * AssetPlus Enterprise Edition — Wave 4 Enterprise Authentication & Identity Mapping Routes
 *
 * Exposes:
 *  - Public login discovery, IIS Windows Auth sign-in, OIDC Authorization Code Flow
 *    (Microsoft Entra ID + AD FS), single-use exchange ticket endpoint, and protected
 *    Local Emergency Administrator login.
 *  - Enterprise RBAC-governed administration endpoints for provider configuration,
 *    connection/discovery testing, external identity linking/revocation, pending identity
 *    review, and protected emergency administrator designation.
 */

import type { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import { getActiveDb } from '../database/providerRegistry.ts';
import { caseInsensitiveEquals } from '../database/dialectSql.ts';
import { AuthenticatedUser, handleRouteError, HttpError } from '../authHelpers.ts';
import { runDummyScryptAsync, verifyPasswordAsync } from '../middleware/authMiddleware.ts';
import { createMfaChallenge } from '../auth/mfaService.ts';
import { evaluateMfaForPasswordLogin } from './mfaRoutes.ts';
import { resolveUserAuthorizationContext } from '../rbac/authorizationEngine.ts';
import { getSecurityPolicySettings } from '../security/passwordPolicy.ts';
import {
  getAuthProviderConfig,
  getDefaultAppBaseUrl,
  getDefaultRedirectUri,
  getPublicLoginProviders,
  isSupportedProviderId,
  listAuthProviderConfigs,
  saveAuthProviderConfig,
  setEmergencyAdminFlag,
} from '../auth/authProviderService.ts';
import {
  authenticateWithIisWindowsAuth,
  probeIisLiveRequestHeaders,
  testIisWindowsAuthReadiness,
} from '../auth/iisWindowsAuthService.ts';
import {
  consumeOidcSessionExchangeTicket,
  handleOidcCallback,
  startOidcAuthorizationFlow,
  testOidcProviderDiscovery,
} from '../auth/oidcService.ts';
import {
  denyPendingExternalIdentity,
  linkExternalIdentityToUser,
  listExternalIdentities,
  listPendingExternalIdentities,
  revokeExternalIdentityLink,
} from '../auth/identityMappingService.ts';
import { issueApplicationSession, resolveRequestClientIp } from '../auth/sessionService.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import type {
  ExternalAuthProviderId,
  LocalAuthProviderConfig,
  OidcAuthProviderId,
} from '../auth/types.ts';

const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const GENERIC_EMERGENCY_FAIL_MSG =
  'Emergency administrator verification failed or account is not authorized for emergency local recovery.';

// A-08: async so emergency sign-in attempts do not block the event loop
function runDummyScrypt(pw: string): Promise<void> {
  return runDummyScryptAsync(pw, DUMMY_SALT);
}

const OIDC_TX_COOKIE_NAME = 'InAsset.Auth.OidcTx';
const OIDC_EXCHANGE_COOKIE_NAME = 'InAsset.Auth.OidcExchange';

function hashBindingNonce(nonce: string): string {
  return crypto.createHash('sha256').update(nonce, 'utf8').digest('hex');
}

function getOidcFlowCookieOptions(req: Request, pathScope: string, maxAgeMs: number) {
  const isHttps = Boolean(req.secure);
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax' as const,
    path: pathScope,
    maxAge: maxAgeMs,
  };
}

function resolveRequestOrigin(req: Request): string {
  const envUrl = String(process.env.APP_URL || process.env.PUBLIC_APP_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  const trustProxy = req.app?.get?.('trust proxy');
  const trustEnabled = Boolean(trustProxy && trustProxy !== false);
  const remoteIp = String(req.socket?.remoteAddress || '').toLowerCase();
  const isLoopbackPeer =
    remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
  const proxyTrustsPeer = trustEnabled && (trustProxy === 'loopback' ? isLoopbackPeer : true);

  const proto = req.secure ? 'https' : req.protocol || 'http';
  const host =
    (proxyTrustsPeer &&
      typeof req.headers['x-forwarded-host'] === 'string' &&
      req.headers['x-forwarded-host'].split(',')[0].trim()) ||
    req.headers['host'] ||
    'localhost:3000';
  return `${proto}://${host}`;
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForInlineScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderOidcPopupResponseHtml(payload: {
  ok: boolean;
  providerId: string;
  targetOrigin: string;
  cspNonce: string;
  returnTo?: string;
  error?: string;
}): string {
  // Never leak exchange tickets into postMessage or URL query parameters — HttpOnly cookie carries the ticket!
  const safeScriptPayload = safeJsonForInlineScript({
    type: 'ASSETPLUS_OIDC_COMPLETE',
    ok: payload.ok,
    providerId: payload.providerId,
    returnTo: payload.returnTo || '/',
    error: payload.error,
  });
  const safeTargetOrigin = safeJsonForInlineScript(payload.targetOrigin);
  const titleText = payload.ok ? 'Sign-In Completed' : 'Sign-In Unable to Complete';
  const bodyText = payload.ok
    ? 'Enterprise authentication succeeded. Returning to AssetPlus...'
    : payload.error || 'Authentication could not be completed.';
  const cleanReturn = payload.returnTo && payload.returnTo.startsWith('/') ? payload.returnTo : '/';
  const sep = cleanReturn.includes('?') ? '&' : '?';
  const fallbackHref = payload.ok
    ? `${cleanReturn}${sep}oidc_complete=1`
    : `/?oidc_error=${encodeURIComponent(payload.error || 'Authentication failed')}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(titleText)} — AssetPlus</title>
  <meta http-equiv="Cache-Control" content="no-store" />
  <style nonce="${escapeHtml(payload.cspNonce)}">
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
    .card { max-width: 440px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 10px; }
    p { font-size: 13px; color: #cbd5e1; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(titleText)}</h1>
    <p>${escapeHtml(bodyText)}</p>
  </div>
  <script nonce="${escapeHtml(payload.cspNonce)}">
    (function () {
      var msg = ${safeScriptPayload};
      var targetOrigin = ${safeTargetOrigin};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(msg, targetOrigin);
          window.close();
          return;
        }
      } catch (e) {}
      setTimeout(function () {
        window.location.replace(${safeJsonForInlineScript(fallbackHref)});
      }, 600);
    })();
  </script>
</body>
</html>`;
}

export function registerEnterpriseAuthRoutes(app: Express): void {
  // =========================================================================
  // 1. PUBLIC AUTHENTICATION DISCOVERY & SIGN-IN ROUTES
  // =========================================================================

  app.get('/api/auth/providers', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const result = await getPublicLoginProviders(activeDb, resolveRequestOrigin(req));
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load authentication providers');
    }
  });

  // Wave 4C: Hardened IIS Windows Authentication sign-in (rejects untrusted/spoofed headers)
  app.post('/api/auth/iis/login', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const result = await authenticateWithIisWindowsAuth(activeDb, req, res);
      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err, 'IIS Windows Authentication failed');
    }
  });

  // Wave 4D & 4E: Start OIDC Authorization Code Flow (Microsoft Entra ID / AD FS)
  app.post('/api/auth/oidc/:providerId/start', async (req: Request, res: Response) => {
    try {
      const rawProvider = String(req.params.providerId || '').trim().toUpperCase();
      if (rawProvider !== 'MICROSOFT_ENTRA_OIDC' && rawProvider !== 'ADFS_OIDC') {
        return res.status(400).json({ error: `Unsupported OIDC provider '${rawProvider}'.` });
      }
      const activeDb = getActiveDb();
      const flowMode = req.body?.flowMode === 'redirect' ? 'redirect' : 'popup';
      const returnTo = typeof req.body?.returnTo === 'string' ? req.body.returnTo : '/';

      // Bind OIDC authorization transaction to the initiating browser via HttpOnly cookie
      const browserBindingNonce = crypto.randomBytes(32).toString('hex');
      const browserBindingHash = hashBindingNonce(browserBindingNonce);

      const started = await startOidcAuthorizationFlow(
        activeDb,
        rawProvider as OidcAuthProviderId,
        req,
        {
          flowMode,
          returnTo,
          requestOrigin: resolveRequestOrigin(req),
          browserBindingHash,
        }
      );
      res.cookie(
        OIDC_TX_COOKIE_NAME,
        browserBindingNonce,
        getOidcFlowCookieOptions(req, '/api/auth/oidc', 5 * 60_000)
      );
      res.json(started);
    } catch (err) {
      return handleRouteError(res, err, 'Unable to start OpenID Connect sign-in');
    }
  });

  // Wave 4D & 4E: OIDC Callback (handles both trailing slash and non-trailing slash)
  const oidcCallbackHandler = async (req: Request, res: Response) => {
    const rawProvider = String(req.params.providerId || '').trim().toUpperCase();
    const targetOrigin = resolveRequestOrigin(req);
    const cspNonce = crypto.randomBytes(16).toString('base64');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'nonce-${cspNonce}'; base-uri 'none'; frame-ancestors 'self'`
    );
    if (rawProvider !== 'MICROSOFT_ENTRA_OIDC' && rawProvider !== 'ADFS_OIDC') {
      return res
        .status(400)
        .type('html')
        .send(
          renderOidcPopupResponseHtml({
            ok: false,
            providerId: rawProvider,
            targetOrigin,
            cspNonce,
            error: 'Unsupported OpenID Connect provider.',
          })
        );
    }

    try {
      const activeDb = getActiveDb();
      const rawTxCookie = req.cookies?.[OIDC_TX_COOKIE_NAME];
      const presentedBrowserBindingHash =
        typeof rawTxCookie === 'string' && rawTxCookie.trim()
          ? hashBindingNonce(rawTxCookie.trim())
          : null;

      const completed = await handleOidcCallback(
        activeDb,
        rawProvider as OidcAuthProviderId,
        req,
        res,
        { presentedBrowserBindingHash }
      );

      // Deliver single-use exchange ticket strictly via HttpOnly cookie — NEVER in URL query strings
      res.cookie(
        OIDC_EXCHANGE_COOKIE_NAME,
        completed.exchangeTicket,
        getOidcFlowCookieOptions(req, '/api/auth/oidc/exchange', 60_000)
      );

      if (completed.flowMode === 'redirect') {
        const sep = completed.returnTo.includes('?') ? '&' : '?';
        return res.redirect(302, `${completed.returnTo}${sep}oidc_complete=1`);
      }

      return res
        .status(200)
        .type('html')
        .send(
          renderOidcPopupResponseHtml({
            ok: true,
            providerId: rawProvider,
            targetOrigin,
            cspNonce,
            returnTo: completed.returnTo,
          })
        );
    } catch (err: any) {
      const status = err instanceof HttpError ? err.status : 401;
      const message = err?.message || 'Enterprise OpenID Connect sign-in failed.';
      // Support JSON inspection for automated HTTP tests sending Accept: application/json
      if (String(req.headers.accept || '').includes('application/json')) {
        return res.status(status).json({ error: message });
      }
      return res
        .status(status)
        .type('html')
        .send(
          renderOidcPopupResponseHtml({
            ok: false,
            providerId: rawProvider,
            targetOrigin,
            cspNonce,
            error: message,
          })
        );
    }
  };

  app.get(
    ['/api/auth/oidc/:providerId/callback', '/api/auth/oidc/:providerId/callback/'],
    oidcCallbackHandler
  );

  // Single-use browser-bound exchange of short-lived OIDC callback ticket for memory-only SPA session payload
  app.post('/api/auth/oidc/exchange', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const cookieTicket =
        typeof req.cookies?.[OIDC_EXCHANGE_COOKIE_NAME] === 'string'
          ? req.cookies[OIDC_EXCHANGE_COOKIE_NAME].trim()
          : '';
      const bodyTicket = typeof req.body?.ticket === 'string' ? req.body.ticket.trim() : '';
      const ticket = cookieTicket || bodyTicket;

      const rawTxCookie = req.cookies?.[OIDC_TX_COOKIE_NAME];
      const presentedBrowserBindingHash =
        typeof rawTxCookie === 'string' && rawTxCookie.trim()
          ? hashBindingNonce(rawTxCookie.trim())
          : null;

      // Always clear single-use flow cookies immediately on exchange attempt
      res.clearCookie(OIDC_EXCHANGE_COOKIE_NAME, { path: '/api/auth/oidc/exchange' });
      res.clearCookie(OIDC_TX_COOKIE_NAME, { path: '/api/auth/oidc' });

      const exchanged = await consumeOidcSessionExchangeTicket(
        activeDb,
        ticket,
        presentedBrowserBindingHash
      );
      if (!exchanged) {
        return res.status(401).json({
          error: 'Sign-in exchange ticket is invalid, expired, unbound, or already used. Please sign in again.',
        });
      }
      res.json({
        success: true,
        returnTo: exchanged.returnTo,
        ...exchanged.result,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to finalize OIDC sign-in');
    }
  });

  // Wave 4B: Protected Local Emergency Administrator Sign-In (for recovering auth configuration)
  // Does NOT bypass password verification, lockout policy, or RBAC, and NEVER grants Recovery Console privileges.
  app.post('/api/auth/local/emergency-login', async (req: Request, res: Response) => {
    try {
      const { username, password } = req.body || {};
      if (!username || typeof username !== 'string' || !password || typeof password !== 'string') {
        return res.status(400).json({ error: 'Emergency administrator username and password are required.' });
      }

      const activeDb = getActiveDb();
      const localCfg = await getAuthProviderConfig(activeDb, 'LOCAL_AUTH');
      const cfgObj = localCfg.config as LocalAuthProviderConfig;
      if (cfgObj.allowEmergencyAdminLogin === false) {
        return res.status(403).json({
          error: 'Protected local emergency administrator sign-in is disabled by policy.',
        });
      }

      const policy = await getSecurityPolicySettings(activeDb);
      const trimmedIdentity = username.trim();
      const clientIp = resolveRequestClientIp(req);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const user = await activeDb.queryOne<any>(
        `SELECT u.*, c.code as company_code, c.name as company_name
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE (${caseInsensitiveEquals(activeDb.dialect, 'u.username')}
            OR ${caseInsensitiveEquals(activeDb.dialect, 'u.email')})`,
        [trimmedIdentity, trimmedIdentity]
      );

      if (!user || !user.is_active || !Number(user.is_emergency_admin)) {
        await runDummyScrypt(password);
        try {
          await appendAuditLog(activeDb, {
            companyId: null,
            targetType: 'AUTH',
            targetId: user ? Number(user.id) : 0,
            eventType: 'EMERGENCY_ADMIN_LOGIN_DENIED',
            actorUserId: null,
            occurredAt: nowIso,
            reason: `Rejected emergency local sign-in attempt from ${clientIp} (not an active designated emergency administrator).`,
          });
        } catch {
          // Best-effort audit
        }
        return res.status(401).json({ error: GENERIC_EMERGENCY_FAIL_MSG });
      }

      const authz = await resolveUserAuthorizationContext(Number(user.id), activeDb);
      if (!authz.isGlobalAdmin) {
        await runDummyScrypt(password);
        return res.status(403).json({ error: GENERIC_EMERGENCY_FAIL_MSG });
      }

      const lockedUntilMs = user.locked_until ? new Date(user.locked_until).getTime() : 0;
      if (lockedUntilMs > nowMs) {
        await runDummyScrypt(password);
        return res.status(401).json({ error: GENERIC_EMERGENCY_FAIL_MSG });
      }

      if (!(await verifyPasswordAsync(password, user.password_hash))) {
        await activeDb.withTransaction(async (tx) => {
          await tx.execute(
            'UPDATE users SET failed_login_count = failed_login_count + 1, updated_at = ? WHERE id = ?',
            [nowIso, user.id]
          );
          const refreshed = await tx.queryOne<{ failed_login_count: number }>(
            'SELECT failed_login_count FROM users WHERE id = ?',
            [user.id]
          );
          const fails = Number(refreshed?.failed_login_count || 1);
          if (fails >= policy.maxFailedLogins) {
            const lockUntil = new Date(nowMs + policy.lockoutDurationMinutes * 60_000).toISOString();
            await tx.execute('UPDATE users SET locked_until = ? WHERE id = ?', [lockUntil, user.id]);
          }
          await appendAuditLog(tx, {
            companyId: null,
            targetType: 'AUTH',
            targetId: Number(user.id),
            eventType: 'EMERGENCY_ADMIN_LOGIN_FAILED',
            actorUserId: Number(user.id),
            occurredAt: nowIso,
            reason: `Failed emergency administrator password check from ${clientIp}`,
          });
        });
        return res.status(401).json({ error: GENERIC_EMERGENCY_FAIL_MSG });
      }

      // A-03: emergency administrators always use two-step verification when enforcement is on
      const mfa = await evaluateMfaForPasswordLogin(user, authz);
      if (mfa.needed) {
        const challenge = createMfaChallenge({
          userId: Number(user.id),
          purpose: 'EMERGENCY',
          enrollmentRequired: mfa.enrollmentRequired,
          clientIp,
        });
        return res.json({
          success: false,
          mfaRequired: true,
          enrollmentRequired: mfa.enrollmentRequired,
          challengeToken: challenge.challengeToken,
          expiresInSeconds: challenge.expiresInSeconds,
        });
      }

      const sessionResult = await issueApplicationSession({
        db: activeDb,
        req,
        res,
        userRow: user,
        authProvider: 'LOCAL_AUTH',
        isEmergencySession: true,
        resetLocalLockout: true,
        auditEventType: 'EMERGENCY_ADMIN_LOGIN_SUCCESS',
        auditReason: `Protected Local Emergency Administrator '${user.username}' authenticated from ${clientIp} for authentication configuration recovery.`,
      });

      res.json({
        success: true,
        emergencySession: true,
        ...sessionResult,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Emergency administrator sign-in failed');
    }
  });

  // =========================================================================
  // 2. ENTERPRISE RBAC-PROTECTED AUTHENTICATION ADMINISTRATION ROUTES
  // =========================================================================

  app.get('/api/admin/auth/providers', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const origin = resolveRequestOrigin(req);
      const providers = await listAuthProviderConfigs(activeDb, origin);
      const emergencyAdmins = await activeDb.queryAll<{
        id: number;
        username: string;
        display_name: string;
        is_active: number;
        is_emergency_admin: number;
      }>(
        `SELECT DISTINCT u.id, u.username, u.display_name, u.is_active, COALESCE(u.is_emergency_admin, 0) as is_emergency_admin
         FROM users u
         JOIN rbac_user_role_assignments ura ON ura.user_id = u.id AND ura.is_active = 1
         JOIN rbac_roles r ON r.id = ura.role_id AND r.code = 'GLOBAL_ADMIN'
         WHERE u.is_active = 1
         ORDER BY u.id ASC`
      );

      res.json({
        providers,
        globalAdministrators: emergencyAdmins.map((u) => ({
          id: Number(u.id),
          username: u.username,
          displayName: u.display_name,
          isEmergencyAdmin: Boolean(u.is_emergency_admin),
        })),
        runtime: {
          platform: process.platform,
          appBaseUrl: getDefaultAppBaseUrl(origin),
          suggestedRedirectUris: {
            MICROSOFT_ENTRA_OIDC: getDefaultRedirectUri('MICROSOFT_ENTRA_OIDC', origin),
            ADFS_OIDC: getDefaultRedirectUri('ADFS_OIDC', origin),
          },
          iisRuntimeAvailable: process.platform === 'win32',
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load authentication provider settings');
    }
  });

  app.put('/api/admin/auth/providers/:providerId', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      const rawId = String(req.params.providerId || '').trim().toUpperCase();
      if (!isSupportedProviderId(rawId)) {
        return res.status(400).json({ error: `Unsupported authentication provider '${rawId}'.` });
      }
      const activeDb = getActiveDb();
      const body = req.body || {};

      const result = await saveAuthProviderConfig(activeDb, {
        providerId: rawId,
        displayName: body.displayName,
        enabled: body.enabled,
        isDefault: body.isDefault,
        config: body.config,
        secretValue: typeof body.secretValue === 'string' ? body.secretValue : null,
        actorUserId: currentUser.id,
        actorUsername: currentUser.username,
        currentSessionId: Number((req as any).currentSessionId || -1),
        requestOrigin: resolveRequestOrigin(req),
      });

      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update authentication provider configuration');
    }
  });

  app.post('/api/admin/auth/providers/:providerId/test', async (req: Request, res: Response) => {
    try {
      const rawId = String(req.params.providerId || '').trim().toUpperCase();
      const activeDb = getActiveDb();

      if (rawId === 'LOCAL_AUTH') {
        const cfg = await getAuthProviderConfig(activeDb, 'LOCAL_AUTH');
        return res.json({
          ok: true,
          configStatus: cfg.configStatus,
          message: 'Local salted scrypt authentication engine is active and healthy.',
        });
      }

      if (rawId === 'IIS_WINDOWS_AUTH') {
        const result = await testIisWindowsAuthReadiness(activeDb);
        return res.json(result);
      }

      if (rawId === 'MICROSOFT_ENTRA_OIDC' || rawId === 'ADFS_OIDC') {
        const result = await testOidcProviderDiscovery(activeDb, rawId as OidcAuthProviderId);
        return res.json(result);
      }

      return res.status(400).json({ error: `Unsupported authentication provider '${rawId}'.` });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to test authentication provider');
    }
  });

  app.post(
    '/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers',
    async (req: Request, res: Response) => {
      try {
        const activeDb = getActiveDb();
        const result = await probeIisLiveRequestHeaders(activeDb, req);
        return res.json(result);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to probe live IIS reverse-proxy headers');
      }
    }
  );

  app.post('/api/admin/auth/emergency-admin/:userId', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      if (!currentUser?.authz?.isGlobalAdmin) {
        return res.status(403).json({
          error: 'Forbidden: Only a Global Administrator can designate or revoke protected Local Emergency Administrators.',
        });
      }
      const targetUserId = Number(req.params.userId);
      if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({ error: 'Invalid user identifier.' });
      }
      const isEmergencyAdmin = Boolean(req.body?.isEmergencyAdmin);
      const activeDb = getActiveDb();
      const result = await setEmergencyAdminFlag(activeDb, {
        targetUserId,
        isEmergencyAdmin,
        actorUserId: currentUser.id,
        actorUsername: currentUser.username,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update emergency administrator designation');
    }
  });

  // =========================================================================
  // 3. EXTERNAL IDENTITY MAPPING & PENDING ACCESS WORKFLOW ROUTES
  // =========================================================================

  app.get('/api/admin/auth/identities', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      const activeDb = getActiveDb();
      const userId = req.query.user_id ? Number(req.query.user_id) : undefined;
      const providerId =
        typeof req.query.provider_id === 'string' && req.query.provider_id.trim()
          ? (req.query.provider_id.trim().toUpperCase() as ExternalAuthProviderId)
          : undefined;
      const includeRevoked = req.query.include_revoked === 'true';

      const identities = await listExternalIdentities(activeDb, {
        actor: currentUser,
        userId: userId && Number.isInteger(userId) ? userId : undefined,
        providerId,
        includeRevoked,
      });
      res.json({ identities });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load external identity mappings');
    }
  });

  app.post('/api/admin/auth/identities', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      const body = req.body || {};
      const userId = Number(body.userId);
      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: 'A valid internal userId is required.' });
      }
      const activeDb = getActiveDb();
      const created = await linkExternalIdentityToUser(activeDb, {
        actor: currentUser,
        userId,
        providerId: String(body.providerId || '').trim().toUpperCase(),
        issuerOrTenant: String(body.issuerOrTenant || '').trim(),
        externalSubject: String(body.externalSubject || '').trim(),
        externalUsername: typeof body.externalUsername === 'string' ? body.externalUsername : null,
        externalEmail: typeof body.externalEmail === 'string' ? body.externalEmail : null,
        displayName: typeof body.displayName === 'string' ? body.displayName : null,
        pendingId: body.pendingId ? Number(body.pendingId) : null,
      });
      res.status(201).json({ success: true, identity: created });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to link external identity');
    }
  });

  app.post('/api/admin/auth/identities/:id/revoke', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      const identityId = Number(req.params.id);
      if (!Number.isInteger(identityId) || identityId <= 0) {
        return res.status(400).json({ error: 'Invalid external identity link ID.' });
      }
      const activeDb = getActiveDb();
      const result = await revokeExternalIdentityLink(activeDb, {
        actor: currentUser,
        identityId,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to revoke external identity link');
    }
  });

  app.get('/api/admin/auth/pending-identities', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      if (!currentUser?.authz?.isGlobalAdmin) {
        return res.status(403).json({
          error: 'Forbidden: Only Global Administrators can inspect global unmapped external identity requests.',
        });
      }
      const activeDb = getActiveDb();
      const statusFilter = req.query.status === 'ALL' ? 'ALL' : 'PENDING';
      const pending = await listPendingExternalIdentities(activeDb, statusFilter);
      res.json({ pending });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load pending external identity requests');
    }
  });

  app.post('/api/admin/auth/pending-identities/:id/deny', async (req: Request, res: Response) => {
    try {
      const currentUser = req.user!;
      if (!currentUser?.authz?.isGlobalAdmin) {
        return res.status(403).json({
          error: 'Forbidden: Only Global Administrators can deny global unmapped external identity requests.',
        });
      }
      const pendingId = Number(req.params.id);
      if (!Number.isInteger(pendingId) || pendingId <= 0) {
        return res.status(400).json({ error: 'Invalid pending request ID.' });
      }
      const activeDb = getActiveDb();
      await denyPendingExternalIdentity(activeDb, {
        actor: currentUser,
        pendingId,
        notes: typeof req.body?.notes === 'string' ? req.body.notes : undefined,
      });
      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to deny pending external identity');
    }
  });
}
