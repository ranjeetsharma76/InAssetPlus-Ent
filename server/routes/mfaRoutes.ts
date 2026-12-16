/**
 * AssetPlus Enterprise Edition — Two-step verification routes (audit A-03)
 *
 * Sign-in challenge (PUBLIC, rate limited; only valid with a challenge token from a successful password check):
 *   POST /api/auth/mfa/challenge/verify          { challengeToken, code }   -> session
 *   POST /api/auth/mfa/challenge/enroll/start    { challengeToken }         -> QR / key for first-time setup
 *   POST /api/auth/mfa/challenge/enroll/confirm  { challengeToken, code }   -> recovery codes + session
 *
 * Self-service (AUTHENTICATED_ONLY):
 *   GET  /api/auth/mfa/status
 *   POST /api/auth/mfa/setup/start
 *   POST /api/auth/mfa/setup/confirm             { code }
 *   POST /api/auth/mfa/recovery-codes            { password }
 *   POST /api/auth/mfa/disable                   { password, code }
 *
 * Administration (RBAC users.unlock):
 *   POST /api/master/users/:id/mfa/reset
 */

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { AuthenticatedUser, HttpError, handleRouteError } from '../authHelpers.ts';
import { verifyPasswordAsync } from '../middleware/authMiddleware.ts';
import { getSecurityPolicySettings } from '../security/passwordPolicy.ts';
import { issueApplicationSession, resolveRequestClientIp } from '../auth/sessionService.ts';
import {
  assertActorCanManageTargetUser,
  resolveUserAuthorizationContext,
} from '../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  confirmEnrolment,
  consumeMfaChallenge,
  getMfaChallenge,
  getMfaFactor,
  getMfaStatus,
  isMfaEnabled,
  isMfaRequiredForUser,
  recordMfaChallengeFailure,
  regenerateRecoveryCodes,
  removeMfaFactor,
  startEnrolment,
  verifySecondFactor,
} from '../auth/mfaService.ts';

const CHALLENGE_EXPIRED_MSG = 'Your sign-in session has expired. Please sign in again.';

async function loadChallengeUser(userId: number) {
  const db = getActiveDb();
  return db.queryOne<any>(
    `SELECT u.*, c.code as company_code, c.name as company_name
     FROM users u
     LEFT JOIN companies c ON c.id = u.company_id
     WHERE u.id = ?`,
    [userId]
  );
}

/** Counts a wrong code against the same lockout policy as wrong passwords. */
async function recordSecondFactorFailure(userId: number, clientIp: string, purpose: string): Promise<void> {
  const db = getActiveDb();
  const policy = await getSecurityPolicySettings(db);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await db.withTransaction(async (tx) => {
    await tx.execute(
      'UPDATE users SET failed_login_count = failed_login_count + 1, updated_at = ? WHERE id = ?',
      [nowIso, userId]
    );
    const refreshed = await tx.queryOne<{ failed_login_count: number }>(
      'SELECT failed_login_count FROM users WHERE id = ?',
      [userId]
    );
    const fails = Number(refreshed?.failed_login_count || 1);
    if (fails >= policy.maxFailedLogins) {
      const lockUntil = new Date(nowMs + policy.lockoutDurationMinutes * 60_000).toISOString();
      await tx.execute('UPDATE users SET locked_until = ?, updated_at = ? WHERE id = ?', [lockUntil, nowIso, userId]);
      await appendAuditLog(tx, {
        companyId: null,
        siteId: null,
        targetType: 'AUTH',
        targetId: userId,
        eventType: 'ACCOUNT_LOCKED',
        actorUserId: userId,
        occurredAt: nowIso,
        reason: `Account temporarily locked after ${fails} failed sign-in attempts (two-step verification) from ${clientIp}`,
      });
    }
    await appendAuditLog(tx, {
      companyId: null,
      siteId: null,
      targetType: 'AUTH',
      targetId: userId,
      eventType: 'MFA_VERIFY_FAILED',
      actorUserId: userId,
      occurredAt: nowIso,
      reason: `Invalid two-step verification code during ${purpose.toLowerCase()} sign-in from ${clientIp}`,
    });
  });
}

