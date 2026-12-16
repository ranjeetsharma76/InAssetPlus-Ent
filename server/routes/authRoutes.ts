import { Express, Request, Response } from 'express';
import crypto from 'node:crypto';
import { getActiveDb } from '../database/providerRegistry.ts';
import { caseInsensitiveEquals } from '../database/dialectSql.ts';
import {
  AuthenticatedUser,
  HttpError,
  handleRouteError,
  stripInternalAuthz,
} from '../authHelpers.ts';
import {
  classifyPasswordHashFormat,
  hashPassword,
  hashSessionToken,
  generateSessionPublicId,
  verifyPassword,
  verifyPasswordAsync,
  hashPasswordAsync,
  runDummyScryptAsync,
  getCookieOptions,
  requireAuth,
} from '../middleware/authMiddleware.ts';
import {
  getSecurityPolicySettings,
  validatePasswordAgainstPolicy,
} from '../security/passwordPolicy.ts';
import { getAuthProviderConfig } from '../auth/authProviderService.ts';
import { issueApplicationSession } from '../auth/sessionService.ts';
import { buildOidcLogoutUrl } from '../auth/oidcService.ts';
import {
  assertActorCanManageTargetUser,
  assertCanManageRoleAssignment,
  assertNotRemovingLastGlobalAdminInTx,
  assertPermissionInScope,
  assertSiteBelongsToCompany,
  clearAuthorizationCache,
  deriveAllowedAppsFromAuthz,
  hasPermissionInScope,
  recordRbacAuditEvent,
  resolveAuthorizedScopeForPermission,
  resolveUserAuthorizationContext,
  serializeAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import {
  assignRoleToUserInTx,
  bumpRbacAuthzVersionInTx,
  mapLegacyRoleConservatively,
} from '../rbac/rbacSeedAndMigration.ts';
import { RbacAssignmentScopeType } from '../rbac/types.ts';
import { getServerEditionProfile } from '../../shared/editionProfile.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import { createMfaChallenge } from '../auth/mfaService.ts';
import { evaluateMfaForPasswordLogin } from './mfaRoutes.ts';

const GENERIC_AUTH_FAILURE_MESSAGE =
  'Invalid username or password, or sign-in is temporarily restricted.';
const DUMMY_SALT = '00112233445566778899aabbccddeeff';

// A-08: async so sign-in bursts do not block the event loop
function runConstantTimeDummyHash(passwordInput: string): Promise<void> {
  return runDummyScryptAsync(passwordInput, DUMMY_SALT);
}

export function resolveClientIp(req: Request): string {
  // Rely on Express req.ip (which only honors X-Forwarded-For when trust proxy is explicitly configured)
  return req.ip || req.socket.remoteAddress || '127.0.0.1';
}

function mapRbacRoleToLegacyLabel(rbacRoleCode: string): 'Administrator' | 'Finance' | 'AssetManager' | 'Viewer' {
  switch (rbacRoleCode) {
    case 'GLOBAL_ADMIN':
      return 'Administrator';
    case 'FINANCE_MANAGER':
    case 'ACCOUNTANT':
      return 'Finance';
    case 'ASSET_MANAGER':
    case 'IT_ASSET_MANAGER':
    case 'MAINTENANCE_MANAGER':
    case 'VERIFICATION_MANAGER':
    case 'VERIFICATION_OFFICER':
    case 'PROCUREMENT_MANAGER':
    case 'COMPANY_ADMIN':
    case 'SITE_ADMIN':
    case 'WORKFLOW_APPROVER':
      return 'AssetManager';
    default:
      return 'Viewer';
  }
}

export function registerAuthRoutes(app: Express) {
  // ==========================================
  // 1. AUTHENTICATION & LOGIN MECHANISM
  // ==========================================

  app.get('/api/auth/me', async (req: Request, res: Response) => {
    try {
      const activeDb = getActiveDb();
      const currentUser = req.user ?? null;
      const sanitizePublicLogo = (raw: unknown): string | null => {
        if (typeof raw !== 'string') return null;
        const trimmed = raw.trim();
        if (!trimmed || trimmed.length > 512) return null;
        const lower = trimmed.toLowerCase();
        if (lower.startsWith('javascript:') || lower.startsWith('vbscript:') || lower.startsWith('data:')) {
          return null;
        }
        if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://') && !trimmed.startsWith('/')) {
          return null;
        }
        return trimmed;
      };

      let branding: {
        id: number | null;
        name: string;
        code: string | null;
        logo_url: string | null;
      } | null = null;

      if (currentUser) {
        const fallbackCompanyId =
          currentUser.company_id ||
          (currentUser.authzSummary?.authorizedCompanyIds?.length
            ? currentUser.authzSummary.authorizedCompanyIds[0]
            : null);
        if (fallbackCompanyId) {
          const brandingCompany = await activeDb.queryOne<any>(
            'SELECT id, name, code, logo_url FROM companies WHERE id = ?',
            [fallbackCompanyId]
          );
          if (brandingCompany) {
            branding = {
              id: Number(brandingCompany.id),
              name: String(brandingCompany.name || ''),
              code: brandingCompany.code ? String(brandingCompany.code) : null,
              logo_url: sanitizePublicLogo(brandingCompany.logo_url),
            };
          }
        }
      } else if (await activeDb.tableExists('organization_appearance_settings')) {
        // Pre-login callers receive ONLY explicitly configured public organization branding (never internal company tenant rows)
        const orgRow = await activeDb.queryOne<any>(
          'SELECT organization_name, logo_url FROM organization_appearance_settings WHERE id = 1'
        );
        if (orgRow && (orgRow.organization_name || orgRow.logo_url)) {
          branding = {
            id: null,
            name: orgRow.organization_name ? String(orgRow.organization_name) : 'AssetPlus Enterprise',
            code: null,
            logo_url: sanitizePublicLogo(orgRow.logo_url),
          };
        }
      }

      const edition = getServerEditionProfile();

      if ((req as any).sessionRevoked) {
        return res.json({
          authenticated: false,
          sessionRevoked: true,
          sessionExpired: Boolean((req as any).sessionExpired),
          user: null,
          branding,
          edition,
        });
      }

      if ((req as any).maintenanceBlocked) {
        return res.status(403).json({
          authenticated: false,
          maintenanceBlocked: true,
          error: 'Emergency Maintenance Lockout is active. Access restricted to Global Administrators.',
          branding,
          edition,
        });
      }

      res.json({
        authenticated: Boolean(currentUser),
        user: stripInternalAuthz(currentUser),
        branding,
        edition,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to resolve authentication status');
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    try {
      const { username, password, auth_type = 'LOCAL' } = req.body || {};
      const requestedAuthType = String(auth_type || 'LOCAL').trim().toUpperCase();
      if (requestedAuthType !== 'LOCAL' && requestedAuthType !== 'LOCAL_AUTH') {
        return res.status(400).json({
          error:
            'Direct domain password login is not supported. Use configured IIS Windows Authentication, Microsoft Entra ID, or AD FS sign-in.',
        });
      }
      if (!username || typeof username !== 'string' || !username.trim()) {
        return res.status(400).json({ error: 'Username or Corporate Email is required' });
      }
      if (!password || typeof password !== 'string') {
        return res.status(400).json({ error: 'Password is required' });
      }

      const activeDb = getActiveDb();
      const localProvider = await getAuthProviderConfig(activeDb, 'LOCAL_AUTH');
      if (!localProvider.enabled) {
        return res.status(403).json({
          error:
            'Local Authentication is disabled by organization policy. Sign in with your configured enterprise identity provider (or use Protected Emergency Administrator recovery if authorized).',
        });
      }

      const policy = await getSecurityPolicySettings(activeDb);
      const trimmedIdentity = username.trim();
      const clientIp = resolveClientIp(req);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const user = await activeDb.queryOne<any>(
        `SELECT u.*, c.code as company_code, c.name as company_name
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE (${caseInsensitiveEquals(activeDb.dialect, 'u.username')}
            OR ${caseInsensitiveEquals(activeDb.dialect, 'u.email')}
            OR ${caseInsensitiveEquals(activeDb.dialect, 'u.ad_upn')})`,
        [trimmedIdentity, trimmedIdentity, trimmedIdentity]
      );

      // Unknown or inactive account: perform dummy hash for timing consistency and return generic 401
      if (!user || !user.is_active) {
        await runConstantTimeDummyHash(password);
        try {
          await appendAuditLog(activeDb, {
            companyId: null,
            siteId: null,
            targetType: 'AUTH',
            targetId: user ? Number(user.id) : 0,
            eventType: user ? 'LOGIN_FAILED_INACTIVE' : 'LOGIN_FAILED_UNKNOWN_USER',
            actorUserId: null,
            occurredAt: nowIso,
            reason: user
              ? `Sign-in rejected for deactivated account from ${clientIp}`
              : `Sign-in rejected for unrecognized identity from ${clientIp}`,
          });
        } catch {
          // Audit failure must never reveal account state
        }
        return res.status(401).json({ error: GENERIC_AUTH_FAILURE_MESSAGE });
      }

      const authz = await resolveUserAuthorizationContext(user.id, activeDb);
      if (policy.emergencyMaintenanceMode && !authz.isGlobalAdmin) {
        return res.status(403).json({
          error: 'Emergency Maintenance Lockout is active. Non-administrator access is temporarily restricted.',
        });
      }

      // Check active temporary lockout before verifying password.
      // Do NOT extend locked_until on repeated probes during an active lockout window (prevents lockout DoS abuse).
      const lockedUntilMs = user.locked_until ? new Date(user.locked_until).getTime() : 0;
      if (lockedUntilMs > nowMs) {
        await runConstantTimeDummyHash(password);
        try {
          await appendAuditLog(activeDb, {
            companyId: null,
            siteId: null,
            targetType: 'AUTH',
            targetId: Number(user.id),
            eventType: 'LOGIN_BLOCKED_LOCKED',
            actorUserId: Number(user.id),
            occurredAt: nowIso,
            reason: `Sign-in blocked while temporary account lockout is active (until ${user.locked_until}) from ${clientIp}`,
          });
        } catch {
          // Best-effort audit
        }
        return res.status(401).json({ error: GENERIC_AUTH_FAILURE_MESSAGE });
      }

      const isPasswordValid = await verifyPasswordAsync(password, user.password_hash);
      if (!isPasswordValid) {
        await activeDb.withTransaction(async (tx) => {
          await tx.execute(
            `UPDATE users
             SET failed_login_count = CASE
                   WHEN locked_until IS NOT NULL AND locked_until <= ? THEN 1
                   ELSE failed_login_count + 1
                 END,
                 locked_until = CASE
                   WHEN locked_until IS NOT NULL AND locked_until <= ? THEN NULL
                   ELSE locked_until
                 END,
                 updated_at = ?
             WHERE id = ?`,
            [nowIso, nowIso, nowIso, user.id]
          );

          const refreshed = await tx.queryOne<{ failed_login_count: number }>(
            'SELECT failed_login_count FROM users WHERE id = ?',
            [user.id]
          );
          const currentFailures = Number(refreshed?.failed_login_count || 1);
          const shouldLock = currentFailures >= policy.maxFailedLogins;

          if (shouldLock) {
            const lockUntilIso = new Date(nowMs + policy.lockoutDurationMinutes * 60_000).toISOString();
            await tx.execute(
              'UPDATE users SET locked_until = ?, updated_at = ? WHERE id = ?',
              [lockUntilIso, nowIso, user.id]
            );
            await appendAuditLog(tx, {
              companyId: null,
              siteId: null,
              targetType: 'AUTH',
              targetId: Number(user.id),
              eventType: 'ACCOUNT_LOCKED',
              actorUserId: Number(user.id),
              occurredAt: nowIso,
              reason: `Account temporarily locked for ${policy.lockoutDurationMinutes} minute(s) after ${currentFailures} consecutive failed sign-in attempts from ${clientIp}`,
            });
          }

          await appendAuditLog(tx, {
            companyId: null,
            siteId: null,
            targetType: 'AUTH',
            targetId: Number(user.id),
            eventType: 'LOGIN_FAILED',
            actorUserId: Number(user.id),
            occurredAt: nowIso,
            reason: `Failed sign-in attempt (${currentFailures}/${policy.maxFailedLogins}) from ${clientIp}`,
          });
        });

        return res.status(401).json({ error: GENERIC_AUTH_FAILURE_MESSAGE });
      }

      // A-03: two-step verification. No session exists until the second factor succeeds.
      const mfa = await evaluateMfaForPasswordLogin(user, authz);
      if (mfa.needed) {
        const challenge = createMfaChallenge({
          userId: Number(user.id),
          purpose: 'LOGIN',
          enrollmentRequired: mfa.enrollmentRequired,
          clientIp,
        });
        try {
          await appendAuditLog(activeDb, {
            companyId: null,
            siteId: null,
            targetType: 'AUTH',
            targetId: Number(user.id),
            eventType: mfa.enrollmentRequired ? 'MFA_ENROLMENT_REQUIRED' : 'MFA_CHALLENGE_ISSUED',
            actorUserId: Number(user.id),
            occurredAt: nowIso,
            reason: `Password accepted; two-step verification ${
              mfa.enrollmentRequired ? 'setup' : 'code'
            } required from ${clientIp}`,
          });
        } catch {
          // Best-effort audit
        }
        return res.json({
          success: false,
          mfaRequired: true,
          enrollmentRequired: mfa.enrollmentRequired,
          challengeToken: challenge.challengeToken,
          expiresInSeconds: challenge.expiresInSeconds,
        });
      }

      // Successful authentication: rotate any prior session, reset lockout, and issue digest-backed session
      const sessionResult = await issueApplicationSession({
        db: activeDb,
        req,
        res,
        userRow: user,
        authProvider: 'LOCAL_AUTH',
        resetLocalLockout: true,
        auditEventType: 'LOGIN_SUCCESS',
      });

      res.json({
        success: true,
        ...sessionResult,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Login failed');
    }
  });

  app.post('/api/auth/logout', async (req: Request, res: Response) => {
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
      let providerLogoutUrl: string | null = null;
      if (sessionToken) {
        const activeDb = getActiveDb();
        const sessionTokenHash = hashSessionToken(sessionToken);
        const existingSession = await activeDb.queryOne<{ auth_provider?: string | null }>(
          'SELECT auth_provider FROM user_sessions WHERE session_token_hash = ?',
          [sessionTokenHash]
        );
        await activeDb.execute('UPDATE user_sessions SET revoked_at = ? WHERE session_token_hash = ?', [
          new Date().toISOString(),
          sessionTokenHash,
        ]);
        if (
          existingSession?.auth_provider === 'MICROSOFT_ENTRA_OIDC' ||
          existingSession?.auth_provider === 'ADFS_OIDC'
        ) {
          providerLogoutUrl = await buildOidcLogoutUrl(activeDb, existingSession.auth_provider);
        }
      }
      const cookieOpts = getCookieOptions(req);
      res.clearCookie('InAsset.Auth.SessionToken', cookieOpts);
      res.clearCookie('InAsset.Auth.UserId', cookieOpts);
      res.json({ success: true, providerLogoutUrl });
    } catch (err) {
      return handleRouteError(res, err, 'Logout failed');
    }
  });

  // Self-service password change for authenticated LOCAL users (enforces security policy + invalidates other sessions)
  app.post('/api/auth/change-password', requireAuth, async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const currentSessionId = Number((req as any).currentSessionId || -1);
      const { current_password, new_password } = req.body || {};

      if (!current_password || typeof current_password !== 'string') {
        return res.status(400).json({ error: 'Current password is required.' });
      }

      const activeDb = getActiveDb();
      const userRow = await activeDb.queryOne<{
        id: number;
        auth_provider: string;
        password_hash: string;
      }>('SELECT id, auth_provider, password_hash FROM users WHERE id = ? AND is_active = 1', [
        currentUser.id,
      ]);

      if (!userRow) {
        return res.status(404).json({ error: 'Active user account not found.' });
      }

      if (String(userRow.auth_provider || 'LOCAL').toUpperCase() !== 'LOCAL') {
        return res.status(400).json({
          error: 'Password changes are managed by your external identity provider for non-local accounts.',
        });
      }

      if (!(await verifyPasswordAsync(current_password, userRow.password_hash))) {
        return res.status(401).json({ error: 'Current password verification failed.' });
      }
      if (String(new_password) === String(current_password)) {
        return res.status(400).json({ error: 'New password must be different from your current password.' });
      }

      const policy = await getSecurityPolicySettings(activeDb);
      const validation = validatePasswordAgainstPolicy(new_password, policy, { username: currentUser.username });
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const nowIso = new Date().toISOString();
      const nextHash = await hashPasswordAsync(String(new_password));

      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          'UPDATE users SET password_hash = ?, must_change_password = 0, password_reset_requested_at = NULL, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
          [nextHash, nowIso, currentUser.id]
        );
        await tx.execute(
          'UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?',
          [nowIso, currentUser.id, currentSessionId]
        );
        await appendAuditLog(tx, {
          companyId: currentUser.company_id ?? null,
          siteId: null,
          targetType: 'USER',
          targetId: currentUser.id,
          eventType: 'PASSWORD_CHANGED_SELF',
          actorUserId: currentUser.id,
          occurredAt: nowIso,
          reason: 'User changed their own local password; other active sessions revoked.',
        });
      });

      res.json({ success: true, message: 'Password updated successfully. Other active sessions have been signed out.' });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to change password');
    }
  });

  // Anti-enumeration self-service Forgot Password request (logs admin-reviewable request for active LOCAL non-Global-Admin users)
  app.post('/api/auth/forgot-password-request', async (req: Request, res: Response) => {
    try {
      const rawIdentity = String(req.body?.identity || req.body?.username || '').trim();
      const rawReason = String(req.body?.reason || '').trim().slice(0, 240);
      if (!rawIdentity) {
        return res.status(400).json({ error: 'Username or corporate email is required.' });
      }

      const activeDb = getActiveDb();
      const clientIp = resolveClientIp(req);
      const nowIso = new Date().toISOString();

      const user = await activeDb.queryOne<any>(
        `SELECT u.id, u.username, u.company_id, u.auth_provider, u.is_active
         FROM users u
         WHERE (${caseInsensitiveEquals(activeDb.dialect, 'u.username')}
            OR ${caseInsensitiveEquals(activeDb.dialect, 'u.email')}
            OR ${caseInsensitiveEquals(activeDb.dialect, 'u.ad_upn')})`,
        [rawIdentity, rawIdentity, rawIdentity]
      );

      if (user && user.is_active) {
        const provider = String(user.auth_provider || 'LOCAL').trim().toUpperCase();
        const authz = await resolveUserAuthorizationContext(Number(user.id), activeDb);
        if (provider === 'LOCAL' && !authz.isGlobalAdmin) {
          await activeDb.withTransaction(async (tx) => {
            await tx.execute(
              'UPDATE users SET password_reset_requested_at = ?, updated_at = ? WHERE id = ?',
              [nowIso, nowIso, Number(user.id)]
            );
            await appendAuditLog(tx, {
              companyId: user.company_id !== null && user.company_id !== undefined ? Number(user.company_id) : null,
              siteId: null,
              targetType: 'USER',
              targetId: Number(user.id),
              eventType: 'PASSWORD_RESET_REQUESTED',
              actorUserId: Number(user.id),
              occurredAt: nowIso,
              reason: `Self-service password reset requested from ${clientIp}${rawReason ? ` (${rawReason})` : ''}.`,
            });
          });
        } else {
          // Audit non-eligible reset request safely without exposing account type to caller
          try {
            await appendAuditLog(activeDb, {
              companyId: user.company_id !== null && user.company_id !== undefined ? Number(user.company_id) : null,
              siteId: null,
              targetType: 'AUTH',
              targetId: Number(user.id),
              eventType: 'PASSWORD_RESET_REQUEST_DEFERRED',
              actorUserId: null,
              occurredAt: nowIso,
              reason: `Password reset inquiry from ${clientIp} requires ${authz.isGlobalAdmin ? 'Global Admin break-glass recovery' : `external ${provider} directory reset`}.`,
            });
          } catch {
            // Best-effort audit only
          }
        }
      }

      res.json({
        success: true,
        message:
          'If an active local account matches your entry, an administrator password-reset request has been logged. Corporate SSO / Windows users must reset via Entra ID or Active Directory; Global Administrators must use break-glass recovery.',
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to process password reset request');
    }
  });

  app.post('/api/auth/switch-user', (_req: Request, res: Response) => {
    return res.status(403).json({
      error: 'Instant user switching is disabled. Please log in with valid credentials via /api/auth/login.',
    });
  });

  // ==========================================
  // 2. SYSTEM USERS MANAGEMENT (Scoped Enterprise RBAC)
  // ==========================================
  app.get('/api/master/users', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const scope = resolveAuthorizedScopeForPermission(currentUser, 'users.read', {
        requestedCompanyId: req.query.company_id,
      });

      const activeDb = getActiveDb();
      const nowMs = Date.now();

      let whereSql = '1=1';
      const params: any[] = [];
      if (!scope.isUnrestrictedGlobal) {
        const companyIds = scope.allCompanyIds;
        if (companyIds.length === 0) {
          return res.json([]);
        }
        const ph = companyIds.map(() => '?').join(',');
        // Scoped administrators see only users whose primary company or active RBAC assignment lies in their authorized companies
        // and NEVER Global Admin accounts outside their authority
        whereSql = `(
          (u.company_id IN (${ph}) OR EXISTS (
            SELECT 1 FROM rbac_user_role_assignments ura
            WHERE ura.user_id = u.id AND ura.is_active = 1 AND ura.company_id IN (${ph})
          ))
          AND NOT EXISTS (
            SELECT 1 FROM rbac_user_role_assignments gura
            JOIN rbac_roles gr ON gr.id = gura.role_id
            WHERE gura.user_id = u.id AND gura.is_active = 1 AND gr.code = 'GLOBAL_ADMIN'
          )
        )`;
        params.push(...companyIds, ...companyIds);
      }

      const users = await activeDb.queryAll<any>(
        `SELECT u.id, u.company_id, u.username, u.display_name, u.role_code, u.sub_role,
                u.employee_id, u.email, u.auth_provider, u.ad_domain, u.ad_upn, u.is_active,
                COALESCE(u.is_emergency_admin, 0) as is_emergency_admin,
                COALESCE(u.must_change_password, 0) as must_change_password,
                u.password_reset_requested_at,
                u.failed_login_count, u.locked_until, u.app_access_json, u.password_hash,
                c.code as company_code, c.name as company_name,
                e.employee_number, e.email as employee_email
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         LEFT JOIN employees e ON e.id = u.employee_id
         WHERE ${whereSql}
         ORDER BY u.id ASC`,
        params
      );

      const userIds = users.map((u) => Number(u.id));
      const assignmentsByUser = new Map<number, any[]>();
      const externalIdentitiesByUser = new Map<number, any[]>();
      if (userIds.length > 0) {
        const ph = userIds.map(() => '?').join(',');
        const assignRows = await activeDb.queryAll<any>(
          `SELECT ura.id, ura.user_id, ura.role_id, r.code as role_code, r.name as role_name,
                  ura.scope_type, ura.company_id, c.code as company_code, c.name as company_name,
                  ura.site_id, s.code as site_code, s.name as site_name,
                  ura.effective_from, ura.effective_until, ura.is_active
           FROM rbac_user_role_assignments ura
           JOIN rbac_roles r ON r.id = ura.role_id
           LEFT JOIN companies c ON c.id = ura.company_id
           LEFT JOIN sites s ON s.id = ura.site_id
           WHERE ura.user_id IN (${ph}) AND ura.is_active = 1
           ORDER BY r.hierarchy_rank DESC, ura.id ASC`,
          userIds
        );
        for (const row of assignRows) {
          if (!scope.isUnrestrictedGlobal) {
            const cid = row.company_id !== null && row.company_id !== undefined ? Number(row.company_id) : null;
            const sid = row.site_id !== null && row.site_id !== undefined ? Number(row.site_id) : null;
            const inCompanyWide = cid !== null && scope.companyWideIds.includes(cid);
            const inSiteScope =
              cid !== null &&
              sid !== null &&
              scope.sitePairs.some((p) => p.companyId === cid && p.siteId === sid);
            if (row.scope_type === 'GLOBAL' || (!inCompanyWide && !inSiteScope)) {
              continue;
            }
          }
          const list = assignmentsByUser.get(Number(row.user_id)) || [];
          list.push(row);
          assignmentsByUser.set(Number(row.user_id), list);
        }

        try {
          const extRows = await activeDb.queryAll<any>(
            `SELECT id, user_id, provider_id, issuer_or_tenant, external_subject, external_username, external_email, linked_at, last_login_at
             FROM user_external_identities
             WHERE user_id IN (${ph}) AND status = 'ACTIVE'
             ORDER BY linked_at DESC`,
            userIds
          );
          for (const row of extRows) {
            const list = externalIdentitiesByUser.get(Number(row.user_id)) || [];
            list.push(row);
            externalIdentitiesByUser.set(Number(row.user_id), list);
          }
        } catch {
          // Graceful compatibility before 2026.11.011
        }
      }

      const enrichedUsers = await Promise.all(
        users.map(async ({ app_access_json: _ignoredLegacy, password_hash, ...u }) => {
          const userAuthz = await resolveUserAuthorizationContext(Number(u.id), activeDb);
          return {
            ...u,
            is_emergency_admin: Boolean(u.is_emergency_admin),
            must_change_password: Boolean(u.must_change_password),
            is_locked: Boolean(u.locked_until && new Date(u.locked_until).getTime() > nowMs),
            credential_format: classifyPasswordHashFormat(password_hash),
            app_access: deriveAllowedAppsFromAuthz(userAuthz),
            rbac_assignments: assignmentsByUser.get(Number(u.id)) || [],
            external_identities: externalIdentitiesByUser.get(Number(u.id)) || [],
          };
        })
      );

      res.json(enrichedUsers);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch system users');
    }
  });

  app.post('/api/master/users', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const {
        username,
        display_name,
        role_code,
        rbac_role_code,
        rbac_scope_type,
        rbac_site_id,
        sub_role,
        company_id,
        employee_id,
        email,
        password,
        must_change_password,
        auth_provider = 'LOCAL',
        ad_domain = 'CORP.ASSETPLUS.LOCAL',
        ad_upn,
        app_access,
      } = req.body || {};

      if (!username || !display_name || (!role_code && !rbac_role_code)) {
        return res.status(400).json({ error: 'Username, display name, and role are required' });
      }

      const activeDb = getActiveDb();

      // Determine Enterprise RBAC role & scope (supports both Enterprise RBAC payload and legacy 4-role payload)
      let targetRbacRoleCode: string;
      let targetScopeType: RbacAssignmentScopeType;
      let resolvedCompanyId: number | null = null;
      let resolvedSiteId: number | null =
        rbac_site_id !== undefined && rbac_site_id !== null && String(rbac_site_id).trim() !== ''
          ? Number(rbac_site_id)
          : null;
      let legacyRoleLabel: 'Administrator' | 'Finance' | 'AssetManager' | 'Viewer';

      const hasExplicitCompanyId =
        company_id !== undefined && company_id !== null && String(company_id).trim() !== '';

      if (rbac_role_code && typeof rbac_role_code === 'string') {
        targetRbacRoleCode = rbac_role_code.trim().toUpperCase();
        const roleRow = await activeDb.queryOne<{ id: number; code: string; scope_level: string }>(
          'SELECT id, code, scope_level FROM rbac_roles WHERE code = ? AND is_active = 1',
          [targetRbacRoleCode]
        );
        if (!roleRow) {
          return res.status(400).json({ error: `Unknown or inactive Enterprise RBAC role '${targetRbacRoleCode}'.` });
        }

        const rawScope = String(rbac_scope_type || (roleRow.scope_level === 'GLOBAL' ? 'GLOBAL' : resolvedSiteId ? 'SITE' : 'COMPANY')).toUpperCase();
        if (rawScope !== 'GLOBAL' && rawScope !== 'COMPANY' && rawScope !== 'SITE') {
          return res.status(400).json({ error: 'Invalid rbac_scope_type. Must be GLOBAL, COMPANY, or SITE.' });
        }
        targetScopeType = rawScope as RbacAssignmentScopeType;

        if (targetScopeType === 'GLOBAL') {
          resolvedCompanyId = null;
          resolvedSiteId = null;
        } else {
          if (!hasExplicitCompanyId) {
            return res.status(400).json({ error: `A valid company_id is required for ${targetScopeType}-scoped role '${targetRbacRoleCode}'.` });
          }
          resolvedCompanyId = Number(company_id);
          if (!Number.isInteger(resolvedCompanyId) || resolvedCompanyId <= 0) {
            return res.status(400).json({ error: 'Invalid company_id specified.' });
          }
          if (targetScopeType === 'SITE') {
            if (!resolvedSiteId || !Number.isInteger(resolvedSiteId) || resolvedSiteId <= 0) {
              return res.status(400).json({ error: 'A valid site_id is required for SITE-scoped assignment.' });
            }
            await assertSiteBelongsToCompany(activeDb, resolvedCompanyId, resolvedSiteId);
          } else {
            resolvedSiteId = null;
          }
        }
        legacyRoleLabel = mapRbacRoleToLegacyLabel(targetRbacRoleCode);
      } else {
        const allowedRoles = ['Administrator', 'Finance', 'AssetManager', 'Viewer'];
        if (!allowedRoles.includes(role_code)) {
          return res.status(400).json({ error: 'Invalid RBAC role code' });
        }
        legacyRoleLabel = role_code;

        if (role_code === 'Administrator') {
          if (hasExplicitCompanyId) {
            return res.status(400).json({
              error:
                'Global Administrator accounts have cross-company scope and must have company_id set to null. For company-scoped administration, assign the COMPANY_ADMIN enterprise role.',
            });
          }
          resolvedCompanyId = null;
        } else {
          if (!hasExplicitCompanyId) {
            return res.status(400).json({
              error: `A valid company_id is required for non-Administrator role '${role_code}'.`,
            });
          }
          resolvedCompanyId = Number(company_id);
          if (!Number.isInteger(resolvedCompanyId) || resolvedCompanyId <= 0) {
            return res.status(400).json({ error: 'Invalid company_id specified.' });
          }
        }

        const mapped = mapLegacyRoleConservatively({
          role_code,
          sub_role: sub_role ? String(sub_role) : null,
          app_access_json: null,
          company_id: resolvedCompanyId,
          employee_id: employee_id ? Number(employee_id) : null,
        });
        if (!mapped) {
          return res.status(400).json({ error: 'Unable to derive a safe scoped RBAC assignment for the requested role/company.' });
        }
        targetRbacRoleCode = mapped.roleCode;
        targetScopeType = mapped.scopeType;
      }

      // Verify actor holds `users.create` in target scope AND delegation authority for target RBAC role
      assertPermissionInScope(currentUser, 'users.create', {
        companyId: resolvedCompanyId,
        siteId: resolvedSiteId,
        requiresCompanyWide: targetScopeType !== 'SITE',
      });

      const targetRoleObj = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM rbac_roles WHERE code = ? AND is_active = 1',
        [targetRbacRoleCode]
      );
      if (!targetRoleObj) {
        return res.status(400).json({ error: `Enterprise RBAC role '${targetRbacRoleCode}' not found.` });
      }

      await assertCanManageRoleAssignment(activeDb, {
        actor: currentUser,
        targetUserId: -1, // new user
        targetRoleId: targetRoleObj.id,
        scopeType: targetScopeType,
        companyId: resolvedCompanyId,
        siteId: resolvedSiteId,
        operation: 'ASSIGN',
      });

      if (resolvedCompanyId !== null) {
        const companyExists = await activeDb.queryOne<{ id: number }>(
          'SELECT id FROM companies WHERE id = ? AND is_active = 1',
          [resolvedCompanyId]
        );
        if (!companyExists) {
          return res.status(400).json({ error: 'Specified company_id does not reference an active company.' });
        }
      }

      const parsedEmployeeId =
        employee_id !== undefined && employee_id !== null && String(employee_id).trim() !== ''
          ? Number(employee_id)
          : null;
      if (parsedEmployeeId !== null) {
        if (!Number.isInteger(parsedEmployeeId) || parsedEmployeeId <= 0) {
          return res.status(400).json({ error: 'Invalid employee_id specified.' });
        }
        const empRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM employees WHERE id = ?',
          [parsedEmployeeId]
        );
        if (!empRow) {
          return res.status(400).json({ error: 'Specified employee_id does not exist.' });
        }
        if (resolvedCompanyId === null || Number(empRow.company_id) !== Number(resolvedCompanyId)) {
          return res.status(400).json({
            error: 'Employee does not belong to the target user company.',
          });
        }
      }

      const normalizedAuthProvider = String(auth_provider || 'LOCAL').trim().toUpperCase();
      let effectivePassword = typeof password === 'string' ? password.trim() : '';
      if (normalizedAuthProvider === 'LOCAL') {
        const policy = await getSecurityPolicySettings(activeDb);
        const validation = validatePasswordAgainstPolicy(effectivePassword, policy, { username: typeof username === "string" ? username : null });
        if (!validation.valid) {
          return res.status(400).json({ error: validation.error });
        }
      } else if (!effectivePassword) {
        effectivePassword = crypto.randomBytes(32).toString('hex');
      }

      const now = new Date().toISOString();
      const passHash = hashPassword(effectivePassword);
      const normalizedUsername = String(username).trim().toLowerCase();
      const upnVal = ad_upn || `${normalizedUsername}@corp.assetplus.local`;
      const emailVal = email || `${normalizedUsername}@assetplus.local`;

      const mustChangeOnNextLogin = normalizedAuthProvider === 'LOCAL' && Boolean(must_change_password);
      try {
        const insertedId = await activeDb.withTransaction(async (tx) => {
          const newId = await tx.executeInsert(
            `INSERT INTO users (
              username, display_name, role_code, sub_role, company_id, employee_id,
              email, password_hash, must_change_password, auth_provider, ad_domain, ad_upn, app_access_json, is_active,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
            [
              normalizedUsername,
              String(display_name).trim(),
              legacyRoleLabel,
              sub_role || null,
              resolvedCompanyId,
              parsedEmployeeId,
              emailVal,
              passHash,
              mustChangeOnNextLogin ? 1 : 0,
              normalizedAuthProvider,
              normalizedAuthProvider === 'ACTIVE_DIRECTORY' ? ad_domain : (ad_domain || null),
              normalizedAuthProvider === 'ACTIVE_DIRECTORY' ? upnVal : (upnVal || null),
              now,
              now,
            ]
          );

          await assignRoleToUserInTx(tx, {
            userId: Number(newId),
            roleCode: targetRbacRoleCode,
            scopeType: targetScopeType,
            companyId: resolvedCompanyId,
            siteId: resolvedSiteId,
            assignedByUserId: currentUser.id,
            reason: `Initial RBAC assignment created during user provisioning by ${currentUser.username}`,
          });

          await bumpRbacAuthzVersionInTx(tx, now);

          await recordRbacAuditEvent(tx, {
            eventType: 'USER_PROVISIONED_WITH_ROLE',
            actorUserId: currentUser.id,
            targetUserId: Number(newId),
            targetRoleId: targetRoleObj.id,
            companyId: resolvedCompanyId,
            siteId: resolvedSiteId,
            decision: 'ALLOW',
            reason: `Provisioned user '${normalizedUsername}' with RBAC role ${targetRbacRoleCode} (${targetScopeType})`,
            metadata: { scopeType: targetScopeType, roleCode: targetRbacRoleCode },
          });

          await appendAuditLog(tx, {
            companyId: resolvedCompanyId,
            siteId: resolvedSiteId,
            targetType: 'USER',
            targetId: Number(newId),
            eventType: 'USER_CREATED',
            actorUserId: currentUser.id,
            occurredAt: now,
            reason: `Provisioned user '${normalizedUsername}' (rbac_role=${targetRbacRoleCode}, scope=${targetScopeType}, company_id=${resolvedCompanyId ?? 'GLOBAL'}, auth=${normalizedAuthProvider})`,
          });
          return Number(newId);
        });

        clearAuthorizationCache();
        const createdAuthz = await resolveUserAuthorizationContext(insertedId, activeDb);

        res.status(201).json({
          id: insertedId,
          username: normalizedUsername,
          role_code: legacyRoleLabel,
          rbac_role_code: targetRbacRoleCode,
          rbac_scope_type: targetScopeType,
          company_id: resolvedCompanyId,
          site_id: resolvedSiteId,
          app_access: deriveAllowedAppsFromAuthz(createdAuthz),
        });
      } catch (err: any) {
        if (err instanceof HttpError) throw err;
        res.status(400).json({ error: err.message });
      }
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create system user');
    }
  });

  app.put('/api/master/users/:id', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const targetId = Number(req.params.id);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return res.status(400).json({ error: 'Invalid user identifier' });
      }

      const {
        display_name,
        role_code,
        sub_role,
        company_id,
        employee_id,
        email,
        password,
        must_change_password,
        auth_provider,
        ad_domain,
        ad_upn,
        is_active,
        app_access,
      } = req.body || {};

      const allowedRoles = ['Administrator', 'Finance', 'AssetManager', 'Viewer'];
      if (role_code && !allowedRoles.includes(role_code)) {
        return res.status(400).json({ error: 'Invalid RBAC role code' });
      }

      const activeDb = getActiveDb();
      const existingRow = await activeDb.queryOne<{
        id: number;
        username: string;
        role_code: string;
        company_id: number | null;
        employee_id: number | null;
        auth_provider: string;
        is_active: number;
        app_access_json: string | null;
      }>(
        'SELECT id, username, role_code, company_id, employee_id, auth_provider, is_active, app_access_json FROM users WHERE id = ?',
        [targetId]
      );

      if (!existingRow) {
        return res.status(404).json({ error: 'User account not found' });
      }

      const isDeactivating = is_active !== undefined && Number(is_active) === 0;
      const hasPasswordUpdate = typeof password === 'string' && password.trim().length > 0;
      const requiredPerm = isDeactivating
        ? 'users.deactivate'
        : hasPasswordUpdate && display_name === undefined && role_code === undefined && company_id === undefined
          ? 'users.password.reset'
          : 'users.update';

      // Enforce full target-user scope governance (protects Global Admins, global-scoped users, unassigned identities, higher-rank targets, and multi-company targets)
      const { targetAuthz } = await assertActorCanManageTargetUser(activeDb, {
        actor: currentUser,
        targetUserId: targetId,
        requiredPermission: requiredPerm,
        mode: 'ACCOUNT_WIDE',
      });

      const effectiveRole = role_code || existingRow.role_code;
      const effectiveAuthProvider = String(auth_provider || existingRow.auth_provider || 'LOCAL')
        .trim()
        .toUpperCase();

      if (targetId === currentUser.id) {
        if (role_code && role_code !== currentUser.role_code) {
          return res.status(400).json({
            error: 'Users cannot modify their own role via user edit.',
          });
        }
        if (isDeactivating) {
          return res.status(400).json({
            error: 'Users cannot deactivate their own active account.',
          });
        }
      }

      const companyIdProvided = company_id !== undefined;
      const hasNonNullCompany =
        company_id !== undefined && company_id !== null && String(company_id).trim() !== '';
      let nextCompanyId: number | null = existingRow.company_id;

      if (effectiveRole === 'Administrator') {
        if (!currentUser.authz?.isGlobalAdmin) {
          return res.status(403).json({
            error: 'Forbidden: Scoped administrators cannot assign Global Administrator privileges.',
          });
        }
        if (hasNonNullCompany) {
          return res.status(400).json({
            error:
              'Global Administrator accounts have cross-company scope and must have company_id set to null. Use Enterprise Role Assignments for company-scoped administrators.',
          });
        }
        nextCompanyId = null;
      } else {
        if (companyIdProvided) {
          if (!hasNonNullCompany) {
            return res.status(400).json({
              error: `A valid company_id is required for non-Administrator role '${effectiveRole}'.`,
            });
          }
          const parsedCompanyId = Number(company_id);
          if (!Number.isInteger(parsedCompanyId) || parsedCompanyId <= 0) {
            return res.status(400).json({ error: 'Invalid company_id specified.' });
          }
          if (!currentUser.authz?.isGlobalAdmin && !currentUser.authz?.authorizedCompanyIds.has(parsedCompanyId)) {
            return res.status(403).json({ error: 'Forbidden: Cannot reassign user to an unauthorized company.' });
          }
          const companyExists = await activeDb.queryOne<{ id: number }>(
            'SELECT id FROM companies WHERE id = ? AND is_active = 1',
            [parsedCompanyId]
          );
          if (!companyExists) {
            return res.status(400).json({ error: 'Specified company_id does not reference an active company.' });
          }
          nextCompanyId = parsedCompanyId;
        } else if (!nextCompanyId && targetAuthz.authorizedCompanyIds.size === 0) {
          return res.status(400).json({
            error: `A valid company_id must be assigned when changing role to '${effectiveRole}'.`,
          });
        }
      }

      let nextPasswordHash: string | null = null;
      if (hasPasswordUpdate) {
        if (requiredPerm !== 'users.password.reset' && !currentUser.authz?.isGlobalAdmin) {
          const targetCompanies = new Set<number>();
          if (existingRow.company_id !== null) targetCompanies.add(Number(existingRow.company_id));
          for (const cid of targetAuthz.authorizedCompanyIds) targetCompanies.add(cid);
          for (const cid of targetCompanies) {
            if (
              !hasPermissionInScope(currentUser, 'users.password.reset', { companyId: cid, requiresCompanyWide: true }) &&
              !hasPermissionInScope(currentUser, 'users.update', { companyId: cid, requiresCompanyWide: true })
            ) {
              return res.status(403).json({ error: 'Forbidden: Missing permission to reset user password.' });
            }
          }
        }
        if (effectiveAuthProvider === 'LOCAL') {
          const policy = await getSecurityPolicySettings(activeDb);
          const validation = validatePasswordAgainstPolicy(password, policy, { username: existingRow.username });
          if (!validation.valid) {
            return res.status(400).json({ error: validation.error });
          }
        }
        nextPasswordHash = hashPassword(password);
      }

      const resolvedEmployeeId =
        employee_id !== undefined
          ? employee_id !== null && String(employee_id).trim() !== ''
            ? Number(employee_id)
            : null
          : existingRow.employee_id;

      if (resolvedEmployeeId !== null && (employee_id !== undefined || companyIdProvided)) {
        if (!Number.isInteger(resolvedEmployeeId) || resolvedEmployeeId <= 0) {
          return res.status(400).json({ error: 'Invalid employee_id specified.' });
        }
        const empRow = await activeDb.queryOne<{ id: number; company_id: number }>(
          'SELECT id, company_id FROM employees WHERE id = ?',
          [resolvedEmployeeId]
        );
        if (!empRow) {
          return res.status(400).json({ error: 'Specified employee_id does not exist.' });
        }
        if (nextCompanyId === null || Number(empRow.company_id) !== Number(nextCompanyId)) {
          return res.status(400).json({
            error: 'Employee does not belong to the target user company.',
          });
        }
      }

      const now = new Date().toISOString();
      const shouldRevokeTargetSessions =
        hasPasswordUpdate ||
        (role_code !== undefined && role_code !== existingRow.role_code) ||
        nextCompanyId !== existingRow.company_id ||
        isDeactivating;

      try {
        await activeDb.withTransaction(async (tx) => {
          // Concurrency-safe last-Global-Admin guard inside the transaction!
          if (isDeactivating || (role_code && existingRow.role_code === 'Administrator' && role_code !== 'Administrator')) {
            await assertNotRemovingLastGlobalAdminInTx(tx, { excludingUserId: targetId });
          }

          let updateQuery = `
            UPDATE users
            SET display_name = COALESCE(?, display_name),
                role_code = COALESCE(?, role_code),
                sub_role = COALESCE(?, sub_role),
                company_id = ?,
                employee_id = ?,
                email = COALESCE(?, email),
                auth_provider = COALESCE(?, auth_provider),
                ad_domain = COALESCE(?, ad_domain),
                ad_upn = COALESCE(?, ad_upn),
                is_active = COALESCE(?, is_active),
                updated_at = ?
          `;
          const params: any[] = [
            display_name || null,
            role_code || null,
            sub_role !== undefined ? sub_role : null,
            nextCompanyId,
            resolvedEmployeeId,
            email || null,
            auth_provider ? effectiveAuthProvider : null,
            ad_domain || null,
            ad_upn || null,
            is_active !== undefined ? Number(is_active) : null,
            now,
          ];

          if (nextPasswordHash) {
            updateQuery += `, password_hash = ?, must_change_password = ?, password_reset_requested_at = NULL, failed_login_count = 0, locked_until = NULL`;
            params.push(nextPasswordHash, Boolean(must_change_password) ? 1 : 0);
          } else if (must_change_password !== undefined && effectiveAuthProvider === 'LOCAL') {
            updateQuery += `, must_change_password = ?`;
            params.push(Boolean(must_change_password) ? 1 : 0);
          }

          updateQuery += ` WHERE id = ?`;
          params.push(targetId);

          await tx.execute(updateQuery, params);

          if (shouldRevokeTargetSessions) {
            const currentSessionId = Number((req as any).currentSessionId || -1);
            if (targetId === currentUser.id) {
              await tx.execute(
                'UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?',
                [now, targetId, currentSessionId]
              );
            } else {
              await tx.execute(
                'UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
                [now, targetId]
              );
            }
          }

          if (isDeactivating || is_active !== undefined) {
            await bumpRbacAuthzVersionInTx(tx, now);
          }

          await appendAuditLog(tx, {
            companyId: nextCompanyId,
            siteId: null,
            targetType: 'USER',
            targetId,
            eventType: hasPasswordUpdate ? 'PASSWORD_RESET_BY_ADMIN' : 'USER_UPDATED',
            actorUserId: currentUser.id,
            occurredAt: now,
            reason: hasPasswordUpdate
              ? `Updated account '${existingRow.username}' including password reset; active sessions invalidated.`
              : `Updated account '${existingRow.username}' (company_id=${nextCompanyId ?? 'GLOBAL'}, active=${is_active !== undefined ? Number(is_active) : existingRow.is_active}).`,
          });
        });

        clearAuthorizationCache();
        res.json({ success: true });
      } catch (err: any) {
        if (err instanceof HttpError) throw err;
        res.status(400).json({ error: err.message });
      }
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update system user');
    }
  });

  // Authorized Administrator account unlock endpoint (Scoped RBAC aware)
  app.post('/api/master/users/:id/unlock', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const targetId = Number(req.params.id);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return res.status(400).json({ error: 'Invalid user identifier' });
      }

      const activeDb = getActiveDb();
      const target = await activeDb.queryOne<{ id: number; username: string; company_id: number | null }>(
        'SELECT id, username, company_id FROM users WHERE id = ?',
        [targetId]
      );
      if (!target) {
        return res.status(404).json({ error: 'User account not found' });
      }

      await assertActorCanManageTargetUser(activeDb, {
        actor: currentUser,
        targetUserId: targetId,
        requiredPermission: 'users.unlock',
        mode: 'ACCOUNT_WIDE',
        allowSiteScoped: true,
      });

      const nowIso = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          'UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
          [nowIso, targetId]
        );
        await appendAuditLog(tx, {
          companyId: target.company_id ?? null,
          siteId: null,
          targetType: 'USER',
          targetId,
          eventType: 'ACCOUNT_UNLOCKED',
          actorUserId: currentUser.id,
          occurredAt: nowIso,
          reason: `Unlocked account '${target.username}' and cleared failed login counter.`,
        });
      });

      res.json({
        success: true,
        userId: targetId,
        username: target.username,
        unlockedAt: nowIso,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to unlock user account');
    }
  });
}
