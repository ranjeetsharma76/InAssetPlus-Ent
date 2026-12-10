/**
 * Wave 1D/1E — Comprehensive Verification Suite for Independent Source Review Findings
 *
 * Strictly isolated inside temporary directories (`os.tmpdir()`).
 * NEVER reads or mutates operational `data/inasset.db` or `data/secrets-vault.enc.json`.
 *
 * Covers:
 *  1. Interrupted restoration recovery (crash immediately after DB commit before marker update,
 *     crash during attachment directory rename, crash before final consistency validation,
 *     crash during recovery itself + repeatable retry, corrupted attachment fail-closed).
 *  2. Multi-book disposal accounting (genuine balanced double-entry GL postings in
 *     `asset_disposal_gl_entries`, cross-currency fail-closed 422 without FX rate, explicit
 *     `book_fx_rates` conversion, profile-vs-book currency guard, inactive book period lock).
 *  3. Indian Income Tax depreciation (per-company legal entity block isolation when Admin
 *     omits `company_id`, Section 43(1) historical actual cost unaffected by book-only policy
 *     revisions, Section 50(2) block cessation with STCL & STCG, documented unsupportedScenarios).
 *  4. Production startup fail-closed behaviour on complete runtime `data/` directory loss,
 *     external host/keystore anchor detection, and explicit host authorization opt-in.
 */

import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';

process.env.NODE_ENV = 'test';
process.env.INASSET_ENABLE_RESTORE_TEST_HOOKS = 'true';

import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { runPendingMigrations } from './database/versionedMigrations.ts';
import {
  initializeDatabaseProviderRegistry,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { hashPassword, sessionHydrationMiddleware } from './middleware/authMiddleware.ts';
import {
  calculateFileSha256Raw,
  executeSafePointInTimeRestore,
  getInterruptedRestoreMarker,
  recoverInterruptedRestore,
  setRestoreTestHooksForTests,
  verifyAttachmentConsistency,
} from './services/backupRestoreService.ts';
import { evaluatePreBootstrapLifecycle } from './provisioning/installationLifecycle.ts';
import { SecretManagementService } from './secrets/secretManagementService.ts';
import { EnvInjectedMasterKeyProtector } from './secrets/protectors.ts';
import { registerAuthRoutes } from './routes/authRoutes.ts';
import { registerDisposalBuybackRoutes } from './routes/disposalBuybackRoutes.ts';
import { registerFinancialRoutes } from './routes/financialRoutes.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `assetplus-w1de-${prefix}-`));
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function createFullBackupArchive(params: {
  db: SqliteDatabaseProvider;
  backupsDir: string;
  docsDir: string;
  name: string;
  scope?: 'FULL' | 'DB_ONLY';
}): Promise<{ backupId: number; filename: string; filePath: string; sha256: string; includes_documents: number }> {
  fs.mkdirSync(params.backupsDir, { recursive: true });
  const scope = params.scope || 'FULL';

  if (scope === 'DB_ONLY') {
    const filename = `${params.name}.inasset-db`;
    const filePath = path.join(params.backupsDir, filename);
    await params.db.execute(`VACUUM INTO '${filePath.replace(/'/g, "''")}';`);
    const hash = calculateFileSha256Raw(filePath);
    const stats = fs.statSync(filePath);
    const backupId = Number(
      await params.db.executeInsert(
        `INSERT INTO backups (
           filename, file_path, file_size_bytes, sha256_hash, backup_type,
           scope, includes_documents, notes, created_by_user_id, created_at, status
         ) VALUES (?, ?, ?, ?, 'MANUAL', 'DB_ONLY', 0, 'test db backup', 1, ?, 'COMPLETED')`,
        [filename, filePath, stats.size, hash, new Date().toISOString()]
      )
    );
    return { backupId, filename, filePath, sha256: hash, includes_documents: 0 };
  }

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
       ) VALUES (?, ?, ?, ?, 'MANUAL', 'FULL', 1, 'test full backup', 1, ?, 'COMPLETED')`,
      [filename, filePath, stats.size, hash, new Date().toISOString()]
    )
  );
  return { backupId, filename, filePath, sha256: hash, includes_documents: 1 };
}

async function seedCoreDb(dbPath: string, adminPass = 'Wave1DE!StrongAdminPass2026'): Promise<{
  provider: SqliteDatabaseProvider;
  company1Id: number;
  company2Id: number;
  adminId: number;
  site1Id: number;
  site2Id: number;
  cat40Id: number;
  cat15Id: number;
  book1PrimaryId: number;
  book1TaxId: number;
  book2PrimaryId: number;
}> {
  await shutdownDatabaseProviders();
  const provider = (await initializeDatabaseProviderRegistry({
    sqliteDbPath: dbPath,
  })) as SqliteDatabaseProvider;
  assert.ok(provider, 'SQLite provider must initialize');
  await runPendingMigrations(provider, { appliedBy: 'wave1de_test' });
  const now = new Date().toISOString();

  await provider.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES
     ('INR', 'Indian Rupee', 2, 1),
     ('USD', 'US Dollar', 2, 1),
     ('EUR', 'Euro', 2, 1)`
  );
  await provider.execute(
    `INSERT OR REPLACE INTO system_security_settings (id, session_timeout_minutes, min_password_length, require_special_char, max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at)
     VALUES (1, 60, 8, 1, 5, 15, 0, ?)`,
    [now]
  );

  const company1Id = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, country_code, is_active, created_at, updated_at)
       VALUES ('ENT1', 'Alpha Manufacturing Pvt Ltd', 'Alpha Manufacturing Pvt Ltd', 'INR', 'IN', 1, ?, ?)`,
      [now, now]
    )
  );
  const company2Id = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, country_code, is_active, created_at, updated_at)
       VALUES ('ENT2', 'Beta Logistics Pvt Ltd', 'Beta Logistics Pvt Ltd', 'INR', 'IN', 1, ?, ?)`,
      [now, now]
    )
  );

  const adminId = Number(
    await provider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at)
       VALUES (NULL, 'admin', 'Global Admin', ?, 'Administrator', 1, 0, ?, ?)`,
      [hashPassword(adminPass), now, now]
    )
  );
  const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
  const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
  await ensureEnterpriseRbacSeeded(provider);
  clearAuthorizationCache();

  const site1Id = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at) VALUES (?, 'A-S1', 'Alpha Plant', 1, ?, ?)`,
      [company1Id, now, now]
    )
  );
  const site2Id = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at) VALUES (?, 'B-S1', 'Beta Hub', 1, ?, ?)`,
      [company2Id, now, now]
    )
  );

  const block40Id = Number(
    await provider.executeInsert(
      `INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, is_active, created_at)
       VALUES ('IT-40', 'Computers & Software (40%)', 0.40, 1, ?)`,
      [now]
    )
  );
  const block15Id = Number(
    await provider.executeInsert(
      `INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, is_active, created_at)
       VALUES ('IT-15', 'Plant & Machinery (15%)', 0.15, 1, ?)`,
      [now]
    )
  );

  const cat40Id = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, tax_block_id, is_active, created_at, updated_at)
       VALUES ('COMP', 'Computers', ?, 1, ?, ?)`,
      [block40Id, now, now]
    )
  );
  const cat15Id = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, tax_block_id, is_active, created_at, updated_at)
       VALUES ('MACH', 'Plant & Machinery', ?, 1, ?, ?)`,
      [block15Id, now, now]
    )
  );

  const book1PrimaryId = Number(
    await provider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'STAT', 'Statutory Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [company1Id, now, now]
    )
  );
  const book1TaxId = Number(
    await provider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'TAX', 'Income Tax Book', 'INCOME_TAX', 'INR', 4, 0, 1, ?, ?)`,
      [company1Id, now, now]
    )
  );
  const book2PrimaryId = Number(
    await provider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'STAT', 'Beta Statutory Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [company2Id, now, now]
    )
  );

  return {
    provider,
    company1Id,
    company2Id,
    adminId,
    site1Id,
    site2Id,
    cat40Id,
    cat15Id,
    book1PrimaryId,
    book1TaxId,
    book2PrimaryId,
  };
}

