/**
 * Operational / Local Preview Seeding Script — Stage 3 Inteva India 1,000-Asset Dataset
 *
 * Initializes the local data directory (INASSET_DATA_DIR or ./data):
 *  1. Runs schema migrations, Secret Vault startup, and Enterprise RBAC catalog seeding.
 *  2. Provisions a random-passphrase Global Administrator ('admin') if no Global Admin exists yet.
 *  3. Seeds the deterministic Inteva India 1,000-asset demo environment (550 General / 250 ITAM / 200 EAM,
 *     200 employees, 20 RBAC demo accounts, 3 sites, 150 document attachments).
 *  4. Reconciles durable installation lifecycle state to PROVISIONED.
 *  5. Creates and verifies a FULL .inasset-backup snapshot in data/backups/.
 *
 * Security: Never prints plaintext passwords to stdout. All generated credentials are written strictly
 * to gitignored data/.demo-credentials.local.json (mode 0600).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

async function main(): Promise<void> {
  if (!process.env.INASSET_DATA_DIR) {
    process.env.INASSET_DATA_DIR = path.resolve(process.cwd(), 'data');
  }
  if (!process.env.INDOZUKI_ENABLE_DEMO_GENERATOR) {
    process.env.INDOZUKI_ENABLE_DEMO_GENERATOR = 'true';
  }
  if (!process.env.ASSETPLUS_EDITION) {
    process.env.ASSETPLUS_EDITION = 'ENTERPRISE';
  }

  const [
    { bootstrapApplicationDatabase },
    { getActiveDb, shutdownDatabaseProviders },
    { ensureEnterpriseRbacSeeded },
    { hashPassword },
    { generateEnterpriseDemoData },
    { createVerifiedBackupSnapshot },
    { BACKUPS_DIR, DB_DIR, DOCS_DIR },
  ] = await Promise.all([
    import('../server/database/startupBootstrap.ts'),
    import('../server/database/providerRegistry.ts'),
    import('../server/rbac/rbacSeedAndMigration.ts'),
    import('../server/middleware/authMiddleware.ts'),
    import('../server/demo/demoDataGenerator.ts'),
    import('../server/services/backupRestoreService.ts'),
    import('../server/database/paths.ts'),
  ]);

  const boot = await bootstrapApplicationDatabase({
    skipBootstrapSeed: true,
  });
  const db = getActiveDb();
  await ensureEnterpriseRbacSeeded(db);

  // Check for an existing active Global Administrator or initial 'admin' user
  let adminRow = await db.queryOne<{ id: number; username: string }>(
    `SELECT DISTINCT u.id, u.username
     FROM users u
     JOIN rbac_user_role_assignments a ON a.user_id = u.id AND a.is_active = 1 AND a.scope_type = 'GLOBAL'
     JOIN rbac_roles r ON r.id = a.role_id AND r.code = 'GLOBAL_ADMIN' AND r.is_active = 1
     WHERE u.is_active = 1
     ORDER BY u.id ASC`
  );
  if (!adminRow) {
    adminRow = await db.queryOne<{ id: number; username: string }>(
      "SELECT id, username FROM users WHERE role_code = 'Administrator' AND is_active = 1 ORDER BY id ASC"
    );
  }

  let provisionedAdminCreds: { username: string; password: string; createdNow: boolean } | null = null;
  const defaultCredsPath = path.resolve(DB_DIR, '.demo-credentials.local.json');
  let preservedExistingAdminCreds: Record<string, unknown> | null = null;
  if (fs.existsSync(defaultCredsPath)) {
    try {
      const priorCreds = JSON.parse(fs.readFileSync(defaultCredsPath, 'utf8'));
      if (priorCreds?.initialAdministrator?.username && priorCreds?.initialAdministrator?.password) {
        preservedExistingAdminCreds = priorCreds.initialAdministrator;
      }
    } catch {
      // Ignore parse error; regenerated cleanly below
    }
  }

  if (!adminRow) {
    const rawRandom = crypto.randomBytes(12).toString('base64url');
    const generatedPassword = `Inteva!${rawRandom}9a`;
    const now = new Date().toISOString();
    const passwordHash = hashPassword(generatedPassword);
    const adminId = Number(
      await db.executeInsert(
        `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
         VALUES ('admin', 'System Global Administrator', 'Administrator', NULL, 'admin@inasset.local', ?, 'LOCAL', 1, ?, ?)`,
        [passwordHash, now, now]
      )
    );
    const globalRole = await db.queryOne<{ id: number }>(
      "SELECT id FROM rbac_roles WHERE code = 'GLOBAL_ADMIN' AND is_active = 1"
    );
    if (globalRole) {
      await db.executeInsert(
        `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, created_at, updated_at)
         VALUES (?, ?, 'GLOBAL', NULL, NULL, 1, ?, ?)`,
        [adminId, globalRole.id, now, now]
      );
    }
    adminRow = { id: adminId, username: 'admin' };
    provisionedAdminCreds = {
      username: 'admin',
      password: generatedPassword,
      createdNow: true,
    };
  } else if (adminRow.username === 'admin' && !preservedExistingAdminCreds) {
    // Sync initial local admin handoff entry if previous run lost it before completion
    const rawRandom = crypto.randomBytes(12).toString('base64url');
    const generatedPassword = `Inteva!${rawRandom}9a`;
    const now = new Date().toISOString();
    await db.execute('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
      hashPassword(generatedPassword),
      now,
      adminRow.id,
    ]);
    provisionedAdminCreds = {
      username: 'admin',
      password: generatedPassword,
      createdNow: false,
    };
  }

  const demoResult = await generateEnterpriseDemoData(db, {
    actorUserId: adminRow.id,
    allowInProductionOverride: true,
    rotateExistingDemoPasswords: false,
  });

  // Preserve or persist initialAdministrator alongside the 20 Inteva demo accounts (0600, gitignored)
  const adminCredsToWrite = provisionedAdminCreds
    ? {
        username: provisionedAdminCreds.username,
        password: provisionedAdminCreds.password,
        note: 'Local initial Global Administrator for Inteva local preview. Rotate after first login in production.',
      }
    : preservedExistingAdminCreds;

  if (adminCredsToWrite && demoResult.credentialsHandoffPath) {
    try {
      const existingRaw = fs.existsSync(demoResult.credentialsHandoffPath)
        ? JSON.parse(fs.readFileSync(demoResult.credentialsHandoffPath, 'utf8'))
        : {};
      const updated = {
        ...existingRaw,
        initialAdministrator: adminCredsToWrite,
      };
      fs.writeFileSync(demoResult.credentialsHandoffPath, JSON.stringify(updated, null, 2), {
        mode: 0o600,
      });
      try {
        fs.chmodSync(demoResult.credentialsHandoffPath, 0o600);
      } catch {
        // Ignore chmod differences on Windows NTFS
      }
    } catch (err: any) {
      console.warn('[Seed] Failed to append initialAdministrator to credentials handoff file:', err?.message);
    }
  }

  // Ensure durable installation lifecycle transitions cleanly to PROVISIONED
  await shutdownDatabaseProviders();
  const reconciledBoot = await bootstrapApplicationDatabase({
    skipBootstrapSeed: true,
  });
  const activeDb = getActiveDb();

  // Create a verified FULL .inasset-backup archive including the 150 Inteva document files
  const existingBackups = await activeDb.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM backups WHERE filename LIKE 'AssetPlus_Inteva_Stage3%'"
  );
  let backupSummary: {
    filename: string;
    verificationClassification: string;
    fileSizeBytes: number;
  } | null = null;

  if (Number(existingBackups?.count ?? 0) === 0) {
    const snap = await createVerifiedBackupSnapshot({
      activeDb,
      backupsDir: BACKUPS_DIR,
      docsDir: DOCS_DIR,
      backupType: 'MANUAL',
      scope: 'FULL',
      includesDocuments: true,
      backupName: 'AssetPlus_Inteva_Stage3',
      notes: 'Stage 3 verified FULL baseline backup of Inteva India 1,000-asset demo environment.',
      actorUserId: adminRow.id,
      sourceOrigin: 'STAGE3_SEED_SCRIPT',
    });
    backupSummary = {
      filename: snap.filename,
      verificationClassification: snap.verificationClassification,
      fileSizeBytes: snap.fileSizeBytes,
    };
  }

  await shutdownDatabaseProviders();

  console.log(
    JSON.stringify(
      {
        status: 'SEEDED',
        dataDir: DB_DIR,
        initialLifecycleState: boot.installationLifecycleState,
        reconciledLifecycleState: reconciledBoot.installationLifecycleState,
        businessApiReady: reconciledBoot.businessApiReady,
        datasetId: demoResult.datasetId,
        datasetVersion: demoResult.datasetVersion,
        counts: demoResult.counts,
        siteDistribution: demoResult.siteDistribution,
        demoUsersCount: demoResult.demoUsersSummary.length,
        credentialsFile: demoResult.credentialsHandoffPath,
        backupCreated: backupSummary,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('[seed-inteva-stage3] Failed:', err);
  process.exit(1);
});