/** Re-validates the account between the password step and the code step. */
async function assertChallengeUserStillAllowed(user: any, purpose: 'LOGIN' | 'EMERGENCY'): Promise<void> {
  if (!user || !user.is_active) throw new HttpError(401, CHALLENGE_EXPIRED_MSG);
  const lockedUntilMs = user.locked_until ? new Date(user.locked_until).getTime() : 0;
  if (lockedUntilMs > Date.now()) {
    throw new HttpError(401, 'Invalid username or password, or sign-in is temporarily restricted.');
  }
  if (purpose === 'EMERGENCY') {
    const authz = await resolveUserAuthorizationContext(Number(user.id), getActiveDb());
    if (!Number(user.is_emergency_admin) || !authz.isGlobalAdmin) throw new HttpError(401, CHALLENGE_EXPIRED_MSG);
  }
}

async function issueSessionAfterSecondFactor(
  req: Request,
  res: Response,
  user: any,
  purpose: 'LOGIN' | 'EMERGENCY',
  method: string
) {
  const clientIp = resolveRequestClientIp(req);
  const sessionResult = await issueApplicationSession({
    db: getActiveDb(),
    req,
    res,
    userRow: user,
    authProvider: 'LOCAL_AUTH',
    isEmergencySession: purpose === 'EMERGENCY',
    resetLocalLockout: true,
    auditEventType: purpose === 'EMERGENCY' ? 'EMERGENCY_ADMIN_LOGIN_SUCCESS' : 'LOGIN_SUCCESS',
    auditReason:
      purpose === 'EMERGENCY'
        ? `Protected Local Emergency Administrator '${user.username}' authenticated with two-step verification (${method}) from ${clientIp}.`
        : `Local sign-in with two-step verification (${method}) from ${clientIp}.`,
  });
  return { success: true, ...(purpose === 'EMERGENCY' ? { emergencySession: true } : {}), ...sessionResult };
}

function isLocalAccount(user: { auth_provider?: string | null } | null | undefined): boolean {
  const provider = String(user?.auth_provider || 'LOCAL').toUpperCase();
  return provider === 'LOCAL' || provider === 'LOCAL_AUTH';
}