async function startTestApp(): Promise<{
  server: http.Server;
  baseUrl: string;
  reqJson: (method: string, routePath: string, opts?: { cookie?: string; body?: any }) => Promise<{ status: number; json: any; text: string; cookie: string }>;
}> {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(cookieParser());
  app.use(sessionHydrationMiddleware);
  registerAuthRoutes(app);
  registerDisposalBuybackRoutes(app);
  registerFinancialRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const reqJson = async (
    method: string,
    routePath: string,
    opts?: { cookie?: string; body?: any }
  ) => {
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(opts?.cookie ? { Cookie: opts.cookie } : {}),
      },
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const rawSetCookie = res.headers.get('set-cookie') || '';
    const cookie = rawSetCookie ? rawSetCookie.split(';')[0] : '';
    return { status: res.status, json, text, cookie };
  };

  return { server, baseUrl, reqJson };
}

// ============================================================================
// GROUP 1: INTERRUPTED RESTORATION RECOVERY
// ============================================================================

test('1A-1E. Interrupted Restore Recovery: pre-marker DB commit crash, docs-rename crash, pre-verify artifact retention, repeatable mid-recovery crash, and missing attachment rollback', async () => {
  const dir = makeTmpDir('restore-recovery');
  const dbPath = path.join(dir, 'inasset.db');
  const backupsDir = path.join(dir, 'backups');
  const docsDir = path.join(dir, 'asset-documents');
  fs.mkdirSync(backupsDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });

  const { provider, company1Id, adminId, site1Id, cat40Id } = await seedCoreDb(dbPath);
  const now = new Date().toISOString();

  try {
    // Seed V1 asset + V1 filesystem attachment
    const v1AssetId = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'V1-ASSET', 'Version 1 Asset', ?, ?, '2025-04-01', '100000', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [company1Id, cat40Id, site1Id, now, adminId, now, adminId]
      )
    );
    const v1DocContent = 'V1_ATTACHMENT_CONTENT_CANONICAL';
    const v1Buf = Buffer.from(v1DocContent, 'utf8');
    fs.writeFileSync(path.join(docsDir, 'v1_invoice.txt'), v1Buf);
    await provider.execute(
      `INSERT INTO asset_documents (company_id, asset_id, document_category, original_filename, storage_key, content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at)
       VALUES (?, ?, 'INVOICE', 'v1_invoice.txt', 'v1_invoice.txt', 'text/plain', ?, ?, ?, ?)`,
      [company1Id, v1AssetId, v1Buf.length, sha256Hex(v1Buf), adminId, now]
    );

    // Take V1 FULL backup archive
    const v1Backup = await createFullBackupArchive({
      db: provider,
      backupsDir,
      docsDir,
      name: 'v1_checkpoint',
      scope: 'FULL',
    });

    // Mutate to V2 state
    const v2DocContent = 'V2_LIVE_DOCUMENT_STATE';
    const v2Buf = Buffer.from(v2DocContent, 'utf8');
    await provider.execute(`UPDATE assets SET name = 'Version 2 Live Asset' WHERE id = ?`, [v1AssetId]);
    fs.writeFileSync(path.join(docsDir, 'v1_invoice.txt'), v2Buf);
    await provider.execute(
      `UPDATE asset_documents SET file_size_bytes = ?, sha256_hash = ? WHERE storage_key = 'v1_invoice.txt'`,
      [v2Buf.length, sha256Hex(v2Buf)]
    );

    const backupRecord = {
      id: v1Backup.backupId,
      filename: v1Backup.filename,
      file_path: v1Backup.filePath,
      sha256_hash: v1Backup.sha256,
      includes_documents: 1,
    };

    // --- 1A. Crash immediately AFTER DB commit BEFORE marker update ---
    setRestoreTestHooksForTests({ simulateCrashBeforeMarkerAfterDbCommit: true });
    await assert.rejects(
      () =>
        executeSafePointInTimeRestore({
          activeDb: provider,
          backupRecord,
          actorUserId: adminId,
          backupsDir,
          docsDir,
        }),
      /SIMULATED_CRASH_BEFORE_MARKER_AFTER_DB_COMMIT|before marker update/i
    );
    setRestoreTestHooksForTests(null);

    const marker1A = getInterruptedRestoreMarker(dir);
    assert.ok(marker1A, 'Marker must remain on disk after pre-marker DB commit crash');
    assert.equal(marker1A!.phase, 'APPLYING_DB_TRANSACTION');
    assert.equal(marker1A!.dbCommitted, false);
    assert.equal(marker1A!.includesDocuments, true);
    // Docs are still V2 while DB was already committed to V1!
    assert.equal(fs.readFileSync(path.join(docsDir, 'v1_invoice.txt'), 'utf8'), v2DocContent);

    // COMPLETE_FORWARD must reconcile BOTH DB and documents even though marker.phase was PRE_DB_COMMIT!
    const fwd1A = await recoverInterruptedRestore({
      action: 'COMPLETE_FORWARD',
      activeDb: provider,
      dataDir: dir,
      backupsDir,
      docsDir,
      actorUserId: adminId,
    });
    assert.equal(fwd1A.success, true);
    assert.equal(fwd1A.documentsReconciled, true);
    assert.equal(getInterruptedRestoreMarker(dir), null);
    assert.equal(fs.readFileSync(path.join(docsDir, 'v1_invoice.txt'), 'utf8'), v1DocContent);
    const assetAfterFwd = await provider.queryOne<any>('SELECT name FROM assets WHERE id = ?', [v1AssetId]);
    assert.equal(assetAfterFwd?.name, 'Version 1 Asset');
    const attCheck1A = await verifyAttachmentConsistency(provider, docsDir);
    assert.equal(attCheck1A.consistent, true);

    // Restore V2 live state for next test
    await provider.execute(`UPDATE assets SET name = 'Version 2 Live Asset' WHERE id = ?`, [v1AssetId]);
    fs.writeFileSync(path.join(docsDir, 'v1_invoice.txt'), v2Buf);
    await provider.execute(
      `UPDATE asset_documents SET file_size_bytes = ?, sha256_hash = ? WHERE storage_key = 'v1_invoice.txt'`,
      [v2Buf.length, sha256Hex(v2Buf)]
    );

    // --- 1B. Crash DURING attachment directory rename (docsBackupSwapDir persisted BEFORE rename) ---
    setRestoreTestHooksForTests({ simulateCrashDuringDocsRename: true });
    await assert.rejects(
      () =>
        executeSafePointInTimeRestore({
          activeDb: provider,
          backupRecord,
          actorUserId: adminId,
          backupsDir,
          docsDir,
        }),
      /SIMULATED_CRASH_DURING_DOCS_RENAME|attachment directory rename/i
    );
    setRestoreTestHooksForTests(null);

    const marker1B = getInterruptedRestoreMarker(dir);
    assert.ok(marker1B, 'Marker must remain after docs rename crash');
    assert.ok(
      marker1B!.docsBackupSwapDir && fs.existsSync(marker1B!.docsBackupSwapDir),
      'docsBackupSwapDir must have been persisted BEFORE rename and exist on disk'
    );
    assert.equal(fs.existsSync(docsDir), false, 'Live docsDir is absent mid-rename');

    // --- 1D-i. Crash DURING ROLLBACK recovery itself, then verify repeatable retry succeeds cleanly! ---
    setRestoreTestHooksForTests({ simulateCrashDuringRecovery: 'AFTER_DB_ROLLBACK_BEFORE_DOCS' });
    await assert.rejects(
      () =>
        recoverInterruptedRestore({
          action: 'ROLLBACK',
          activeDb: provider,
          dataDir: dir,
          backupsDir,
          docsDir,
          actorUserId: adminId,
        }),
      /Simulated interruption during recovery/i
    );
    setRestoreTestHooksForTests(null);

    // Marker AND docsBackupSwapDir MUST still be intact after crashed recovery!
    const markerAfterCrash1 = getInterruptedRestoreMarker(dir);
    assert.ok(markerAfterCrash1, 'Marker must remain intact after mid-recovery crash');
    assert.ok(
      markerAfterCrash1!.docsBackupSwapDir && fs.existsSync(markerAfterCrash1!.docsBackupSwapDir),
      'Rollback docs dir must NOT be deleted before recovery finishes'
    );

    // Crash a SECOND time right after docs swap BEFORE final consistency verify
    setRestoreTestHooksForTests({ simulateCrashDuringRecovery: 'AFTER_DOCS_SWAP_BEFORE_VERIFY' });
    await assert.rejects(
      () =>
        recoverInterruptedRestore({
          action: 'ROLLBACK',
          activeDb: provider,
          dataDir: dir,
          backupsDir,
          docsDir,
          actorUserId: adminId,
        }),
      /Simulated interruption during recovery/i
    );
    setRestoreTestHooksForTests(null);
    assert.ok(getInterruptedRestoreMarker(dir), 'Marker must remain until consistency verification succeeds');

    // Third attempt (clean retry) MUST succeed idempotently and restore V2 completely!
    const rb1B = await recoverInterruptedRestore({
      action: 'ROLLBACK',
      activeDb: provider,
      dataDir: dir,
      backupsDir,
      docsDir,
      actorUserId: adminId,
    });
    assert.equal(rb1B.success, true);
    assert.equal(getInterruptedRestoreMarker(dir), null);
    assert.equal(fs.existsSync(marker1B!.docsBackupSwapDir!), false, 'Rollback swap dir cleaned ONLY after verification passed');
    assert.equal(fs.readFileSync(path.join(docsDir, 'v1_invoice.txt'), 'utf8'), v2DocContent);
    const assetAfterRb = await provider.queryOne<any>('SELECT name FROM assets WHERE id = ?', [v1AssetId]);
    assert.equal(assetAfterRb?.name, 'Version 2 Live Asset');

    // --- 1C. Crash immediately BEFORE final consistency check -> rollback artifacts & marker MUST remain intact ---
    setRestoreTestHooksForTests({ simulateCrashBeforeFinalConsistencyCheck: true });
    await assert.rejects(
      () =>
        executeSafePointInTimeRestore({
          activeDb: provider,
          backupRecord,
          actorUserId: adminId,
          backupsDir,
          docsDir,
        }),
      /SIMULATED_CRASH_BEFORE_FINAL_CONSISTENCY_CHECK|final consistency validation/i
    );
    setRestoreTestHooksForTests(null);

    const marker1C = getInterruptedRestoreMarker(dir);
    assert.ok(marker1C, 'Marker must remain intact when interrupted before final consistency check');
    assert.equal(marker1C!.phase, 'VERIFYING_CONSISTENCY');
    assert.ok(
      marker1C!.docsBackupSwapDir && fs.existsSync(marker1C!.docsBackupSwapDir),
      'Rollback docs backup MUST NOT be removed before final consistency validation succeeds'
    );

    // Crash during COMPLETE_FORWARD recovery, then retry cleanly
    setRestoreTestHooksForTests({ simulateCrashDuringRecovery: 'AFTER_DOCS_SWAP_BEFORE_VERIFY' });
    await assert.rejects(
      () =>
        recoverInterruptedRestore({
          action: 'COMPLETE_FORWARD',
          activeDb: provider,
          dataDir: dir,
          backupsDir,
          docsDir,
          actorUserId: adminId,
        }),
      /Simulated interruption during recovery/i
    );
    setRestoreTestHooksForTests(null);
    assert.ok(getInterruptedRestoreMarker(dir), 'Marker must survive crashed forward recovery');

    const fwd1C = await recoverInterruptedRestore({
      action: 'COMPLETE_FORWARD',
      activeDb: provider,
      dataDir: dir,
      backupsDir,
      docsDir,
      actorUserId: adminId,
    });
    assert.equal(fwd1C.success, true);
    assert.equal(getInterruptedRestoreMarker(dir), null);
    assert.equal(fs.readFileSync(path.join(docsDir, 'v1_invoice.txt'), 'utf8'), v1DocContent);

    // --- 1E. Missing/corrupted attachment in restored DB fails closed and rolls back ---
    await provider.execute(
      `INSERT INTO asset_documents (company_id, asset_id, document_category, original_filename, storage_key, content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at)
       VALUES (?, ?, 'INVOICE', 'ghost.pdf', 'ghost_missing_file.pdf', 'application/pdf', 999, ?, ?, ?)`,
      [company1Id, v1AssetId, sha256Hex('ghost'), adminId, now]
    );
    const badCheck = await verifyAttachmentConsistency(provider, docsDir);
    assert.equal(badCheck.consistent, false);
    assert.equal(badCheck.missingCount, 1);
    const badFullBackup = await createFullBackupArchive({
      db: provider,
      backupsDir,
      docsDir,
      name: 'bad_missing_doc_full',
      scope: 'FULL',
    });
    // Fix live DB so it is consistent again
    await provider.execute(`DELETE FROM asset_documents WHERE storage_key = 'ghost_missing_file.pdf'`);
    const liveCleanCheck = await verifyAttachmentConsistency(provider, docsDir);
    assert.equal(liveCleanCheck.consistent, true);

    await assert.rejects(
      () =>
        executeSafePointInTimeRestore({
          activeDb: provider,
          backupRecord: {
            id: badFullBackup.backupId,
            filename: badFullBackup.filename,
            file_path: badFullBackup.filePath,
            sha256_hash: badFullBackup.sha256,
            includes_documents: 1,
          },
          actorUserId: adminId,
          backupsDir,
          docsDir,
        }),
      /Post-restore attachment consistency verification failed/i
    );
    // Live DB must have rolled back cleanly so ghost record is NOT present and marker is cleared
    assert.equal(getInterruptedRestoreMarker(dir), null);
    const ghostRow = await provider.queryOne<any>(
      `SELECT id FROM asset_documents WHERE storage_key = 'ghost_missing_file.pdf'`
    );
    assert.equal(ghostRow, undefined);
  } finally {
    setRestoreTestHooksForTests(null);
    await shutdownDatabaseProviders();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// GROUP 2: MULTI-BOOK DISPOSAL ACCOUNTING & CURRENCY CONSISTENCY
// ============================================================================

test('2A-2E. Multi-Book Disposal Accounting: balanced GL entries, cross-currency fail-closed 422, explicit FX conversion, profile-vs-book currency guard, inactive book period lock', async () => {
  const dir = makeTmpDir('disposal-gl-fx');
  const dbPath = path.join(dir, 'inasset.db');
  const adminPass = 'Wave1DE!StrongAdminPass2026';
  const { provider, company1Id, adminId, site1Id, cat15Id, book1PrimaryId, book1TaxId } = await seedCoreDb(
    dbPath,
    adminPass
  );
  const { server, reqJson } = await startTestApp();
  const now = new Date().toISOString();

  try {
    const loginRes = await reqJson('POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPass },
    });
    assert.equal(loginRes.status, 200, loginRes.text);
    const cookie = loginRes.cookie;
    assert.ok(cookie.includes('InAsset.Auth.SessionToken='), 'Login must set HttpOnly session cookie');

    // --- 2A. Same-currency multi-book disposal -> genuine balanced double-entry GL postings ---
    const asset1Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'DISP-GL-01', 'CNC Lathe', ?, ?, '2024-04-01', '100000.00', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [company1Id, cat15Id, site1Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '100000.00', 'INR', '10000.00', 60, 'SLM', '2024-04-01', 'Primary SLM', ?, ?),
              (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '100000.00', 'INR', '0.00', 60, 'WDV', '2024-04-01', 'Tax WDV', ?, ?)`,
      [company1Id, asset1Id, book1PrimaryId, adminId, now, company1Id, asset1Id, book1TaxId, adminId, now]
    );
    await provider.execute(
      `UPDATE asset_financial_profiles SET book_wdv_rate = 0.25 WHERE asset_id = ? AND financial_book_id = ?`,
      [asset1Id, book1TaxId]
    );

    const dispRes = await reqJson('POST', '/api/disposals', {
      cookie,
      body: {
        asset_id: asset1Id,
        disposal_type: 'SALE',
        disposal_date: '2025-10-01',
        sale_proceeds: '65000.00',
        disposal_expenses: '2500.00',
        reason: 'Equipment upgrade sale',
      },
    });
    assert.equal(dispRes.status, 201, dispRes.text);
    const disposalId = Number(dispRes.json.id ?? dispRes.json.disposal?.id);

    const entriesRes = await reqJson('GET', `/api/disposals/${disposalId}/book-entries`, { cookie });
    assert.equal(entriesRes.status, 200, entriesRes.text);
    assert.equal(entriesRes.json.entries.length, 2, 'Both STAT and TAX books must have disposal entries');

    for (const entry of entriesRes.json.entries) {
      assert.equal(entry.posting_status, 'POSTED');
      assert.equal(entry.currency_code, 'INR');
      assert.equal(entry.source_currency_code, 'INR');
      assert.equal(Number(entry.fx_rate_applied), 1);
      assert.ok(Array.isArray(entry.gl_entries) && entry.gl_entries.length >= 3, 'Must persist genuine GL journal lines');
      assert.equal(entry.gl_summary.is_balanced, true, `GL journal must balance for ${entry.book_code}`);
      assert.equal(entry.gl_summary.total_debit, entry.gl_summary.total_credit);
      assert.ok(entry.gl_summary.total_debit > 0);
      // Verify financial_book_id & asset_id columns match accurately (no swapped params!)
      for (const gl of entry.gl_entries) {
        assert.equal(Number(gl.financial_book_id), Number(entry.financial_book_id));
        assert.equal(Number(gl.asset_id), asset1Id);
        assert.equal(gl.currency_code, 'INR');
      }
    }

    // --- 2B. Cross-currency USD secondary book WITHOUT explicit FX rate -> MUST FAIL CLOSED 422 ---
    const usdBookId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
         VALUES (?, 'IFRS-USD', 'IFRS USD Reporting Book', 'IFRS', 'USD', 4, 0, 1, ?, ?)`,
        [company1Id, now, now]
      )
    );
    const asset2Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'DISP-FX-02', 'Multi-Currency Server', ?, ?, '2024-04-01', '800000.00', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [company1Id, cat15Id, site1Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '800000.00', 'INR', '0.00', 48, 'SLM', '2024-04-01', 'INR Primary', ?, ?),
              (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '10000.00', 'USD', '0.00', 48, 'SLM', '2024-04-01', 'USD IFRS', ?, ?)`,
      [company1Id, asset2Id, book1PrimaryId, adminId, now, company1Id, asset2Id, usdBookId, adminId, now]
    );

    // Preview must flag any_currency_mismatch = true and refuse to compute fabricated P&L
    const previewRes = await reqJson(
      'GET',
      `/api/disposals/preview/${asset2Id}?disposal_date=2025-10-01&sale_proceeds=500000&disposal_expenses=10000`,
      { cookie }
    );
    assert.equal(previewRes.status, 200, previewRes.text);
    assert.equal(previewRes.json.any_currency_mismatch, true);
    const usdPrev = previewRes.json.books.find((b: any) => Number(b.financial_book_id) === usdBookId);
    assert.equal(usdPrev.currency_mismatch, true);
    assert.equal(usdPrev.profit_loss_amount, null, 'Preview must NOT silently relabel INR proceeds into USD');

    // POST disposal without book_fx_rates -> HTTP 422 + full rollback!
    const failFxRes = await reqJson('POST', '/api/disposals', {
      cookie,
      body: {
        asset_id: asset2Id,
        disposal_type: 'SALE',
        disposal_date: '2025-10-01',
        sale_proceeds: '500000.00',
        disposal_expenses: '10000.00',
        reason: 'Should fail without FX rate',
      },
    });
    assert.equal(failFxRes.status, 422, failFxRes.text);
    assert.match(failFxRes.json.error, /Currency mismatch|book_fx_rates/i);
    // Verify atomic rollback: asset still IN_USE, 0 disposals/entries/GL rows for asset2Id
    const a2AfterFail = await provider.queryOne<any>('SELECT status FROM assets WHERE id = ?', [asset2Id]);
    assert.equal(a2AfterFail?.status, 'IN_USE');
    const a2Disposals = await provider.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM asset_disposals WHERE asset_id = ?', [asset2Id]);
    assert.equal(Number(a2Disposals?.c), 0);
    const a2Gl = await provider.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM asset_disposal_gl_entries WHERE asset_id = ?', [asset2Id]);
    assert.equal(Number(a2Gl?.c), 0);

    // --- 2C. Explicit FX rate supplied -> converts INR proceeds/expenses cleanly into USD and posts balanced GL ---
    const okFxRes = await reqJson('POST', '/api/disposals', {
      cookie,
      body: {
        asset_id: asset2Id,
        disposal_type: 'SALE',
        disposal_date: '2025-10-01',
        sale_proceeds: '500000.00',
        disposal_expenses: '10000.00',
        reason: 'Cross-currency disposal with explicit FX rate',
        book_fx_rates: { [String(usdBookId)]: 0.012 }, // 1 INR = 0.012 USD -> proceeds $6000, expenses $120
      },
    });
    assert.equal(okFxRes.status, 201, okFxRes.text);
    const fxDispId = Number(okFxRes.json.id ?? okFxRes.json.disposal?.id);
    const fxEntriesRes = await reqJson('GET', `/api/disposals/${fxDispId}/book-entries`, { cookie });
    assert.equal(fxEntriesRes.status, 200);
    const usdEntry = fxEntriesRes.json.entries.find((e: any) => Number(e.financial_book_id) === usdBookId);
    assert.ok(usdEntry);
    assert.equal(usdEntry.currency_code, 'USD');
    assert.equal(usdEntry.source_currency_code, 'INR');
    assert.equal(Number(usdEntry.fx_rate_applied), 0.012);
    assert.equal(Number(usdEntry.sale_proceeds), 6000);
    assert.equal(Number(usdEntry.disposal_expenses), 120);
    assert.equal(Number(usdEntry.gross_book_value), 10000);
    assert.equal(usdEntry.gl_summary.is_balanced, true);
    assert.ok(usdEntry.gl_entries.every((g: any) => g.currency_code === 'USD'));

    // --- 2D. Profile-vs-book currency mismatch -> fails closed 422 ---
    const asset3Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'DISP-BADCUR-03', 'Corrupt Profile Currency Asset', ?, ?, '2024-04-01', '50000.00', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [company1Id, cat15Id, site1Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '50000.00', 'INR', '0.00', 60, 'SLM', '2024-04-01', 'Primary', ?, ?),
              (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '500.00', 'EUR', '0.00', 60, 'SLM', '2024-04-01', 'Mismatched EUR on USD Book', ?, ?)`,
      [company1Id, asset3Id, book1PrimaryId, adminId, now, company1Id, asset3Id, usdBookId, adminId, now]
    );
    const badProfRes = await reqJson('POST', '/api/disposals', {
      cookie,
      body: {
        asset_id: asset3Id,
        disposal_type: 'SCRAP',
        disposal_date: '2025-10-01',
        sale_proceeds: '0.00',
        disposal_expenses: '0.00',
        reason: 'Should fail on profile currency mismatch',
        book_fx_rates: { [String(usdBookId)]: 0.012 },
      },
    });
    assert.equal(badProfRes.status, 422, badProfRes.text);
    assert.match(badProfRes.json.error, /Currency integrity violation|profile currency/i);

    // --- 2E. Inactive secondary book with APPROVED closed period still blocks disposal ---
    const inactiveBookId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
         VALUES (?, 'LEGACY-LOCK', 'Retired Legacy Book', 'MANAGEMENT', 'INR', 4, 0, 0, ?, ?)`,
        [company1Id, now, now]
      )
    );
    const asset4Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'DISP-LOCK-04', 'Locked Inactive Book Asset', ?, ?, '2024-04-01', '50000.00', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [company1Id, cat15Id, site1Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '50000.00', 'INR', '0.00', 60, 'SLM', '2024-04-01', 'Primary', ?, ?),
              (?, ?, ?, 1, '2024-04-01', 'CAPITALIZED', '50000.00', 'INR', '0.00', 60, 'SLM', '2024-04-01', 'Legacy Book', ?, ?)`,
      [company1Id, asset4Id, book1PrimaryId, adminId, now, company1Id, asset4Id, inactiveBookId, adminId, now]
    );
    await provider.execute(
      `INSERT INTO financial_year_closes (company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number, status, prepared_by_user_id, created_at, updated_at)
       VALUES (?, ?, '2025-04-01', '2026-03-31', '2025-26', 1, 'APPROVED', ?, ?, ?)`,
      [company1Id, inactiveBookId, adminId, now, now]
    );
    const lockedRes = await reqJson('POST', '/api/disposals', {
      cookie,
      body: {
        asset_id: asset4Id,
        disposal_type: 'SCRAP',
        disposal_date: '2025-10-01',
        sale_proceeds: '0.00',
        disposal_expenses: '0.00',
        reason: 'Blocked by inactive book closed FY',
      },
    });
    assert.equal(lockedRes.status, 400, lockedRes.text);
    assert.match(lockedRes.json.error, /Period Lock Violation|LEGACY-LOCK/i);
    const a4StillActive = await provider.queryOne<any>('SELECT status FROM assets WHERE id = ?', [asset4Id]);
    assert.equal(a4StillActive?.status, 'IN_USE');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdownDatabaseProviders();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// GROUP 3: INDIAN INCOME TAX DEPRECIATION
