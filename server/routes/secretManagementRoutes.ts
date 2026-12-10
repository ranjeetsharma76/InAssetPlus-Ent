/**
 * INDOZUKI Enterprise Secret Management Admin API Routes
 * Strictly gated to authenticated Global Administrators (Administrator role + admin app access).
 *
 * SECURITY INVARIANT:
 *   • NEVER return decrypted secret values, passwords, API keys, or raw RMK/DEK bytes in any response.
 *   • NEVER log sensitive input fields or recovery passphrases.
 */

import { Express, Request, Response } from 'express';
import { AuthenticatedUser, HttpError, isGlobalAdmin } from '../authHelpers.ts';
import { getActiveDialect } from '../database/providerRegistry.ts';
import {
  getSecretManagementService,
  SYSTEM_SECRET_IDS,
  VaultLockedError,
} from '../secrets/secretManagementService.ts';
import { ProtectedRecoveryBundle, SecretCategory } from '../secrets/types.ts';

const ALLOWED_CATEGORIES: SecretCategory[] = ['database', 'smtp', 'api_key', 'ldap_ad', 'custom'];

function assertGlobalAdmin(req: Request, res: Response): AuthenticatedUser | null {
  const user = (req as any).user as AuthenticatedUser | null | undefined;
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return null;
  }
  if (!isGlobalAdmin(user)) {
    res.status(403).json({
      error: 'Forbidden: Only Global Administrators may access Secret Management controls.',
    });
    return null;
  }
  return user;
}

function getActorLabel(user: AuthenticatedUser): string {
  return user.username || user.display_name || `admin:${user.id}`;
}

function handleSecretRouteError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof VaultLockedError) {
    return res.status(503).json({
      error: err.message,
      code: err.code,
      vaultLocked: true,
    });
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }
  const msg = err instanceof Error ? err.message : fallbackMessage;
  return res.status(400).json({ error: msg || fallbackMessage });
}

