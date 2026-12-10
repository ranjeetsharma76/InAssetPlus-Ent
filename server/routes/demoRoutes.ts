/**
 * AssetPlus Enterprise Edition — Controlled Administrator-Only Demo Management Routes
 *
 * All endpoints under /api/admin/demo/* require an authenticated Administrator session and are
 * disabled in production unless INDOZUKI_ENABLE_DEMO_GENERATOR=true.
 * Plaintext demo credentials are NEVER returned from list/status endpoints or logged.
 */

import { Express, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { getActiveDb } from '../database/providerRegistry.ts';
import { BACKUPS_DIR, DB_DIR } from '../database/paths.ts';
import { getActiveDataDir, getInstallationLifecycleState, getLastStartupReport } from '../database/startupBootstrap.ts';
import { readInstallationState } from '../provisioning/installationLifecycle.ts';
import { requirePermission, hashPassword } from '../middleware/authMiddleware.ts';
import { handleRouteError, AuthenticatedUser } from '../authHelpers.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  DEMO_DATASET_ID,
  DEMO_DATASET_VERSION,
  DEMO_MANIFEST_PATH,
  DEMO_PRNG_SEED,
  DEMO_REPORTING_DATE,
  assertDemoGeneratorAuthorized,
  generateEnterpriseDemoData,
} from '../demo/demoDataGenerator.ts';

export type RuntimeDataClassification =
  | 'EXISTING_INSTALLATION'
  | 'AUTHORIZED_NEW_INSTALLATION'
  | 'EMPTY_DEV_DEMO_ENVIRONMENT'
  | 'MISSING_OPERATIONAL_DATABASE'
  | 'RECOVERY_REQUIRED';

export function classifyRuntimeDataState(params: {
  lifecycleState: string;
  demoEnabled: boolean;
  companiesCount: number;
  assetsCount: number;
}): RuntimeDataClassification {
  if (params.lifecycleState === 'RECOVERY_REQUIRED_MISSING_DB') {
    return 'MISSING_OPERATIONAL_DATABASE';
  }
  if (
    params.lifecycleState.startsWith('RECOVERY_REQUIRED_') ||
    params.lifecycleState === 'RECOVERY_IN_PROGRESS' ||
    params.lifecycleState === 'INTERRUPTED_INSTALLATION'
  ) {
    return 'RECOVERY_REQUIRED';
  }
  if (params.lifecycleState !== 'PROVISIONED') {
    return 'AUTHORIZED_NEW_INSTALLATION';
  }
  if (params.assetsCount === 0 && params.demoEnabled) {
    return 'EMPTY_DEV_DEMO_ENVIRONMENT';
  }
  return 'EXISTING_INSTALLATION';
}

function isDemonstrationProvisionedProfile(): boolean {
  try {
    const statePath = path.join(getActiveDataDir(), 'installation-state.json');
    const rec = readInstallationState(statePath);
    if (!rec) return false;
    return (
      rec.wizardProgress?.installationProfile === 'DEMONSTRATION' ||
      String(rec.lastStateReason || '').includes('(DEMONSTRATION)')
    );
  } catch {
    return false;
  }
}

