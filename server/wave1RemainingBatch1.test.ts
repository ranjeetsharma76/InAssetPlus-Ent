/**
 * Wave 1 Remaining Implementation — Batch 1 Focused Test Suite
 *
 * Covers:
 *   1. Startup detection of `.restore-in-progress.json` (business APIs gated with 503,
 *      schedulers paused, `/api/health` exposes interruptedRestore metadata).
 *   2. Crash between DB commit and filesystem attachment swap + ROLLBACK recovery via
 *      `recoverInterruptedRestore` (restores DB + docs, verifies integrity + attachment consistency,
 *      clears marker, resumes schedulers).
 *   3. Crash between DB commit and filesystem attachment swap + COMPLETE_FORWARD recovery
 *      (re-applies staged archive attachments, verifies integrity + attachment consistency, clears marker).
 *   4. Missing, corrupted (SHA-256 mismatch), and orphaned attachment detection via
 *      `verifyAttachmentConsistency`.
 *   5. Deep backup archive verification (`verifyBackupArchiveDeep`) & recovery layer separation summary.
 *   6. Production startup safeguards blocking unauthorized silent encryption key / Secret Vault
 *      recreation and silent SQLite DB recreation after runtime data loss.
 */

import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { runPendingMigrations } from './database/versionedMigrations.ts';
import { seedRequiredBaselineData } from './database/providerBootstrap.ts';
import {
  bootstrapApplicationDatabase,
  completeInterruptedRestoreStartupTransition,
  createStartupReadinessMiddleware,
  isBusinessApiReady,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { shutdownDatabaseProviders } from './database/providerRegistry.ts';
import {
  calculateFileSha256Raw,
  createRestoreLockMiddleware,
  executeSafePointInTimeRestore,
  getInterruptedRestoreMarker,
  getRecoveryLayerSeparationSummary,
  recoverInterruptedRestore,
  registerRestoreSchedulerParticipant,
  setRestoreTestHooksForTests,
  verifyAttachmentConsistency,
  verifyBackupArchiveDeep,
} from './services/backupRestoreService.ts';
import { SecretManagementService } from './secrets/secretManagementService.ts';
import { EnvInjectedMasterKeyProtector } from './secrets/protectors.ts';
import { evaluatePreBootstrapLifecycle } from './provisioning/installationLifecycle.ts';

process.env.INASSET_ENABLE_RESTORE_TEST_HOOKS = 'true';

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createTempSandbox(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `assetplus-w1b1-${prefix}-`));
}