export function registerSecretManagementRoutes(app: Express): void {
  // 1. Secret Management Health, Key Hierarchy Status & DPAPI Guidance
  app.get('/api/admin/secrets/status', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      await svc.refreshFromSharedStorage('system:status_sync', false);
      const status = svc.getStatus();
      const auditIntegrity = svc.verifyAuditChainIntegrity();
      res.json({
        ...status,
        auditChainValid: auditIntegrity.valid,
        auditEventCount: auditIntegrity.checkedCount,
        activeDatabaseProvider: getActiveDialect(),
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to load Secret Management status');
    }
  });

  // 1b. Force Multi-Instance Cache Invalidation & Key-Version Refresh (Azure Key Vault / Shared Storage)
  app.post('/api/admin/secrets/refresh-cache', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      const result = await svc.refreshFromSharedStorage(getActorLabel(user), true);
      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to invalidate cache and refresh keyring');
    }
  });

  // 2. Live Cryptographic Self-Test (RMK unseal -> DEK unwrap -> canary -> AAD tamper check)
  app.post('/api/admin/secrets/self-test', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      const result = await svc.runSelfTest(getActorLabel(user));
      res.json(result);
    } catch (err) {
      return handleSecretRouteError(res, err, 'Cryptographic self-test failed');
    }
  });

  // 3. List Centralized Vault Secret Metadata (STRICTLY ZERO PLAINTEXT VALUES)
  app.get('/api/admin/secrets/entries', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const rawCategory = req.query.category ? String(req.query.category).trim() : '';
      const category =
        rawCategory && ALLOWED_CATEGORIES.includes(rawCategory as SecretCategory)
          ? (rawCategory as SecretCategory)
          : undefined;

      const svc = getSecretManagementService();
      res.json({
        vaultState: svc.getVaultState(),
        entries: svc.listSecrets(category),
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to list secret metadata');
    }
  });

  // 4. Create or Update Encrypted Secret Entry (Write-Only Sensitive Fields)
  app.post('/api/admin/secrets/entries', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const id = String(req.body?.id || '').trim();
      const name = String(req.body?.name || '').trim();
      const category = String(req.body?.category || 'custom').trim() as SecretCategory;
      const description = req.body?.description ? String(req.body.description).trim() : undefined;

      if (!ALLOWED_CATEGORIES.includes(category)) {
        return res.status(400).json({
          error: `Unsupported secret category "${category}". Allowed: ${ALLOWED_CATEGORIES.join(', ')}`,
        });
      }

      const rawMeta =
        req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : {};
      const cleanMeta: Record<string, string | number | boolean | null> = {};
      for (const [k, v] of Object.entries(rawMeta)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
          cleanMeta[k] = v;
        }
      }

      const rawSensitive =
        req.body?.sensitiveValues && typeof req.body.sensitiveValues === 'object'
          ? req.body.sensitiveValues
          : {};
      const cleanSensitive: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawSensitive)) {
        if (typeof v === 'string' && v.length > 0) {
          cleanSensitive[k] = v;
        }
      }

      const preserveExistingSensitiveFields = req.body?.preserveExistingSensitiveFields !== false;

      const svc = getSecretManagementService();
      const saved = await svc.upsertSecret({
        id,
        name,
        category,
        description,
        metadata: cleanMeta,
        sensitiveValues: cleanSensitive,
        preserveExistingSensitiveFields,
        actor: getActorLabel(user),
      });

      res.json({
        success: true,
        entry: saved,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to save encrypted secret');
    }
  });

  // 5. Delete Encrypted Secret Entry
  app.delete('/api/admin/secrets/entries/:id', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const id = String(req.params.id || '').trim();
      if (id === SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE && getActiveDialect() === 'mssql') {
        return res.status(400).json({
          error:
            'Cannot delete the primary SQL Server connection secret while SQL Server is the active database provider. Roll back to SQLite first.',
        });
      }

      const svc = getSecretManagementService();
      const deleted = svc.deleteSecret(id, getActorLabel(user));
      if (!deleted) {
        return res.status(404).json({ error: `Secret "${id}" was not found.` });
      }
      res.json({ success: true, id });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to delete secret');
    }
  });

  // 6. Get Keyring Version History (Metadata & Fingerprints Only — NEVER Key Material)
  app.get('/api/admin/secrets/keys', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      res.json(svc.getKeyringMetadata());
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to load keyring metadata');
    }
  });

  // 7. Controlled DEK Rotation (Mints DEK v(N+1) & Re-encrypts All Secrets With Zero Loss)
  app.post('/api/admin/secrets/rotate-dek', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const reason = req.body?.reason ? String(req.body.reason).trim() : undefined;
      const svc = getSecretManagementService();
      const result = await svc.rotateDek(getActorLabel(user), reason);
      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'DEK rotation failed');
    }
  });

  // 8. Controlled RMK Rotation & Atomic DEK Rewrap
  app.post('/api/admin/secrets/rotate-rmk', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const reason = req.body?.reason ? String(req.body.reason).trim() : undefined;
      const svc = getSecretManagementService();
      const result = await svc.rotateRmkAndRewrapDeks(getActorLabel(user), reason);
      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'RMK rotation and DEK rewrap failed');
    }
  });

  // 9. Export Passphrase-Protected Key Recovery Bundle (.indozuki-keybackup.json)
  app.post('/api/admin/secrets/backup/export', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const passphrase = String(req.body?.passphrase || '');
      const svc = getSecretManagementService();
      const bundle = await svc.exportProtectedBackup(passphrase, getActorLabel(user));

      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `indozuki-keybackup-rmk-v${bundle.rmkVersion}-${stamp}.json`;

      res.json({
        success: true,
        filename,
        bundle,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to export protected key recovery bundle');
    }
  });

  // 10. Validate Protected Recovery Bundle (Non-Destructive Integrity & Passphrase Verification)
  app.post('/api/admin/secrets/backup/validate', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const bundle = req.body?.bundle as ProtectedRecoveryBundle;
      const passphrase = String(req.body?.passphrase || '');
      if (!bundle || typeof bundle !== 'object') {
        return res.status(400).json({ error: 'A parsed recovery bundle JSON payload is required.' });
      }

      const svc = getSecretManagementService();
      const validation = await svc.validateRecoveryBundle(bundle, passphrase, getActorLabel(user));
      res.json(validation);
    } catch (err) {
      return handleSecretRouteError(res, err, 'Recovery bundle validation failed');
    }
  });

  // 11. Restore From Protected Key Backup (Works in Locked Recovery Mode & Server Migration)
  app.post('/api/admin/secrets/recovery/restore', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const bundle = req.body?.bundle as ProtectedRecoveryBundle;
      const passphrase = String(req.body?.passphrase || '');
      const confirmPhrase = String(req.body?.confirmPhrase || '').trim().toUpperCase();

      if (!bundle || typeof bundle !== 'object') {
        return res.status(400).json({ error: 'A valid recovery bundle JSON file is required.' });
      }
      if (confirmPhrase !== 'RESTORE') {
        return res.status(400).json({
          error: 'Explicit confirmation required: type RESTORE to authorize key recovery.',
        });
      }

      const svc = getSecretManagementService();
      const result = await svc.restoreFromRecoveryBundle(bundle, passphrase, getActorLabel(user));
      res.json({
        success: true,
        ...result,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Key recovery restoration failed');
    }
  });

  // 12. Trigger / Verify Legacy INASSET_CONFIG_KEY Vault Migration
  app.post('/api/admin/secrets/legacy/migrate', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      const migration = await svc.migrateLegacyVaultIfNeeded(getActorLabel(user));
      res.json({
        success: migration.status !== 'FAILED',
        legacyMigration: migration,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Legacy vault migration failed');
    }
  });

  // 13. Explicitly Retire Legacy Colocated .inasset-config.key After Verified Migration
  app.post('/api/admin/secrets/legacy/retire-keyfile', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      const migration = svc.retireLegacyKeyfile(getActorLabel(user));
      res.json({
        success: true,
        legacyMigration: migration,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Unable to retire legacy keyfile');
    }
  });

  // 14. Key Operations Audit Ledger (JSON or CSV Export)
  app.get('/api/admin/secrets/audit', async (req: Request, res: Response) => {
    try {
      const user = assertGlobalAdmin(req, res);
      if (!user) return;

      const svc = getSecretManagementService();
      const format = String(req.query.format || '').toLowerCase();

      if (format === 'csv') {
        const csv = svc.buildAuditCsv();
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="indozuki_secret_audit_ledger.csv"');
        return res.send(csv);
      }

      const events = svc.readAuditLog();
      const integrity = svc.verifyAuditChainIntegrity();
      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="indozuki_secret_audit_ledger.json"');
        return res.send(JSON.stringify({ integrity, events }, null, 2));
      }

      res.json({
        integrity,
        events,
      });
    } catch (err) {
      return handleSecretRouteError(res, err, 'Failed to read key audit ledger');
    }
  });
}
