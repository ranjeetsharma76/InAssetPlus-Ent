/**
 * Wave 3 (3A–3E) + Phase 5A — Secure Setup, Configuration & Recovery API Routes
 *
 * Mounts strictly scoped host-authorized setup and recovery endpoints under `/api/provisioning/*`:
 *   - GET  /api/provisioning/status                       (public, read-only, zero secrets)
 *   - POST /api/provisioning/setup/session                (host-authorized single-use setup token -> setup session)
 *   - GET  /api/provisioning/setup/prerequisites          (setup session -> non-destructive prerequisite checks)
 *   - GET  /api/provisioning/setup/state                  (setup session -> sanitized resumable wizard state)
 *   - POST /api/provisioning/setup/progress               (setup session -> persist non-sensitive wizard progress)
 *   - POST /api/provisioning/setup/database/test          (setup session -> test SQLite or SQL Server connectivity)
 *   - POST /api/provisioning/setup/database/configure     (setup session -> configure SQLite or SQL Server + migrations)
 *   - GET  /api/provisioning/setup/secrets/status         (setup session -> inspect RMK/DEK & key protector status)
 *   - POST /api/provisioning/setup/secrets/backup-export  (setup session -> export Protected Key Backup bundle)
 *   - POST /api/provisioning/setup/secrets/confirm        (setup session -> verify & confirm secret custody readiness)
 *   - POST /api/provisioning/setup/complete               (setup session -> provision Global Admin, RBAC, Org & Auth)
 *   - POST /api/provisioning/recovery/session             (separate recovery token -> restricted recovery session)
 *   - GET  /api/provisioning/recovery/diagnostics         (recovery session -> sanitized diagnostics & layer summary)
 *   - GET  /api/provisioning/recovery/backups             (recovery session -> list available local backup archives)
 *   - POST /api/provisioning/recovery/backups/validate    (recovery session -> deep backup validation & restore preview)
 *   - POST /api/provisioning/recovery/database/reconnect  (recovery session -> test & reattach SQLite/MSSQL database)
 *   - POST /api/provisioning/recovery/restore             (recovery session -> confirmed restore or interrupted reconciliation)
 *   - POST /api/provisioning/recovery/vault/restore-key-backup (recovery session -> restore Protected Key Backup)
 *   - POST /api/provisioning/recovery/action              (recovery session -> explicit lifecycle recovery actions)
 *   - POST /api/provisioning/session/logout               (revokes active setup or recovery session)
 */

import { Express, Request, Response } from 'express';
import {
  cancelRecoveryUploadedBackupWithSession,
  completeSetupWithSession,
  configureSetupDatabaseWithSession,
  confirmSetupSecretProtectionWithSession,
  executeRecoveryActionWithSession,
  executeRecoveryRestoreUploadedWithSession,
  executeRecoveryRestoreWithSession,
  exportSetupProtectedKeyBackupWithSession,
  getProvisioningStatusSnapshot,
  getRecoveryDiagnosticsWithSession,
  getSetupPrerequisitesWithSession,
  getSetupSecretProtectionStatusWithSession,
  getSetupStateWithSession,
  listRecoveryBackupsWithSession,
  ProvisioningError,
  reconnectRecoveryDatabaseWithSession,
  restoreRecoveryVaultKeyBackupWithSession,
  revokeProvisioningSession,
  saveSetupProgressWithSession,
  stageRecoveryUploadedBackupWithSession,
  startProvisioningSession,
  testSetupDatabaseConnectionWithSession,
  validateRecoveryBackupWithSession,
} from '../provisioning/provisioningService.ts';
import { RecoveryActionType } from '../provisioning/types.ts';