async function seedMinimalDb(db: SqliteDatabaseProvider, docsDir: string, docContent: string): Promise<{
  adminId: number;
  companyId: number;
  assetId: number;
  docStorageKey: string;
}> {
  await runPendingMigrations(db);
  await seedRequiredBaselineData(db, {
    initialAdminUsername: 'admin',
    initialAdminPassword: 'Wave1Batch1!StrongPass2026',
    seedStarterOrganization: true,
  });
  const now = new Date().toISOString();
  const adminRow = await db.queryOne<{ id: number }>("SELECT id FROM users WHERE username = 'admin'");
  const companyRow = await db.queryOne<{ id: number }>('SELECT id FROM companies ORDER BY id ASC LIMIT 1');
  const adminId = Number(adminRow!.id);
  const companyId = Number(companyRow!.id);

  let catRow = await db.queryOne<{ id: number }>('SELECT id FROM asset_categories ORDER BY id ASC LIMIT 1');
  let catId = catRow ? Number(catRow.id) : 0;
  if (!catId) {
    catId = Number(
      await db.executeInsert(
        `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
         VALUES ('IT', 'IT Equipment', 1, ?, ?)`,
        [now, now]
      )
    );
  }
  const siteRow = await db.queryOne<{ id: number }>('SELECT id FROM sites WHERE company_id = ? LIMIT 1', [companyId]);
  const siteId = siteRow
    ? Number(siteRow.id)
    : Number(
        await db.executeInsert(
          `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
           VALUES (?, 'HQ', 'Headquarters', 1, ?, ?)`,
          [companyId, now, now]
        )
      );
  const assetId = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, status, asset_domain,
         acquisition_date, acquisition_cost, currency_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'ACME-001', 'Server Alpha', ?, ?, 'IN_SERVICE', 'ITAM', '2025-04-01', '100000.00', 'INR', ?, ?, ?, ?)`,
      [companyId, catId, siteId, now, adminId, now, adminId]
    )
  );

  fs.mkdirSync(docsDir, { recursive: true });
  const docStorageKey = 'doc-server-alpha-v1.pdf';
  const buf = Buffer.from(docContent, 'utf8');
  fs.writeFileSync(path.join(docsDir, docStorageKey), buf);
  await db.executeInsert(
    `INSERT INTO asset_documents (
       company_id, asset_id, document_category, original_filename, storage_key,
       content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
     ) VALUES (?, ?, 'INVOICE', 'invoice-v1.pdf', ?, 'application/pdf', ?, ?, ?, ?)`,
    [companyId, assetId, docStorageKey, buf.length, sha256(buf), adminId, now]
  );

  return { adminId, companyId, assetId, docStorageKey };
}

async function createFullBackupArchive(params: {
  db: SqliteDatabaseProvider;
  backupsDir: string;
  docsDir: string;
  name: string;
}): Promise<{ backupId: number; filename: string; filePath: string; sha256: string }> {
  fs.mkdirSync(params.backupsDir, { recursive: true });
  const tempDbPath = path.join(params.backupsDir, `temp_${params.name}.db`);
  await params.db.execute(`VACUUM INTO '${tempDbPath.replace(/'/g, "''")}';`);
  const dbSha = calculateFileSha256Raw(tempDbPath);
  const manifestPath = path.join(params.backupsDir, `manifest_${params.name}.json`);
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        format_version: 2,
        app: 'AssetPlus Enterprise Edition',
        timestamp: new Date().toISOString(),
        scope: 'FULL',
        dialect: 'sqlite',
        db_filename: path.basename(tempDbPath),
        db_sha256: dbSha,
        includes_documents: true,
      },
      null,
      2
    )
  );
  const filename = `${params.name}.inasset-backup`;
  const filePath = path.join(params.backupsDir, filename);
  child_process.execFileSync(
    'tar',
    [
      '-czf',
      filePath,
      '-C',
      params.backupsDir,
      path.basename(tempDbPath),
      path.basename(manifestPath),
      '-C',
      path.dirname(params.docsDir),
      path.basename(params.docsDir),
    ],
    { stdio: 'ignore' }
  );
  fs.unlinkSync(tempDbPath);
  fs.unlinkSync(manifestPath);

  const hash = calculateFileSha256Raw(filePath);
  const stats = fs.statSync(filePath);
  const backupId = Number(
    await params.db.executeInsert(
      `INSERT INTO backups (
         filename, file_path, file_size_bytes, sha256_hash, backup_type,
         scope, includes_documents, notes, created_by_user_id, created_at, status
       ) VALUES (?, ?, ?, ?, 'MANUAL', 'FULL', 1, 'test backup', 1, ?, 'COMPLETED')`,
      [filename, filePath, stats.size, hash, new Date().toISOString()]
    )
  );
  return { backupId, filename, filePath, sha256: hash };
}

function invokeMiddleware(mw: any, reqPath: string): { nextCalled: boolean; status: number | null; body: any } {
  let nextCalled = false;
  let status: number | null = null;
  let body: any = null;
  const req = { path: reqPath } as any;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: any) {
      body = payload;
      return this;
    },
  } as any;
  mw(req, res, () => {
    nextCalled = true;
  });
  return { nextCalled, status, body };
}

