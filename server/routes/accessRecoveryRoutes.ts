/**
 * AssetPlus Enterprise Edition — Password reset without email
 *
 *   POST /api/master/users/:id/password-reset-code   (RBAC users.password.reset) { resetMfa?: boolean }
 *        -> one-time code shown once to the administrator
 *   POST /api/auth/password-reset/redeem             (PUBLIC, rate limited) { username, code, new_password }
 *        -> sets the user's own new password; the user then signs in normally
 *
 * Break-glass when no administrator can sign in: `npm run access:recover -- --user <username>` on the server.
 * See server/auth/accessRecoveryService.ts.
 */

import { Express, Request, Response } from 'express';
import { getActiveDb } from '../database/providerRegistry.ts';
import { AuthenticatedUser, handleRouteError } from '../authHelpers.ts';
import { hashPasswordAsync } from '../middleware/authMiddleware.ts';
import { getSecurityPolicySettings, validatePasswordAgainstPolicy } from '../security/passwordPolicy.ts';
import { resolveRequestClientIp } from '../auth/sessionService.ts';
import { assertActorCanManageTargetUser } from '../rbac/authorizationEngine.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  applyRecoveredPassword,
  consumeResetTicket,
  issueAdminResetTicket,
  resetCodeTtlMinutes,
} from '../auth/accessRecoveryService.ts';

export function registerAccessRecoveryRoutes(app: Express) {
  app.post('/api/master/users/:id/password-reset-code', async (req: Request, res: Response) => {
    try {
      const currentUser: AuthenticatedUser = req.user!;
      const targetId = Number(req.params.id);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return res.status(400).json({ error: 'Invalid user identifier' });
      }
      if (targetId === currentUser.id) {
        return res.status(400).json({ error: 'Use Change Password from your own profile menu instead.' });
      }
      const db = getActiveDb();
      const target = await db.queryOne<any>(
        'SELECT id, username, company_id, auth_provider, is_active FROM users WHERE id = ?',
        [targetId]
      );
      if (!target) return res.status(404).json({ error: 'User account not found' });
      const provider = String(target.auth_provider || 'LOCAL').toUpperCase();
      if (provider !== 'LOCAL' && provider !== 'LOCAL_AUTH') {
        return res.status(400).json({
          error: 'This user signs in through Windows / Microsoft Entra ID. Reset their password in Active Directory or Entra ID.',
        });
      }
      if (!target.is_active) {
        return res.status(400).json({ error: 'Reactivate this account before issuing a reset code.' });
      }

      await assertActorCanManageTargetUser(db, {
        actor: currentUser,
        targetUserId: targetId,
        requiredPermission: 'users.password.reset',
        mode: 'ACCOUNT_WIDE',
        allowSiteScoped: false,
      });

      const resetMfa = Boolean(req.body?.resetMfa);
      const result = await db.withTransaction(async (tx) => {
        const issued = await issueAdminResetTicket(tx, {
          targetUserId: targetId,
          issuedByUserId: currentUser.id,
          resetMfa,
        });
        await appendAuditLog(tx, {
          companyId: target.company_id ?? null,
          siteId: null,
          targetType: 'USER',
          targetId,
          eventType: 'PASSWORD_RESET_CODE_ISSUED',
          actorUserId: currentUser.id,
          occurredAt: new Date().toISOString(),
          reason: `One-time password reset code issued for '${target.username}' (valid ${resetCodeTtlMinutes()} min${
            resetMfa ? ', also resets two-step verification' : ''
          }).`,
        });
        return issued;
      });

      res.json({
        success: true,
        username: target.username,
        code: result.code,
        expiresAt: result.expiresAt,
        validForMinutes: resetCodeTtlMinutes(),
        resetsMfa: resetMfa,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to issue password reset code');
    }
  });

  app.post('/api/auth/password-reset/redeem', async (req: Request, res: Response) => {
    try {
      const username = String(req.body?.username || '').trim();
      const code = String(req.body?.code || '');
      const newPassword = String(req.body?.new_password || '');
      if (!username || !code || !newPassword) {
        return res.status(400).json({ error: 'Username, reset code and a new password are required.' });
      }
      const db = getActiveDb();
      const clientIp = resolveRequestClientIp(req);

      // Check the password first so a weak password does not burn the code
      const policy = await getSecurityPolicySettings(db);
      const validation = validatePasswordAgainstPolicy(newPassword, policy, { username });
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }
      const nextHash = await hashPasswordAsync(newPassword);

      // Outside the transaction so that failed attempts are counted even though the request fails
      const ticket = await consumeResetTicket(db, username, code);
      const redeemed = await db.withTransaction(async (tx) => {
        await applyRecoveredPassword(tx, ticket, nextHash);
        await appendAuditLog(tx, {
          companyId: ticket.companyId,
          siteId: null,
          targetType: 'USER',
          targetId: ticket.userId,
          eventType: 'PASSWORD_RESET_WITH_CODE',
          actorUserId: ticket.userId,
          occurredAt: new Date().toISOString(),
          reason: `Password reset with a ${ticket.source === 'HOST' ? 'server-issued (break-glass)' : 'administrator-issued'} one-time code from ${clientIp}; all sessions revoked${
            ticket.resetMfa ? '; two-step verification reset' : ''
          }.`,
        });
        return ticket;
      });

      res.json({
        success: true,
        username: redeemed.username,
        mfaReset: redeemed.resetMfa,
        message: 'Your password has been changed. Sign in with your new password.',
      });
    } catch (err) {
      return handleRouteError(res, err, 'Password reset failed');
    }
  });
}