function extractProvisioningToken(req: Request): string | null {
  const customHeader = req.headers['x-inasset-provisioning-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  return null;
}

function resolveClientIp(req: Request): string {
  // Rely strictly on Express req.ip (only honors X-Forwarded-For when trust proxy trusts the connecting peer)
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function handleProvisioningError(res: Response, err: any, fallback: string) {
  if (err instanceof ProvisioningError) {
    return res.status(err.status).json({
      error: err.message,
      code: err.code,
    });
  }
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  return res.status(status).json({
    error: err?.message || fallback,
    code: err?.code || 'PROVISIONING_INTERNAL_ERROR',
  });
}

function requireToken(req: Request, res: Response, scopeLabel: 'setup' | 'recovery'): string | null {
  const token = extractProvisioningToken(req);
  if (!token) {
    res.status(401).json({
      error: `An active restricted ${scopeLabel} session token is required.`,
      code: 'PROVISIONING_SESSION_REQUIRED',
    });
    return null;
  }
  return token;
}

export function registerProvisioningRoutes(app: Express): void {
  // 1. Public, read-only, non-sensitive installation lifecycle status
  app.get('/api/provisioning/status', (_req: Request, res: Response) => {
    try {
      const snapshot = getProvisioningStatusSnapshot();
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(snapshot);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to read installation provisioning status.');
    }
  });

  // 2. Host-authorized first-run setup session exchange (single-use, short-lived)
  app.post('/api/provisioning/setup/session', (req: Request, res: Response) => {
    try {
      const credential =
        typeof req.body?.bootstrapToken === 'string'
          ? req.body.bootstrapToken
          : typeof req.body?.credential === 'string'
          ? req.body.credential
          : '';
      const sessionTtlSeconds =
        typeof req.body?.sessionTtlSeconds === 'number' ? req.body.sessionTtlSeconds : undefined;

      const result = startProvisioningSession({
        scope: 'setup',
        credential,
        ipAddress: resolveClientIp(req),
        sessionTtlSeconds,
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to authorize setup session.');
    }
  });

  // 2A. Setup Prerequisites (Wave 3A)
  app.get('/api/provisioning/setup/prerequisites', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const report = await getSetupPrerequisitesWithSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(report);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to evaluate installation prerequisites.');
    }
  });

  // 2B. Sanitized Resumable Setup State & Progress (Wave 3A)
  app.get('/api/provisioning/setup/state', (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const state = getSetupStateWithSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(state);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to read setup state.');
    }
  });

  app.post('/api/provisioning/setup/progress', (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const progress = saveSetupProgressWithSession(sessionToken, req.body || {});
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, wizardProgress: progress });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to save installation progress.');
    }
  });

  // 2C. Installation-Time Database Testing & Configuration (Wave 3B)
  app.post('/api/provisioning/setup/database/test', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const result = await testSetupDatabaseConnectionWithSession(sessionToken, req.body || {});
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to test database configuration.');
    }
  });

  app.post('/api/provisioning/setup/database/configure', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const result = await configureSetupDatabaseWithSession(sessionToken, req.body || {});
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to configure database.');
    }
  });

  // 2D. Secret Protection Inspection, Confirmation & Protected Key Backup Export (Wave 3B)
  app.get('/api/provisioning/setup/secrets/status', (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const status = getSetupSecretProtectionStatusWithSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(status);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to inspect secret protection status.');
    }
  });

  app.post('/api/provisioning/setup/secrets/backup-export', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : '';
      const result = await exportSetupProtectedKeyBackupWithSession(sessionToken, passphrase);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to export Protected Key Backup.');
    }
  });

  app.post('/api/provisioning/setup/secrets/confirm', (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;
      const result = confirmSetupSecretProtectionWithSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to confirm secret protection custody.');
    }
  });

  // 3. Complete initial enterprise setup (Wave 3C — strictly active `setup` session)
  app.post('/api/provisioning/setup/complete', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'setup');
      if (!sessionToken) return;

      const result = await completeSetupWithSession({
        sessionToken,
        adminUsername: req.body?.adminUsername,
        adminDisplayName: req.body?.adminDisplayName,
        adminEmail: req.body?.adminEmail,
        adminPassword: req.body?.adminPassword,
        adminPasswordConfirm: req.body?.adminPasswordConfirm,
        enabledAuthProviders: req.body?.enabledAuthProviders,
        installationProfile: req.body?.installationProfile,
        seedStarterOrganization: Boolean(req.body?.seedStarterOrganization),
        company: req.body?.company,
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to complete initial enterprise setup.');
    }
  });

  // 4. Separate host-authorized recovery session exchange (single-use, short-lived)
  app.post('/api/provisioning/recovery/session', (req: Request, res: Response) => {
    try {
      const credential =
        typeof req.body?.recoveryToken === 'string'
          ? req.body.recoveryToken
          : typeof req.body?.credential === 'string'
          ? req.body.credential
          : '';
      const sessionTtlSeconds =
        typeof req.body?.sessionTtlSeconds === 'number' ? req.body.sessionTtlSeconds : undefined;

      const result = startProvisioningSession({
        scope: 'recovery',
        credential,
        ipAddress: resolveClientIp(req),
        sessionTtlSeconds,
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to authorize recovery session.');
    }
  });

  // 5. Sanitized recovery diagnostics (Wave 3E — strictly active `recovery` session)
  app.get('/api/provisioning/recovery/diagnostics', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const diagnostics = await getRecoveryDiagnosticsWithSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(diagnostics);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to fetch recovery diagnostics.');
    }
  });

  // 5A. List & Deep-Validate Backups for Restore Preview (Wave 3E)
  app.get('/api/provisioning/recovery/backups', (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const result = listRecoveryBackupsWithSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to list recovery backups.');
    }
  });

  app.post('/api/provisioning/recovery/backups/validate', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const filename = typeof req.body?.filename === 'string' ? req.body.filename : '';
      const result = await validateRecoveryBackupWithSession(sessionToken, filename);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to validate backup archive.');
    }
  });

  // 5A-2. Upload & Stage Local Backup Archive in Recovery Console (Wave 6K)
  app.post('/api/provisioning/recovery/backups/upload', async (req: Request, res: Response) => {
    try {
      const origin = req.headers.origin;
      const host = req.headers.host;
      if (origin && host) {
        let originHost = '';
        try {
          originHost = new URL(String(origin)).host;
        } catch {
          return res.status(403).json({
            error: 'Malformed Origin header rejected for recovery backup upload.',
            code: 'CSRF_ORIGIN_REJECTED',
          });
        }
        if (originHost.toLowerCase() !== String(host).toLowerCase()) {
          return res.status(403).json({
            error: 'Cross-origin recovery backup upload blocked by CSRF origin verification.',
            code: 'CSRF_ORIGIN_REJECTED',
          });
        }
      }

      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const rawFilename =
        (typeof req.headers['x-backup-filename'] === 'string' && req.headers['x-backup-filename']) ||
        (typeof req.query?.filename === 'string' && req.query.filename) ||
        'recovery-upload.inasset-backup';

      const result = await stageRecoveryUploadedBackupWithSession({
        sessionToken,
        stream: req,
        originalFilename: rawFilename,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to upload and validate recovery backup archive.');
    }
  });

  app.delete('/api/provisioning/recovery/backups/upload/:uploadId', (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const deleted = cancelRecoveryUploadedBackupWithSession(sessionToken, String(req.params.uploadId || ''));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, deleted });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to delete staged recovery backup upload.');
    }
  });

  app.post('/api/provisioning/recovery/backups/restore-uploaded', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const result = await executeRecoveryRestoreUploadedWithSession(sessionToken, {
        uploadId: typeof req.body?.uploadId === 'string' ? req.body.uploadId : '',
        confirmRestore: typeof req.body?.confirmRestore === 'string' ? req.body.confirmRestore : '',
        reason: typeof req.body?.reason === 'string' ? req.body.reason : '',
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to restore uploaded recovery backup archive.');
    }
  });

  // 5B. Reconnect Database during Recovery (Wave 3E)
  app.post('/api/provisioning/recovery/database/reconnect', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const result = await reconnectRecoveryDatabaseWithSession(sessionToken, req.body || {});
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to reconnect database.');
    }
  });

  // 5C. Execute Explicitly Confirmed Backup Restore or Interrupted-Restore Reconciliation (Wave 3E)
  app.post('/api/provisioning/recovery/restore', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const result = await executeRecoveryRestoreWithSession(sessionToken, req.body || {});
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to execute recovery restoration.');
    }
  });

  // 5D. Restore Secret Vault from Protected Key Backup (Wave 3E)
  app.post('/api/provisioning/recovery/vault/restore-key-backup', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const result = await restoreRecoveryVaultKeyBackupWithSession(sessionToken, {
        bundle: req.body?.bundle,
        passphrase: typeof req.body?.passphrase === 'string' ? req.body.passphrase : '',
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to restore Secret Vault key backup.');
    }
  });

  // 6. Execute explicit recovery action (restricted strictly to active `recovery` session)
  app.post('/api/provisioning/recovery/action', async (req: Request, res: Response) => {
    try {
      const sessionToken = requireToken(req, res, 'recovery');
      if (!sessionToken) return;
      const action = String(req.body?.action || '').trim().toUpperCase() as RecoveryActionType;
      const result = await executeRecoveryActionWithSession({
        sessionToken,
        action,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        confirmReprovision:
          typeof req.body?.confirmReprovision === 'string'
            ? req.body.confirmReprovision
            : undefined,
        migrationResolution:
          req.body?.migrationResolution === 'ROLLBACK_TO_SOURCE' ||
          req.body?.migrationResolution === 'COMPLETE_TO_DESTINATION'
            ? req.body.migrationResolution
            : undefined,
        enableDestinationWrites: Boolean(req.body?.enableDestinationWrites),
      });

      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to execute recovery action.');
    }
  });

  // 7. Revoke active setup or recovery session
  app.post('/api/provisioning/session/logout', (req: Request, res: Response) => {
    try {
      const sessionToken = extractProvisioningToken(req);
      const revoked = revokeProvisioningSession(sessionToken);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ success: true, revoked });
    } catch (err) {
      return handleProvisioningError(res, err, 'Failed to revoke provisioning session.');
    }
  });
}