export function registerMfaRoutes(app: Express) {
  // ---------------------------------------------------------------------
  // Sign-in challenge
  // ---------------------------------------------------------------------

  app.post('/api/auth/mfa/challenge/verify', async (req: Request, res: Response) => {
    try {
      const { challengeToken, code } = req.body || {};
      const challenge = getMfaChallenge(challengeToken);
      if (challenge.enrollmentRequired) {
        return res.status(409).json({ error: 'Two-step verification must be set up first.', enrollmentRequired: true });
      }
      if (typeof code !== 'string' || !code.trim()) {
        return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app or a recovery code.' });
      }
      const user = await loadChallengeUser(challenge.userId);
      await assertChallengeUserStillAllowed(user, challenge.purpose);

      const method = await verifySecondFactor(getActiveDb(), challenge.userId, code);
      if (!method) {
        const exhausted = recordMfaChallengeFailure(challenge.key);
        await recordSecondFactorFailure(challenge.userId, resolveRequestClientIp(req), challenge.purpose);
        return res.status(401).json({
          error: exhausted
            ? 'Too many incorrect codes. Please sign in again.'
            : 'That code is not valid. Try the current code from your authenticator app.',
          challengeExpired: exhausted,
        });
      }

      consumeMfaChallenge(challenge.key);
      const result = await issueSessionAfterSecondFactor(
        req,
        res,
        user,
        challenge.purpose,
        method === 'recovery' ? 'recovery code' : 'authenticator app'
      );
      const remaining = method === 'recovery' ? (await getMfaStatus(getActiveDb(), user, null)).recoveryCodesRemaining : undefined;
      res.json({ ...result, usedRecoveryCode: method === 'recovery', recoveryCodesRemaining: remaining });
    } catch (err) {
      return handleRouteError(res, err, 'Two-step verification failed');
    }
  });

  app.post('/api/auth/mfa/challenge/enroll/start', async (req: Request, res: Response) => {
    try {
      const challenge = getMfaChallenge(req.body?.challengeToken);
      if (!challenge.enrollmentRequired) {
        return res.status(409).json({ error: 'Two-step verification is already set up for this account.' });
      }
      const user = await loadChallengeUser(challenge.userId);
      await assertChallengeUserStillAllowed(user, challenge.purpose);
      const setup = await startEnrolment(getActiveDb(), challenge.userId, String(user.username));
      res.json({ success: true, ...setup });
    } catch (err) {
      return handleRouteError(res, err, 'Could not start two-step verification setup');
    }
  });

  app.post('/api/auth/mfa/challenge/enroll/confirm', async (req: Request, res: Response) => {
    try {
      const { challengeToken, code } = req.body || {};
      const challenge = getMfaChallenge(challengeToken);
      if (!challenge.enrollmentRequired) {
        return res.status(409).json({ error: 'Two-step verification is already set up for this account.' });
      }
      const user = await loadChallengeUser(challenge.userId);
      await assertChallengeUserStillAllowed(user, challenge.purpose);

      let recoveryCodes: string[];
      try {
        ({ recoveryCodes } = await confirmEnrolment(getActiveDb(), challenge.userId, String(code || '')));
      } catch (err) {
        if (err instanceof HttpError && err.status === 400) {
          const exhausted = recordMfaChallengeFailure(challenge.key);
          if (exhausted) {
            return res.status(401).json({ error: 'Too many incorrect codes. Please sign in again.', challengeExpired: true });
          }
        }
        throw err;
      }

      consumeMfaChallenge(challenge.key);
      const nowIso = new Date().toISOString();
      await appendAuditLog(getActiveDb(), {
        companyId: user.company_id ?? null,
        siteId: null,
        targetType: 'USER',
        targetId: Number(user.id),
        eventType: 'MFA_ENABLED',
        actorUserId: Number(user.id),
        occurredAt: nowIso,
        reason: `Two-step verification set up during sign-in (required by policy) from ${resolveRequestClientIp(req)}.`,
      });
      const result = await issueSessionAfterSecondFactor(req, res, user, challenge.purpose, 'authenticator app');
      res.json({ ...result, recoveryCodes });
    } catch (err) {
      return handleRouteError(res, err, 'Could not complete two-step verification setup');
    }
  });

  // ---------------------------------------------------------------------
  // Self-service
  // ---------------------------------------------------------------------

  app.get('/api/auth/mfa/status', async (req: Request, res: Response) => {
    try {
      const user: AuthenticatedUser = req.user!;
      const status = await getMfaStatus(getActiveDb(), user as any, user.authz);
      res.json({ ...status, eligible: isLocalAccount(user as any) });
    } catch (err) {
      return handleRouteError(res, err, 'Could not read two-step verification status');
    }
  });

  app.post('/api/auth/mfa/setup/start', async (req: Request, res: Response) => {
    try {
      const user: AuthenticatedUser = req.user!;
      if (!isLocalAccount(user as any)) {
        return res.status(400).json({
          error: 'Your account signs in through your organization’s identity provider, which handles two-step verification.',
        });
      }
      const existing = await getMfaFactor(getActiveDb(), user.id);
      if (isMfaEnabled(existing)) {
        return res.status(409).json({ error: 'Two-step verification is already turned on.' });
      }
      const setup = await startEnrolment(getActiveDb(), user.id, user.username);
      res.json({ success: true, ...setup });
    } catch (err) {
      return handleRouteError(res, err, 'Could not start two-step verification setup');
    }
  });

  app.post('/api/auth/mfa/setup/confirm', async (req: Request, res: Response) => {
    try {
      const user: AuthenticatedUser = req.user!;
      const existing = await getMfaFactor(getActiveDb(), user.id);
      if (isMfaEnabled(existing)) {
        return res.status(409).json({ error: 'Two-step verification is already turned on.' });
      }
      const { recoveryCodes } = await confirmEnrolment(getActiveDb(), user.id, String(req.body?.code || ''));
      await appendAuditLog(getActiveDb(), {
        companyId: user.company_id ?? null,
        siteId: null,
        targetType: 'USER',
        targetId: user.id,
        eventType: 'MFA_ENABLED',
        actorUserId: user.id,
        occurredAt: new Date().toISOString(),
        reason: 'Two-step verification turned on by the user.',
      });
      res.json({ success: true, recoveryCodes });
    } catch (err) {
      return handleRouteError(res, err, 'Could not turn on two-step verification');
    }
  });

  app.post('/api/auth/mfa/recovery-codes', async (req: Request, res: Response) => {
    try {
      const user: AuthenticatedUser = req.user!;
      const db = getActiveDb();
      const row = await db.queryOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [user.id]);
      if (!row || !(await verifyPasswordAsync(String(req.body?.password || ''), row.password_hash))) {
        return res.status(401).json({ error: 'Your current password is incorrect.' });
      }
      const recoveryCodes = await regenerateRecoveryCodes(db, user.id);
      await appendAuditLog(db, {
        companyId: user.company_id ?? null,
        siteId: null,
        targetType: 'USER',
        targetId: user.id,
        eventType: 'MFA_RECOVERY_CODES_REGENERATED',
        actorUserId: user.id,
        occurredAt: new Date().toISOString(),
        reason: 'Two-step verification recovery codes regenerated by the user.',
      });
      res.json({ success: true, recoveryCodes });
    } catch (err) {
      return handleRouteError(res, err, 'Could not create new recovery codes');
    }
  });

  app.post('/api/auth/mfa/disable', async (req: Request, res: Response) => {
    try {
      const user: AuthenticatedUser = req.user!;
      const db = getActiveDb();
      const fullUser = await db.queryOne<any>('SELECT id, password_hash, is_emergency_admin FROM users WHERE id = ?', [user.id]);
      if (isMfaRequiredForUser(fullUser || {}, user.authz)) {
        return res.status(403).json({
          error: 'Two-step verification is required for administrator accounts and cannot be turned off.',
        });
      }
      if (!fullUser || !(await verifyPasswordAsync(String(req.body?.password || ''), fullUser.password_hash))) {
        return res.status(401).json({ error: 'Your current password is incorrect.' });
      }
      const method = await verifySecondFactor(db, user.id, String(req.body?.code || ''));
      if (!method) {
        return res.status(401).json({ error: 'That code is not valid. Try the current code from your authenticator app.' });
      }
      await removeMfaFactor(db, user.id);
      await appendAuditLog(db, {
        companyId: user.company_id ?? null,
        siteId: null,
        targetType: 'USER',
        targetId: user.id,
        eventType: 'MFA_DISABLED',
        actorUserId: user.id,
        occurredAt: new Date().toISOString(),
        reason: 'Two-step verification turned off by the user.',
      });
      res.json({ success: true });
    } catch (err) {
      return handleRouteError(res, err, 'Could not turn off two-step verification');
    }
  });

  // ---------------------------------------------------------------------
  // Administrator reset (lost phone)
  // ---------------------------------------------------------------------

  app.post('/api/master/users/:id/mfa/reset', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const targetId = Number(req.params.id);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return res.status(400).json({ error: 'Invalid user identifier' });
      }
      if (targetId === currentUser.id) {
        return res.status(400).json({
          error: 'You cannot reset your own two-step verification. Ask another administrator, or use a recovery code.',
        });
      }
      const db = getActiveDb();
      const target = await db.queryOne<{ id: number; username: string; company_id: number | null }>(
        'SELECT id, username, company_id FROM users WHERE id = ?',
        [targetId]
      );
      if (!target) return res.status(404).json({ error: 'User account not found' });

      await assertActorCanManageTargetUser(db, {
        actor: currentUser,
        targetUserId: targetId,
        requiredPermission: 'users.unlock',
        mode: 'ACCOUNT_WIDE',
        allowSiteScoped: true,
      });

      const existed = isMfaEnabled(await getMfaFactor(db, targetId));
      const nowIso = new Date().toISOString();
      await db.withTransaction(async (tx) => {
        await removeMfaFactor(tx, targetId);
        await appendAuditLog(tx, {
          companyId: target.company_id ?? null,
          siteId: null,
          targetType: 'USER',
          targetId,
          eventType: 'MFA_RESET_BY_ADMIN',
          actorUserId: currentUser.id,
          occurredAt: nowIso,
          reason: `Two-step verification reset for '${target.username}'. The user will set it up again at next sign-in if it is required.`,
        });
      });
      res.json({ success: true, userId: targetId, username: target.username, hadMfa: existed, resetAt: nowIso });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to reset two-step verification');
    }
  });
}

/** Used by the password sign-in routes: decides whether a second step is needed. */
export async function evaluateMfaForPasswordLogin(user: any, authz: any): Promise<{
  needed: boolean;
  enrollmentRequired: boolean;
}> {
  const factor = await getMfaFactor(getActiveDb(), Number(user.id));
  const enabled = isMfaEnabled(factor);
  const required = isMfaRequiredForUser(user, authz);
  return { needed: enabled || required, enrollmentRequired: !enabled };
}