function listAvailableBackupFilesOnDisk(): Array<{
  filename: string;
  sizeBytes: number;
  modifiedAt: string;
}> {
  try {
    if (!fs.existsSync(BACKUPS_DIR)) return [];
    return fs
      .readdirSync(BACKUPS_DIR)
      .filter((name) => name.endsWith('.inasset-backup') || name.endsWith('.inasset-db'))
      .map((filename) => {
        const stat = fs.statSync(path.join(BACKUPS_DIR, filename));
        return {
          filename,
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch {
    return [];
  }
}

export function registerDemoRoutes(app: Express) {
  app.get('/api/admin/demo/status', requirePermission('platform.demo.manage'), async (_req: Request, res: Response) => {
    try {
      const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
      const envEnabled = String(process.env.INDOZUKI_ENABLE_DEMO_GENERATOR || '').toLowerCase() === 'true';
      const demoProfileActive = isDemonstrationProvisionedProfile();
      const enabled = !isProd || envEnabled || demoProfileActive;

      let manifest: any = null;
      if (fs.existsSync(DEMO_MANIFEST_PATH)) {
        try {
          manifest = JSON.parse(fs.readFileSync(DEMO_MANIFEST_PATH, 'utf8'));
        } catch {
          manifest = null;
        }
      }

      const activeDb = getActiveDb();
      const [compRow, siteRow, empRow, assetRow] = await Promise.all([
        activeDb.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM companies').catch(() => ({ c: 0 })),
        activeDb.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM sites').catch(() => ({ c: 0 })),
        activeDb.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM employees').catch(() => ({ c: 0 })),
        activeDb.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM assets').catch(() => ({ c: 0 })),
      ]);

      const currentCounts = {
        companies: Number(compRow?.c || 0),
        sites: Number(siteRow?.c || 0),
        employees: Number(empRow?.c || 0),
        assets: Number(assetRow?.c || 0),
      };

      const lifecycleState = getInstallationLifecycleState();
      const runtimeDataClassification = classifyRuntimeDataState({
        lifecycleState,
        demoEnabled: enabled,
        companiesCount: currentCounts.companies,
        assetsCount: currentCounts.assets,
      });

      const availableBackupFiles = listAvailableBackupFilesOnDisk();
      const startupReport = getLastStartupReport();

      res.json({
        enabled,
        environment: process.env.NODE_ENV || 'development',
        datasetId: DEMO_DATASET_ID,
        datasetVersion: DEMO_DATASET_VERSION,
        prngSeed: DEMO_PRNG_SEED,
        reportingDate: DEMO_REPORTING_DATE,
        lifecycleState,
        runtimeDataClassification,
        emptyDevDemoEnvironment: runtimeDataClassification === 'EMPTY_DEV_DEMO_ENVIRONMENT',
        storageDirectoryMode: process.env.INASSET_DATA_DIR ? 'EXTERNAL_MOUNT_OVERRIDE' : 'LOCAL_RUNTIME_DIR',
        activeDialect: activeDb.dialect,
        dataDirectoryConfigured: Boolean(DB_DIR),
        vaultState: startupReport?.vaultState ?? 'UNKNOWN',
        currentCounts,
        availableBackupFiles,
        hasManifest: Boolean(manifest),
        manifest: manifest
          ? {
              datasetId: manifest.datasetId || DEMO_DATASET_ID,
              datasetVersion: manifest.datasetVersion || manifest.generatorVersion || DEMO_DATASET_VERSION,
              generatedAt: manifest.generatedAt,
              companies: manifest.companies,
              sites: manifest.sites,
              counts: manifest.counts,
              demoUsersCount: Array.isArray(manifest.demoUsers) ? manifest.demoUsers.length : 0,
            }
          : null,
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load demo generator status');
    }
  });

  app.post('/api/admin/demo/seed', requirePermission('platform.demo.manage'), async (req: Request, res: Response) => {
    try {
      const demoProfileActive = isDemonstrationProvisionedProfile();
      assertDemoGeneratorAuthorized(demoProfileActive);
      const user = (req as any).user as AuthenticatedUser;
      const activeDb = getActiveDb();
      const result = await generateEnterpriseDemoData(activeDb, {
        actorUserId: user.id,
        rotateExistingDemoPasswords: Boolean(req.body?.rotateExistingDemoPasswords),
        allowInProductionOverride: demoProfileActive,
      });
      res.json({
        success: true,
        datasetId: result.datasetId,
        datasetVersion: result.datasetVersion,
        prngSeed: result.prngSeed,
        reportingDate: result.reportingDate,
        generatedAt: result.generatedAt,
        companies: result.companies,
        sites: result.sites,
        siteDistribution: result.siteDistribution,
        counts: result.counts,
        demoUsersSummary: result.demoUsersSummary,
        preservedAdminUsernames: result.preservedAdminUsernames,
        notes: result.notes,
      });
    } catch (err: any) {
      if (String(err?.message || '').includes('disabled in production')) {
        return res.status(403).json({ error: err.message });
      }
      return handleRouteError(res, err, 'Failed to generate demonstration dataset');
    }
  });

  // Administrator-only password reset for synthetic demo.* accounts (never touches non-demo accounts)
  app.post('/api/admin/demo/reset-password', requirePermission('platform.demo.manage'), async (req: Request, res: Response) => {
    try {
      assertDemoGeneratorAuthorized(isDemonstrationProvisionedProfile());
      const actor = (req as any).user as AuthenticatedUser;
      const { username, new_password } = req.body || {};
      const targetUsername = String(username || '').trim().toLowerCase();
      if (!targetUsername.startsWith('demo.')) {
        return res.status(400).json({ error: 'Only synthetic demo.* accounts can be reset via this endpoint.' });
      }
      const activeDb = getActiveDb();
      const { getSecurityPolicySettings, validatePasswordAgainstPolicy } = await import('../security/passwordPolicy.ts');
      const policy = await getSecurityPolicySettings(activeDb);
      const validation = validatePasswordAgainstPolicy(new_password, policy, { minLengthFloor: 12 });
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }
      const existing = await activeDb.queryOne<{ id: number }>(
        'SELECT id FROM users WHERE username = ?',
        [targetUsername]
      );
      if (!existing) {
        return res.status(404).json({ error: 'Demo user account not found.' });
      }
      const now = new Date().toISOString();
      await activeDb.withTransaction(async (tx) => {
        await tx.execute(
          'UPDATE users SET password_hash = ?, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?',
          [hashPassword(String(new_password).trim()), now, Number(existing.id)]
        );
        await tx.execute(
          'UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
          [now, Number(existing.id)]
        );
        await appendAuditLog(tx, {
          companyId: null,
          targetType: 'USER',
          targetId: Number(existing.id),
          eventType: 'DEMO_PASSWORD_RESET',
          actorUserId: actor.id,
          occurredAt: now,
          reason: `Administrator reset synthetic demo account '${targetUsername}' password; existing sessions revoked.`,
        });
      });
      res.json({ success: true, username: targetUsername, updatedAt: now });
    } catch (err: any) {
      if (String(err?.message || '').includes('disabled in production')) {
        return res.status(403).json({ error: err.message });
      }
      return handleRouteError(res, err, 'Failed to reset demo account password');
    }
  });
}