// ============================================================================

test('3A-3D. Income Tax Depreciation: per-entity block isolation, Section 43(1) cost basis immune to book-only revisions, Section 50(2) cessation STCL/STCG, unsupportedScenarios', async () => {
  const dir = makeTmpDir('tax-depreciation');
  const dbPath = path.join(dir, 'inasset.db');
  const adminPass = 'Wave1DE!StrongAdminPass2026';
  const {
    provider,
    company1Id,
    company2Id,
    adminId,
    site1Id,
    site2Id,
    cat40Id,
    cat15Id,
    book1PrimaryId,
    book2PrimaryId,
  } = await seedCoreDb(dbPath, adminPass);
  const { server, reqJson } = await startTestApp();
  const now = new Date().toISOString();

  try {
    const loginRes = await reqJson('POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPass },
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.cookie;

    // --- 3A. Two separate legal entities in the SAME 40% Computers block ---
    // Company 1: Asset A1 acquired 2024-05-01 for 100,000 -> FY24-25 dep 40% = 40,000 -> FY25-26 Opening WDV = 60,000.
    //            Disposed in FY25-26 (2025-07-01) for 200,000! (Creates STCG 140,000 in Company 1 ONLY)
    const a1Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'ENT1-LAP-01', 'Alpha Server', ?, ?, '2024-05-01', '100000.00', 'INR', 'DISPOSED', 'GOOD', ?, ?, ?, ?)`,
        [company1Id, cat40Id, site1Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-05-01', '2024-05-01', 'CAPITALIZED', '100000.00', 'INR', '0.00', 36, 'SLM', '2024-05-01', 'Rev1', ?, ?)`,
      [company1Id, a1Id, book1PrimaryId, adminId, now]
    );
    await provider.execute(
      `INSERT INTO asset_disposals (company_id, asset_id, disposal_number, disposal_type, disposal_date, gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses, profit_loss_amount, currency_code, reason, status, recorded_by_user_id, created_at, updated_at)
       VALUES (?, ?, 'DSP-ENT1-01', 'SALE', '2025-07-01', '100000.00', '50000.00', '50000.00', '200000.00', '0.00', '150000.00', 'INR', 'Sale', 'RECORDED', ?, ?, ?)`,
      [company1Id, a1Id, adminId, now, now]
    );

    // Company 2: Asset B1 acquired 2024-05-01 for 100,000 -> FY25-26 Opening WDV MUST be 60,000,
    //            FY25-26 Tax Depr MUST be 40% * 60,000 = 24,000, Closing WDV MUST be 36,000!
    //            Also add Rev 2 book-only policy revision changing book depreciable_cost to 150,000 -> MUST NOT mutate tax cost basis (3B)!
    const b1Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'ENT2-LAP-01', 'Beta Server', ?, ?, '2024-05-01', '100000.00', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [company2Id, cat40Id, site2Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-05-01', '2024-05-01', 'CAPITALIZED', '100000.00', 'INR', '0.00', 36, 'SLM', '2024-04-01', 'Rev1 Original', ?, ?),
              (?, ?, ?, 2, '2025-04-01', '2025-04-01', 'CAPITALIZED', '150000.00', 'INR', '5000.00', 60, 'SLM', '2025-04-01', 'Rev2 Book Revaluation', ?, ?)`,
      [company2Id, b1Id, book2PrimaryId, adminId, now, company2Id, b1Id, book2PrimaryId, adminId, now]
    );

    // --- 3C. Company 2 Plant & Machinery (15% block) Section 50(2) cessation with STCL ---
    // Acquired 2024-05-01 for 100,000 -> FY24-25 dep 15% = 15,000 -> FY25-26 Opening WDV = 85,000.
    // Sole asset disposed 2025-08-01 for 50,000 -> Block ceases! STCL = 35,000, Tax Depr = 0, Closing WDV = 0.
    const b2Id = Number(
      await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, 'ENT2-MACH-01', 'Beta Sole Machine', ?, ?, '2024-05-01', '100000.00', 'INR', 'DISPOSED', 'GOOD', ?, ?, ?, ?)`,
        [company2Id, cat15Id, site2Id, now, adminId, now, adminId]
      )
    );
    await provider.execute(
      `INSERT INTO asset_financial_profiles (company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date, capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months, book_method, effective_from, change_reason, created_by_user_id, created_at)
       VALUES (?, ?, ?, 1, '2024-05-01', '2024-05-01', 'CAPITALIZED', '100000.00', 'INR', '0.00', 60, 'SLM', '2024-05-01', 'Rev1', ?, ?)`,
      [company2Id, b2Id, book2PrimaryId, adminId, now]
    );
    await provider.execute(
      `INSERT INTO asset_disposals (company_id, asset_id, disposal_number, disposal_type, disposal_date, gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses, profit_loss_amount, currency_code, reason, status, recorded_by_user_id, created_at, updated_at)
       VALUES (?, ?, 'DSP-ENT2-01', 'SALE', '2025-08-01', '100000.00', '30000.00', '70000.00', '50000.00', '0.00', '-20000.00', 'INR', 'Block cessation sale', 'RECORDED', ?, ?, ?)`,
      [company2Id, b2Id, adminId, now, now]
    );

    // Query as Admin WITHOUT company_id -> MUST compute Company 1 and Company 2 blocks INDEPENDENTLY!
    const taxRes = await reqJson('GET', '/api/financials/tax-depreciation?as_of_date=2026-03-31', { cookie });
    assert.equal(taxRes.status, 200, taxRes.text);
    const data = taxRes.json;

    assert.equal(data.entityIsolationMode, 'PER_LEGAL_ENTITY');
    assert.ok(Array.isArray(data.companySchedules) && data.companySchedules.length === 2);
    assert.ok(Array.isArray(data.unsupportedScenarios) && data.unsupportedScenarios.length >= 5);
    assert.match(data.methodologyNote, /independently per legal entity/i);

    const ent1Block40 = data.blocks.find((b: any) => b.company_id === company1Id && b.block_code === 'IT-40');
    const ent2Block40 = data.blocks.find((b: any) => b.company_id === company2Id && b.block_code === 'IT-40');
    const ent2Block15 = data.blocks.find((b: any) => b.company_id === company2Id && b.block_code === 'IT-15');

    assert.ok(ent1Block40 && ent2Block40 && ent2Block15, 'Separate legal entity blocks must exist');

    // Entity 1 (40%): sole asset disposed for 200,000 vs opening WDV 60,000 -> block ceased, STCG = 140,000
    assert.equal(ent1Block40.opening_wdv, 60000);
    assert.equal(ent1Block40.disposals_moneys_payable, 200000);
    assert.equal(ent1Block40.block_ceased_sec50_2, true);
    assert.equal(ent1Block40.short_term_capital_gain_sec50, 140000);
    assert.equal(ent1Block40.short_term_capital_loss_sec50, 0);
    assert.equal(ent1Block40.total_tax_depreciation, 0);
    assert.equal(ent1Block40.closing_tax_wdv, 0);

    // Entity 2 (40%): COMPLETELY UNAFFECTED by Entity 1's 200,000 disposal AND unaffected by Rev 2 book cost 150,000!
    assert.equal(ent2Block40.opening_wdv, 60000, 'Entity 2 Opening WDV must reflect historical 100k cost, not 150k Rev 2 book revaluation');
    assert.equal(ent2Block40.disposals_moneys_payable, 0, 'Entity 1 disposal must NEVER bleed into Entity 2 block');
    assert.equal(ent2Block40.total_tax_depreciation, 24000);
    assert.equal(ent2Block40.closing_tax_wdv, 36000);
    assert.equal(ent2Block40.assets[0].cost, 100000);
    assert.equal(ent2Block40.assets[0].date_put_to_use, '2024-05-01');
    assert.equal(ent2Block40.assets[0].tax_cost_basis_source, 'ASSET_ACQUISITION_COST');

    // Entity 2 (15%): Section 50(2) block cessation with Short-Term Capital Loss = 85,000 - 50,000 = 35,000
    assert.equal(ent2Block15.opening_wdv, 85000);
    assert.equal(ent2Block15.disposals_moneys_payable, 50000);
    assert.equal(ent2Block15.block_ceased_sec50_2, true);
    assert.equal(ent2Block15.total_tax_depreciation, 0);
    assert.equal(ent2Block15.closing_tax_wdv, 0);
    assert.equal(ent2Block15.short_term_capital_gain_sec50, 0);
    assert.equal(ent2Block15.short_term_capital_loss_sec50, 35000);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdownDatabaseProviders();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// GROUP 4: PRODUCTION STARTUP FAIL-CLOSED ON COMPLETE DATA-DIR LOSS
// ============================================================================

test('4A-4C. Production Startup: fails closed when entire data/ directory is lost, blocks new-install override if external keystore evidence exists, succeeds only on explicitly authorized truly fresh production install', async () => {
  const root = makeTmpDir('prod-full-loss');
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAllowNew = process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
  const prevKeystoreEnv = process.env.INDOZUKI_KEYSTORE_DIR;
  const prevAnchorEnv = process.env.INDOZUKI_HOST_ANCHOR_PATH;

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
    delete process.env.INDOZUKI_KEYSTORE_DIR;
    delete process.env.INDOZUKI_HOST_ANCHOR_PATH;

    // --- 4A. Completely missing/deleted runtime data/ directory in production (NO opt-in) ---
    const wipedDataDir = path.join(root, 'wiped-data');
    const emptyKeystore = path.join(root, 'empty-keystore');
    fs.mkdirSync(emptyKeystore, { recursive: true });
    const missingDbPath = path.join(wipedDataDir, 'inasset.db');
    const missingStatePath = path.join(wipedDataDir, 'installation-state.json');

    // 4A-1: Pre-bootstrap lifecycle check MUST fail closed and NOT create dataDir or DB
    const preCheck = evaluatePreBootstrapLifecycle({
      statePath: missingStatePath,
      dialect: 'sqlite',
      targetSqlitePath: missingDbPath,
      keystoreDir: emptyKeystore,
    });
    assert.equal(preCheck.canOpenDatabase, false, 'Must fail closed when entire data/ directory is lost in production');
    assert.equal(preCheck.blockingState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(fs.existsSync(wipedDataDir), false, 'Must NOT recreate deleted dataDir on fail-closed abort');
    assert.equal(fs.existsSync(missingDbPath), false, 'Must NOT create SQLite DB file');

    // 4A-2: Full bootstrapApplicationDatabase MUST fail closed without creating DB file
    resetStartupStateForTests();
    await shutdownDatabaseProviders();
    const bootReport = await bootstrapApplicationDatabase({
      sqliteDbPath: missingDbPath,
      installationStatePath: missingStatePath,
      keystoreDir: emptyKeystore,
      skipSecretInit: true,
    });
    assert.equal(bootReport.state, 'RECOVERY_REQUIRED');
    assert.equal(bootReport.installationLifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(bootReport.businessApiReady, false);
    assert.equal(fs.existsSync(missingDbPath), false, 'bootstrapApplicationDatabase must NOT create SQLite DB on full data-dir loss');

    // 4A-3: SecretManagementService MUST refuse silent RMK/DEK creation on full data-dir loss in production
    const protector = new EnvInjectedMasterKeyProtector({
      masterSecret: crypto.randomBytes(32).toString('hex'),
    });
    const vaultSvc = new SecretManagementService({
      dataDir: wipedDataDir,
      keystoreDir: emptyKeystore,
      protector,
    });
    const vaultStatus = await vaultSvc.initialize('system:prod-boot');
    assert.equal(vaultStatus.vaultState, 'LOCKED_RECOVERY_REQUIRED');
    assert.equal(fs.existsSync(wipedDataDir), false, 'SecretManagementService must NOT recreate wiped dataDir on fail-closed');
    assert.equal(fs.existsSync(vaultSvc.keyringPath), false);
    assert.equal(fs.existsSync(vaultSvc.vaultPath), false);

    // --- 4B. External keystore evidence exists -> MUST fail closed EVEN IF INASSET_ALLOW_NEW_PRODUCTION_INSTALL=true ---
    const priorKeystore = path.join(root, 'prior-keystore');
    fs.mkdirSync(priorKeystore, { recursive: true });
    fs.writeFileSync(
      path.join(priorKeystore, 'host-installation-anchor.json'),
      JSON.stringify({ schemaVersion: 1, installationId: 'inst_prior_prod', provisionedAt: new Date().toISOString() })
    );

    const blockedEvenWithFlag = evaluatePreBootstrapLifecycle({
      statePath: missingStatePath,
      dialect: 'sqlite',
      targetSqlitePath: missingDbPath,
      keystoreDir: priorKeystore,
      allowNewProductionInstall: true,
    });
    assert.equal(blockedEvenWithFlag.canOpenDatabase, false, 'External host anchor MUST override new-install flag');
    assert.equal(blockedEvenWithFlag.blockingState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.match(blockedEvenWithFlag.blockingReason || '', /independent host evidence/i);

    const vaultBlockedByExternal = new SecretManagementService({
      dataDir: wipedDataDir,
      keystoreDir: priorKeystore,
      protector,
      allowNewProductionInstall: true,
    });
    const extVaultStatus = await vaultBlockedByExternal.initialize('system:prod-boot-ext');
    assert.equal(extVaultStatus.vaultState, 'LOCKED_RECOVERY_REQUIRED', 'External host anchor must block vault recreation even with allowNewProductionInstall=true');
    assert.equal(fs.existsSync(vaultBlockedByExternal.keyringPath), false);

    // --- 4C. Explicitly authorized brand-new production installation (empty dataDir + empty keystoreDir + opt-in) ---
    const freshProdDataDir = path.join(root, 'fresh-prod-data');
    const freshProdKeystore = path.join(root, 'fresh-prod-keystore');
    fs.mkdirSync(freshProdKeystore, { recursive: true });
    const freshDbPath = path.join(freshProdDataDir, 'inasset.db');
    const freshStatePath = path.join(freshProdDataDir, 'installation-state.json');

    const freshVault = new SecretManagementService({
      dataDir: freshProdDataDir,
      keystoreDir: freshProdKeystore,
      protector,
      allowNewProductionInstall: true,
    });
    const freshVaultStatus = await freshVault.initialize('system:authorized-prod-first-boot');
    assert.equal(freshVaultStatus.vaultState, 'HEALTHY');
    assert.equal(fs.existsSync(freshVault.keyringPath), true);

    resetStartupStateForTests();
    await shutdownDatabaseProviders();
    const freshBoot = await bootstrapApplicationDatabase({
      sqliteDbPath: freshDbPath,
      installationStatePath: freshStatePath,
      keystoreDir: freshProdKeystore,
      allowNewProductionInstall: true,
      vaultProvisionedFreshThisBoot: freshVault.wasProvisionedFreshInCurrentProcess(),
      skipSecretInit: true,
      initialAdminPassword: 'AuthorizedProd!AdminPass2026',
    });
    assert.equal(freshBoot.state, 'READY');
    assert.equal(freshBoot.installationLifecycleState, 'PROVISIONED');
    assert.equal(freshBoot.businessApiReady, true);
    assert.equal(
      fs.existsSync(path.join(freshProdKeystore, 'host-installation-anchor.json')),
      true,
      'Provisioned production install must write out-of-data host-installation-anchor.json'
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevAllowNew === undefined) delete process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
    else process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL = prevAllowNew;
    if (prevKeystoreEnv === undefined) delete process.env.INDOZUKI_KEYSTORE_DIR;
    else process.env.INDOZUKI_KEYSTORE_DIR = prevKeystoreEnv;
    if (prevAnchorEnv === undefined) delete process.env.INDOZUKI_HOST_ANCHOR_PATH;
    else process.env.INDOZUKI_HOST_ANCHOR_PATH = prevAnchorEnv;

    resetStartupStateForTests();
    await shutdownDatabaseProviders();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