async function runTests() {
  let passed = 0;

  // TEST 1: Interrupted restore crash between DB commit & docs swap -> startup detection -> scheduler pause -> ROLLBACK recovery
  {
    const dir = createTempSandbox('rollback');
    const dbPath = path.join(dir, 'inasset.db');
    const backupsDir = path.join(dir, 'backups');
    const docsDir = path.join(dir, 'asset-documents');
    const db = new SqliteDatabaseProvider(new DatabaseSync(dbPath), dbPath);
    let schedulerRunning = true;
    registerRestoreSchedulerParticipant({
      name: 'test_scheduler_b1',
      isRunning: () => schedulerRunning,
      isTickInFlight: () => false,
      stop: () => {
        schedulerRunning = false;
      },
      start: () => {
        schedulerRunning = true;
      },
    });

    try {
      const { adminId, assetId, docStorageKey } = await seedMinimalDb(db, docsDir, 'PDF-CONTENT-V1');
      const v1Backup = await createFullBackupArchive({ db, backupsDir, docsDir, name: 'snap_v1' });

      // Deep archive verify passes
      const deepOk = await verifyBackupArchiveDeep(v1Backup.filePath, v1Backup.sha256, path.basename(docsDir));
      assert.equal(deepOk.verified, true, 'Deep backup verification should pass for clean archive');
      assert.equal(deepOk.dbIntegrityOk, true);
      assert.equal(deepOk.foreignKeyViolations, 0);
      assert.equal(deepOk.stagedDocumentFilesCount, 1);

      // Mutate live state to V2 (new asset name + V2 doc content)
      await db.execute("UPDATE assets SET name = 'Server Alpha V2' WHERE id = ?", [assetId]);
      const v2Buf = Buffer.from('PDF-CONTENT-V2-MODIFIED', 'utf8');
      fs.writeFileSync(path.join(docsDir, docStorageKey), v2Buf);
      await db.execute(
        'UPDATE asset_documents SET file_size_bytes = ?, sha256_hash = ? WHERE storage_key = ?',
        [v2Buf.length, sha256(v2Buf), docStorageKey]
      );

      // Simulate process crash right after DB commit before docs swap!
      setRestoreTestHooksForTests({ simulateProcessCrashAfterDbCommit: true });
      let crashed = false;
      try {
        await executeSafePointInTimeRestore({
          activeDb: db,
          backupRecord: {
            id: v1Backup.backupId,
            filename: v1Backup.filename,
            file_path: v1Backup.filePath,
            sha256_hash: v1Backup.sha256,
            includes_documents: 1,
          },
          actorUserId: adminId,
          backupsDir,
          docsDir,
        });
      } catch (err: any) {
        crashed = err?.code === 'SIMULATED_PROCESS_CRASH';
      } finally {
        setRestoreTestHooksForTests(null);
      }
      assert.equal(crashed, true, 'Simulated crash after DB commit should throw SIMULATED_PROCESS_CRASH');

      // Scheduler MUST remain paused while marker exists!
      assert.equal(schedulerRunning, false, 'Scheduler must stay paused when interrupted restore marker remains');
      const marker = getInterruptedRestoreMarker(dir);
      assert.ok(marker, 'Durable .restore-in-progress.json marker must exist on disk');
      assert.equal(marker!.phase, 'SWAPPING_DOCUMENTS');

      // Restore-lock middleware must block ordinary business routes with 503, while allowing recovery routes
      const lockMw = createRestoreLockMiddleware(() => dir);
      const assetsBlocked = invokeMiddleware(lockMw, '/assets');
      assert.equal(assetsBlocked.status, 503);
      assert.equal(assetsBlocked.body.code, 'INTERRUPTED_RESTORE_RECOVERY_REQUIRED');
      const loginAllowed = invokeMiddleware(lockMw, '/auth/login');
      assert.equal(loginAllowed.nextCalled, true);
      const reconcileAllowed = invokeMiddleware(lockMw, '/admin/backups/recovery-reconcile');
      assert.equal(reconcileAllowed.nextCalled, true);

      // Simulate server restart: bootstrapApplicationDatabase must detect interrupted restore and gate business APIs!
      await db.close();
      resetStartupStateForTests();
      await shutdownDatabaseProviders();
      const bootReport = await bootstrapApplicationDatabase({
        sqliteDbPath: dbPath,
        installationStatePath: path.join(dir, 'installation-state.json'),
        skipSecretInit: true,
        skipBootstrapSeed: true,
      });
      assert.equal(bootReport.state, 'RECOVERY_REQUIRED');
      assert.equal(bootReport.installationLifecycleState, 'RECOVERY_IN_PROGRESS');
      assert.equal(bootReport.businessApiReady, false);
      assert.ok(bootReport.interruptedRestore, 'Startup report must include interruptedRestore metadata');
      assert.equal(isBusinessApiReady(), false);

      const readinessMw = createStartupReadinessMiddleware();
      const gatedRes = invokeMiddleware(readinessMw, '/assets');
      assert.equal(gatedRes.status, 503);
      assert.equal(gatedRes.body.code, 'INTERRUPTED_RESTORE_RECOVERY_REQUIRED');
      const recoveryRouteOk = invokeMiddleware(readinessMw, '/admin/backups/recovery-reconcile');
      assert.equal(recoveryRouteOk.nextCalled, true);

      // Reconcile via ROLLBACK -> DB returns to V2 matching V2 docs on disk, marker cleared, schedulers resumed!
      const liveDb = new SqliteDatabaseProvider(new DatabaseSync(dbPath), dbPath);
      try {
        const rb = await recoverInterruptedRestore({
          action: 'ROLLBACK',
          activeDb: liveDb,
          dataDir: dir,
          backupsDir,
          docsDir,
          actorUserId: adminId,
        });
        assert.equal(rb.success, true);
        assert.equal(rb.markerCleared, true);
        assert.equal(rb.integrityCheck, 'ok');
        assert.equal(rb.foreignKeyViolations, 0);
        assert.equal(rb.attachmentConsistency.consistent, true);
        assert.equal(getInterruptedRestoreMarker(dir), null);
        assert.equal(schedulerRunning, true, 'Scheduler should resume after verified recovery');

        const assetRow = await liveDb.queryOne<{ name: string }>('SELECT name FROM assets WHERE id = ?', [assetId]);
        assert.equal(assetRow?.name, 'Server Alpha V2', 'DB must be rolled back to pre-restore V2 state');

        completeInterruptedRestoreStartupTransition();
        assert.equal(isBusinessApiReady(), true, 'Business API readiness should transition to true after recovery');
      } finally {
        await liveDb.close();
      }
      passed++;
    } finally {
      resetStartupStateForTests();
      await shutdownDatabaseProviders();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // TEST 2: Crash between DB commit & docs swap -> COMPLETE_FORWARD recovery reconciles V1 attachments cleanly
  {
    const dir = createTempSandbox('forward');
    const dbPath = path.join(dir, 'inasset.db');
    const backupsDir = path.join(dir, 'backups');
    const docsDir = path.join(dir, 'asset-documents');
    const db = new SqliteDatabaseProvider(new DatabaseSync(dbPath), dbPath);
    try {
      const { adminId, assetId, docStorageKey } = await seedMinimalDb(db, docsDir, 'PDF-CONTENT-V1');
      const v1Backup = await createFullBackupArchive({ db, backupsDir, docsDir, name: 'snap_v1_fwd' });

      // Mutate to V2
      await db.execute("UPDATE assets SET name = 'Server Alpha V2' WHERE id = ?", [assetId]);
      fs.writeFileSync(path.join(docsDir, docStorageKey), Buffer.from('PDF-CONTENT-V2-MODIFIED', 'utf8'));

      // Crash after DB commit (DB now has V1 metadata, disk still has V2 file!)
      setRestoreTestHooksForTests({ simulateProcessCrashAfterDbCommit: true });
      try {
        await executeSafePointInTimeRestore({
          activeDb: db,
          backupRecord: {
            id: v1Backup.backupId,
            filename: v1Backup.filename,
            file_path: v1Backup.filePath,
            sha256_hash: v1Backup.sha256,
            includes_documents: 1,
          },
          actorUserId: adminId,
          backupsDir,
          docsDir,
        });
      } catch {
        // expected simulated crash
      } finally {
        setRestoreTestHooksForTests(null);
      }

      // Before forward completion, attachment consistency detects mismatch (DB expects V1, disk has V2)!
      const inconsistent = await verifyAttachmentConsistency(db, docsDir);
      assert.equal(inconsistent.consistent, false);
      assert.equal(inconsistent.corruptedCount, 1);

      // Execute COMPLETE_FORWARD -> extracts V1 docs from backup archive and restores consistency!
      const fwd = await recoverInterruptedRestore({
        action: 'COMPLETE_FORWARD',
        activeDb: db,
        dataDir: dir,
        backupsDir,
        docsDir,
        actorUserId: adminId,
      });
      assert.equal(fwd.success, true);
      assert.equal(fwd.documentsReconciled, true);
      assert.equal(fwd.attachmentConsistency.consistent, true);
      assert.equal(fwd.attachmentConsistency.verifiedCount, 1);
      assert.equal(fs.readFileSync(path.join(docsDir, docStorageKey), 'utf8'), 'PDF-CONTENT-V1');
      assert.equal(getInterruptedRestoreMarker(dir), null);
      passed++;
    } finally {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // TEST 3: Missing, corrupted, and orphaned attachment detection
  {
    const dir = createTempSandbox('attachments');
    const dbPath = path.join(dir, 'inasset.db');
    const docsDir = path.join(dir, 'asset-documents');
    const db = new SqliteDatabaseProvider(new DatabaseSync(dbPath), dbPath);
    try {
      const { adminId, companyId, assetId, docStorageKey } = await seedMinimalDb(db, docsDir, 'CLEAN-DOC-1');
      const now = new Date().toISOString();

      // Add a second document whose file is missing from disk
      await db.executeInsert(
        `INSERT INTO asset_documents (
           company_id, asset_id, document_category, original_filename, storage_key,
           content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
         ) VALUES (?, ?, 'WARRANTY', 'missing.pdf', 'missing-doc.pdf', 'application/pdf', 128, ?, ?, ?)`,
        [companyId, assetId, sha256('missing'), adminId, now]
      );

      // Corrupt the first document on disk
      fs.writeFileSync(path.join(docsDir, docStorageKey), Buffer.from('TAMPERED-BYTES', 'utf8'));
      // Add an orphaned file on disk
      fs.writeFileSync(path.join(docsDir, 'orphan-leftover.bin'), Buffer.from('orphan', 'utf8'));

      const report = await verifyAttachmentConsistency(db, docsDir);
      assert.equal(report.consistent, false);
      assert.equal(report.totalActiveDocuments, 2);
      assert.equal(report.missingCount, 1);
      assert.equal(report.corruptedCount, 1);
      assert.deepEqual(report.orphanedFilesystemFiles, ['orphan-leftover.bin']);

      // Recovery layer separation summary
      const layers = getRecoveryLayerSeparationSummary(dir);
      assert.equal(layers.length, 5);
      assert.equal(layers.find((l) => l.layer === 'PROTECTED_KEY_BACKUP')?.includedInStandardBackup, false);
      assert.equal(layers.find((l) => l.layer === 'INSTALLATION_STATE')?.includedInStandardBackup, false);
      assert.equal(layers.find((l) => l.layer === 'ENCRYPTED_CONFIGURATION')?.includedInStandardBackup, false);
      passed++;
    } finally {
      await db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // TEST 4: Production startup safeguards against silent encryption key & SQLite DB recreation after runtime data loss
  {
    const dir = createTempSandbox('prod-safeguards');
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      // 4A. Vault runtime data loss safeguard:
      // Provision vault once, then delete both manifest & vault files (simulating runtime loss while installation-state/audit exists)
      const protector = new EnvInjectedMasterKeyProtector({
        masterSecret: crypto.randomBytes(32).toString('hex'),
      });
      const svc1 = new SecretManagementService({ dataDir: dir, protector });
      const init1 = await svc1.initialize('test:first-boot');
      assert.equal(init1.vaultState, 'HEALTHY');

      // Delete both vault files!
      fs.unlinkSync(svc1.keyringPath);
      fs.unlinkSync(svc1.vaultPath);

      // Re-initializing MUST fail closed into LOCKED_RECOVERY_REQUIRED and NEVER silently create a new key!
      const svc2 = new SecretManagementService({ dataDir: dir, protector });
      const init2 = await svc2.initialize('test:post-loss-boot');
      assert.equal(init2.vaultState, 'LOCKED_RECOVERY_REQUIRED', 'Must refuse silent vault recreation after runtime data loss');
      assert.equal(fs.existsSync(svc2.keyringPath), false, 'Must NOT write a new keyring manifest');
      assert.equal(fs.existsSync(svc2.vaultPath), false, 'Must NOT write a new vault file');

      // 4B. Production SQLite DB runtime loss safeguard even if installation-state.json was also lost
      process.env.NODE_ENV = 'production';
      const missingDbPath = path.join(dir, 'inasset.db');
      const statePath = path.join(dir, 'installation-state.json');
      const preCheck = evaluatePreBootstrapLifecycle({
        statePath,
        dialect: 'sqlite',
        targetSqlitePath: missingDbPath,
        persistMutations: false,
      });
      assert.equal(preCheck.canOpenDatabase, false, 'Production safeguard must block opening/creating empty SQLite DB when sibling vault/audit artifacts exist');
      assert.equal(preCheck.blockingState, 'RECOVERY_REQUIRED_MISSING_DB');
      passed++;
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(`✅ Wave 1 Batch 1 tests passed (${passed}/4 test groups)`);
}

runTests().catch((err) => {
  console.error('❌ Wave 1 Batch 1 tests failed:', err);
  process.exit(1);
});
