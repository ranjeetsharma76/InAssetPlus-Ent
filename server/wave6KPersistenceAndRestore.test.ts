/**
 * AssetPlus Enterprise Edition — Wave 6K Focused Verification Suite
 *
 * Executes ONLY the two required isolated verification checks (NEVER touches operational data/inasset.db):
 *   Check 1 — Local Backup Upload & Restore Verification
 *             (streamed HTTP upload, older pre-Wave-6 schema forward-migration preview & restore,
 *              integrity/financial/users/attachments validation, rejection of corrupt/traversal/symlink/bomb
 *              archives + staging cleanup, and interrupted-restore fail-closed handling).
 *   Check 2 — Persistence & Recovery Verification
 *             (centralized INASSET_DATA_DIR restart continuity for DB/attachments/credentials/Vault,
 *              fail-closed unavailable storage validation, scheduled backup execution + last-verified
 *              retention/delete protection + failure alert, and production missing-DB fail-closed
 *              RECOVERY_REQUIRED_MISSING_DB -> Recovery Console local upload & restore).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave6k-'));
const CHECK1_DATA_DIR = path.join(TMP_ROOT, 'check1-data');
const CHECK2_DATA_DIR = path.join(TMP_ROOT, 'check2-data');
fs.mkdirSync(CHECK1_DATA_DIR, { recursive: true });
fs.mkdirSync(CHECK2_DATA_DIR, { recursive: true });

process.env.NODE_ENV = 'test';
process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';
process.env.INASSET_ENABLE_RESTORE_TEST_HOOKS = 'true';
process.env.INASSET_DATA_DIR = CHECK1_DATA_DIR;
process.env.INASSET_DB_PATH = path.join(CHECK1_DATA_DIR, 'inasset.db');
process.env.INASSET_INSTALLATION_STATE_PATH = path.join(CHECK1_DATA_DIR, 'installation-state.json');

const {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} = await import('./database/startupBootstrap.ts');
const { getActiveDb, shutdownDatabaseProviders } = await import('./database/providerRegistry.ts');
const { SqliteDatabaseProvider } = await import('./database/sqliteProvider.ts');
const { SQLITE_MIGRATIONS, runPendingMigrations } = await import('./database/versionedMigrations.ts');
const { validateRuntimeDataDirectory } = await import('./database/paths.ts');
const { hashPassword } = await import('./middleware/authMiddleware.ts');
const { seedEnterpriseRbacInTx, assignRoleToUserInTx } = await import('./rbac/rbacSeedAndMigration.ts');
const {
  calculateFileSha256Raw,
  verifyAttachmentConsistency,
} = await import('./services/backupRestoreService.ts');
const {
  executeBackupScheduleById,
  pruneScheduledBackupsSafely,
} = await import('./services/backupSchedulerService.ts');
const {
  issueHostBootstrapCredential,
  resetProvisioningServiceForTests,
} = await import('./provisioning/provisioningService.ts');
const {
  configureDefaultSecretManagementService,
  getSecretManagementService,
  initializeSecretManagementService,
} = await import('./secrets/secretManagementService.ts');
const { EnvInjectedMasterKeyProtector } = await import('./secrets/protectors.ts');
const { createApp } = await import('../server.ts');

const ADMIN_PASS_LIVE = 'Wave6KLiveAdmin!2026';
const ADMIN_PASS_LEGACY = 'IntevaLegacyAdmin!2026';

function httpRequest(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: {
    headers?: Record<string, string>;
    jsonBody?: any;
    binaryBody?: Buffer;
  } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json?: any; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      'X-Requested-With': 'XMLHttpRequest',
      ...(opts.headers || {}),
    };
    let payload: Buffer | undefined;
    if (opts.binaryBody) {
      payload = opts.binaryBody;
      headers['Content-Length'] = String(payload.length);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
    } else if (opts.jsonBody !== undefined) {
      payload = Buffer.from(JSON.stringify(opts.jsonBody), 'utf8');
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }

    const req = http.request(`${baseUrl}${urlPath}`, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode || 0, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function login(
  baseUrl: string,
  username: string,
  password: string
): Promise<{ status: number; cookie?: string; json?: any }> {
  const res = await httpRequest(baseUrl, 'POST', '/api/auth/login', {
    jsonBody: { username, password },
  });
  const rawSetCookie = res.headers['set-cookie'];
  const cookie = Array.isArray(rawSetCookie)
    ? rawSetCookie.map((c) => c.split(';')[0]).join('; ')
    : undefined;
  return { status: res.status, cookie: cookie || undefined, json: res.json };
}

/**
 * Crafts a minimal valid POSIX USTAR tar.gz archive in memory with full control over entry name,
 * typeflag ('0'=file, '2'=symlink), linkname, and body bytes — used to test traversal, symlink,
 * and decompression-bomb rejection deterministically without relying on host tar flags.
 */
function buildCraftedTarGz(
  entries: Array<{ name: string; typeflag?: '0' | '2'; linkname?: string; data?: Buffer }>
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data || Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name.slice(0, 99), 0, 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    header.fill(0x20, 148, 156); // checksum field spaces
    header.write(entry.typeflag || '0', 156, 'ascii');
    if (entry.linkname) {
      header.write(entry.linkname.slice(0, 99), 157, 'utf8');
    }
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header);

    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // EOF blocks
  return zlib.gzipSync(Buffer.concat(blocks));
}

/**
 * Builds an authentic pre-Wave-6 (schema 2026.11.012) `.inasset-backup` archive containing a
 * real SQLite DB (company, site, asset, financial profile, hardened scrypt Admin, RBAC, document row)
 * + real attachment file + manifest.json with db_sha256 & document_checksums.
 */
async function buildOlderSchemaBackupArchive(workDir: string): Promise<{
  archivePath: string;
  docFilename: string;
  docContent: Buffer;
  docSha256: string;
}> {
  fs.mkdirSync(workDir, { recursive: true });
  const dbPath = path.join(workDir, 'legacy_inteva.db');
  const docsRoot = path.join(workDir, 'asset-documents');
  fs.mkdirSync(docsRoot, { recursive: true });

  const docFilename = 'invoice-inteva-legacy-001.pdf';
  const docContent = Buffer.from('%PDF-1.4\nInteva Legacy Verified Invoice Attachment\n%%EOF\n', 'utf8');
  const docPath = path.join(docsRoot, docFilename);
  fs.writeFileSync(docPath, docContent);
  const docSha256 = crypto.createHash('sha256').update(docContent).digest('hex');

  const rawLegacyDb = new DatabaseSync(dbPath);
  const provider = new SqliteDatabaseProvider(rawLegacyDb, dbPath, true);
  try {
    // Apply ONLY pre-Wave-6 migrations (up through 2026.11.012) so restore MUST upgrade 2026.12.001..2026.12.006
    const preWave6Migrations = SQLITE_MIGRATIONS.filter((m) => m.version <= '2026.11.012');
    assert.ok(preWave6Migrations.length > 0, 'Expected pre-Wave-6 migrations');
    await runPendingMigrations(provider, { migrationsOverride: preWave6Migrations });

    const now = '2026-11-28T10:00:00.000Z';
    await provider.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active)
         VALUES ('INR', 'Indian Rupee', 2, 1)`
      );
      await tx.execute(
        `INSERT OR IGNORE INTO system_security_settings (
           id, session_timeout_minutes, min_password_length, require_special_char,
           max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at
         ) VALUES (1, 60, 12, 1, 5, 15, 0, ?)`,
        [now]
      );

      const compId = await tx.executeInsert(
        `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
         VALUES ('INTV', 'Inteva India Legacy', 'Inteva Products India Pvt Ltd', 'INR', 1, ?, ?)`,
        [now, now]
      );
      const siteId = await tx.executeInsert(
        `INSERT INTO sites (company_id, code, name, city, country_code, is_active, created_at, updated_at)
         VALUES (?, 'BLR-01', 'Bengaluru Plant', 'Bengaluru', 'IN', 1, ?, ?)`,
        [compId, now, now]
      );
      const catId = await tx.executeInsert(
        `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
         VALUES ('IT-LPT', 'Enterprise Laptops', 1, ?, ?)`,
        [now, now]
      );
      const bookId = await tx.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, created_at, updated_at)
         VALUES (?, 'STAT', 'Statutory Book', 'STATUTORY', 'INR', 4, 1, ?, ?)`,
        [compId, now, now]
      );

      const adminId = await tx.executeInsert(
        `INSERT INTO users (company_id, username, display_name, email, password_hash, role_code, is_active, failed_login_count, auth_provider, created_at, updated_at)
         VALUES (?, 'inteva_admin', 'Inteva Legacy Admin', 'admin@inteva.local', ?, 'Administrator', 1, 0, 'LOCAL', ?, ?)`,
        [compId, hashPassword(ADMIN_PASS_LEGACY), now, now]
      );
      await seedEnterpriseRbacInTx(tx, now);
      await assignRoleToUserInTx(tx, {
        userId: Number(adminId),
        roleCode: 'GLOBAL_ADMIN',
        scopeType: 'GLOBAL',
        companyId: null,
        siteId: null,
        reason: 'Legacy Inteva backup admin',
        nowIso: now,
      });

      const assetId = await tx.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, asset_tag, name, category_id, site_id,
           acquisition_date, acquisition_cost, currency_code, capitalization_type,
           ownership_type, status, condition_code, created_by_user_id, updated_by_user_id, created_at, updated_at
         ) VALUES (?, 'INTEVA-LEGACY-001', 'TAG-INT-001', 'Inteva CNC Workstation', ?, ?,
           '2025-04-01', '145000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [compId, catId, siteId, adminId, adminId, now, now]
      );

      await tx.executeInsert(
        `INSERT INTO asset_financial_profiles (
           company_id, asset_id, financial_book_id, profile_revision, capitalization_date,
           capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
           book_method, depreciation_start_convention, depreciation_rounding, effective_from,
           change_reason, created_by_user_id, created_at
         ) VALUES (?, ?, ?, 1, '2025-04-01', 'CAPITALIZED', '145000.00', 'INR', '7250.00', 36,
           'SLM', 'EXACT_DATE', 'HALF_UP', '2025-04-01', 'Initial capitalization', ?, ?)`,
        [compId, assetId, bookId, adminId, now]
      );

      await tx.executeInsert(
        `INSERT INTO asset_documents (
           company_id, asset_id, document_category, original_filename, storage_key,
           content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
         ) VALUES (?, ?, 'INVOICE', ?, ?, 'application/pdf', ?, ?, ?, ?)`,
        [compId, assetId, docFilename, docFilename, docContent.length, docSha256, adminId, now]
      );
    });
  } finally {
    await provider.close();
  }

  const dbSha256 = calculateFileSha256Raw(dbPath);
  const manifestPath = path.join(workDir, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        format_version: 2,
        app: 'AssetPlus Enterprise Edition',
        timestamp: '2026-11-28T10:00:00.000Z',
        scope: 'FULL',
        dialect: 'sqlite',
        schema_version: '2026.11.012',
        db_filename: 'legacy_inteva.db',
        db_sha256: dbSha256,
        includes_documents: true,
        document_checksums: { [docFilename]: docSha256 },
      },
      null,
      2
    )
  );

  const archivePath = path.join(workDir, 'AssetPlus_Inteva_India_Demo_Full.inasset-backup');
  child_process.execFileSync(
    'tar',
    ['-czf', archivePath, '-C', workDir, 'legacy_inteva.db', 'manifest.json', 'asset-documents'],
    { stdio: 'ignore' }
  );

  return { archivePath, docFilename, docContent, docSha256 };
}

test.after(async () => {
  await shutdownDatabaseProviders().catch(() => {});
  resetStartupStateForTests();
  resetProvisioningServiceForTests();
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

// ============================================================================
// CHECK 1 — LOCAL BACKUP UPLOAD & RESTORE VERIFICATION
// ============================================================================
test('Check 1 — Local Backup Upload, Preview, Older-Schema Restore, Rejection & Interrupted Marker', async () => {
  process.env.NODE_ENV = 'test';
  process.env.INASSET_DATA_DIR = CHECK1_DATA_DIR;
  process.env.INASSET_DB_PATH = path.join(CHECK1_DATA_DIR, 'inasset.db');
  process.env.INASSET_INSTALLATION_STATE_PATH = path.join(CHECK1_DATA_DIR, 'installation-state.json');

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetProvisioningServiceForTests();

  const check1MasterKey = crypto.randomBytes(32).toString('hex');
  configureDefaultSecretManagementService({
    dataDir: CHECK1_DATA_DIR,
    protector: new EnvInjectedMasterKeyProtector({ masterSecret: check1MasterKey }),
  });
  await initializeSecretManagementService();

  const report = await bootstrapApplicationDatabase({
    sqliteDbPath: path.join(CHECK1_DATA_DIR, 'inasset.db'),
    configPath: path.join(CHECK1_DATA_DIR, 'db-runtime.enc.json'),
    installationStatePath: path.join(CHECK1_DATA_DIR, 'installation-state.json'),
    initialAdminUsername: 'live_admin',
    initialAdminPassword: ADMIN_PASS_LIVE,
    allowDisposableDevInstall: true,
    skipSecretInit: true,
    vaultStatusOverride: { vaultState: 'READY', storedSecretsCount: 0 },
  });
  assert.equal(report.businessApiReady, true);

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const liveAuth = await login(baseUrl, 'live_admin', ADMIN_PASS_LIVE);
    assert.equal(liveAuth.status, 200);
    assert.ok(liveAuth.cookie, 'Expected live_admin session cookie');

    // 1A. Verify storage-health endpoint reports real status cleanly
    const healthRes = await httpRequest(baseUrl, 'GET', '/api/admin/storage-health', {
      headers: { Cookie: liveAuth.cookie },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.activeProvider, 'sqlite');
    assert.equal(healthRes.json.databaseReadiness.ready, true);
    assert.equal(typeof healthRes.json.storageClassification, 'string');

    // 1B. Build authentic older pre-Wave-6 (.inasset-backup) archive and stream-upload via HTTP
    const legacyArchive = await buildOlderSchemaBackupArchive(path.join(TMP_ROOT, 'legacy-fixture'));
    const archiveBytes = fs.readFileSync(legacyArchive.archivePath);

    const uploadRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/upload-stage', {
      headers: {
        Cookie: liveAuth.cookie,
        'Content-Type': 'application/octet-stream',
        'X-Backup-Filename': encodeURIComponent('AssetPlus_Inteva_India_Demo_Full.inasset-backup'),
      },
      binaryBody: archiveBytes,
    });
    assert.equal(uploadRes.status, 200, `Upload stage failed: ${uploadRes.text}`);
    assert.equal(uploadRes.json.success, true);
    assert.ok(uploadRes.json.uploadId);
    const preview = uploadRes.json.preview;
    assert.equal(preview.readyToRestore, true);
    assert.equal(preview.backupSchemaVersion, '2026.11.012');
    assert.equal(preview.schemaCompatibilityStatus, 'OLDER_SUPPORTED_UPGRADEABLE');
    assert.ok(preview.migrationsRequired.includes('2026.12.001'), 'Expected Wave 6A migration queued');
    assert.ok(preview.migrationsRequired.includes('2026.12.006'), 'Expected Wave 6K migration queued');
    assert.equal(preview.restoredCounts.companies, 1);
    assert.equal(preview.restoredCounts.assets, 1);
    assert.equal(preview.restoredCounts.financialProfiles, 1);
    assert.equal(preview.restoredCounts.activeAdmins, 1);
    assert.equal(preview.restoredCounts.documents, 1);
    assert.equal(preview.stagedAttachmentFilesCount, 1);
    assert.ok(preview.identityRestorationPolicy.adminCredentialPolicy.length > 20);

    // 1C. Reject corrupted, path-traversal, symlink, and decompression-bomb archives + verify cleanup
    const stagingDir = path.join(CHECK1_DATA_DIR, 'staging-uploads');
    const countStagingBefore = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir).length : 0;

    // (i) Corrupted non-backup binary
    const corruptRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/upload-stage', {
      headers: {
        Cookie: liveAuth.cookie,
        'X-Backup-Filename': 'corrupt.inasset-backup',
      },
      binaryBody: Buffer.from('NOT-A-VALID-ARCHIVE-PAYLOAD-1234567890'),
    });
    assert.equal(corruptRes.status, 400);

    // (ii) Path traversal archive (../escape.txt)
    const traversalArchive = buildCraftedTarGz([
      { name: '../evil_escape.txt', data: Buffer.from('pwned') },
    ]);
    const traversalRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/upload-stage', {
      headers: {
        Cookie: liveAuth.cookie,
        'X-Backup-Filename': 'traversal.inasset-backup',
      },
      binaryBody: traversalArchive,
    });
    assert.equal(traversalRes.status, 400);
    assert.match(traversalRes.text, /traversal|unsafe|validation/i);

    // (iii) Symlink archive
    const symlinkArchive = buildCraftedTarGz([
      { name: 'evil_symlink', typeflag: '2', linkname: '/etc/passwd' },
    ]);
    const symlinkRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/upload-stage', {
      headers: {
        Cookie: liveAuth.cookie,
        'X-Backup-Filename': 'symlink.inasset-backup',
      },
      binaryBody: symlinkArchive,
    });
    assert.equal(symlinkRes.status, 400);
    assert.match(symlinkRes.text, /symlink|link|disallowed tar entry|validation/i);

    // (iv) Decompression bomb (tiny gzipped 3 MB zero file exceeding 2 MB cap)
    const prevMaxUncomp = process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB;
    process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB = '2';
    try {
      const bombArchive = buildCraftedTarGz([
        { name: 'huge_zero.db', data: Buffer.alloc(3 * 1024 * 1024, 0) },
      ]);
      assert.ok(bombArchive.length < 50_000, 'Expected bomb archive compressed size to be tiny');
      const bombRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/upload-stage', {
        headers: {
          Cookie: liveAuth.cookie,
          'X-Backup-Filename': 'bomb.inasset-backup',
        },
        binaryBody: bombArchive,
      });
      assert.equal(bombRes.status, 400);
      assert.match(bombRes.text, /uncompressed|limit|bomb/i);
    } finally {
      if (prevMaxUncomp === undefined) delete process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB;
      else process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB = prevMaxUncomp;
    }

    // Confirm rejected uploads left zero stray staging directories
    const countStagingAfterRejections = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir).length : 0;
    assert.equal(countStagingAfterRejections, countStagingBefore);

    // 1D. Verify explicit confirmation & password reauth required before restoring staged upload
    const noConfirmRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/restore-uploaded', {
      headers: { Cookie: liveAuth.cookie },
      jsonBody: { upload_id: uploadRes.json.uploadId, admin_password: ADMIN_PASS_LIVE, confirm_restore: false },
    });
    assert.equal(noConfirmRes.status, 400);

    const badPassRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/restore-uploaded', {
      headers: { Cookie: liveAuth.cookie },
      jsonBody: { upload_id: uploadRes.json.uploadId, admin_password: 'WrongPassword!123', confirm_restore: true },
    });
    assert.equal(badPassRes.status, 401);

    // 1E. Execute confirmed restore of uploaded older-schema archive
    const restoreRes = await httpRequest(baseUrl, 'POST', '/api/admin/backups/restore-uploaded', {
      headers: { Cookie: liveAuth.cookie },
      jsonBody: { upload_id: uploadRes.json.uploadId, admin_password: ADMIN_PASS_LIVE, confirm_restore: true },
    });
    assert.equal(restoreRes.status, 200, `Restore uploaded failed: ${restoreRes.text}`);
    assert.equal(restoreRes.json.success, true);
    assert.equal(restoreRes.json.integrityCheck, 'ok');
    assert.equal(restoreRes.json.foreignKeyViolations, 0);
    assert.equal(restoreRes.json.documentsRestored, true);
    assert.equal(restoreRes.json.sessionsInvalidated, true);
    assert.ok(restoreRes.json.migrationsUpgraded.includes('2026.12.006'));

    // 1F. Verify old session is invalidated and restored admin authenticates cleanly
    const oldSessionCheck = await httpRequest(baseUrl, 'GET', '/api/admin/backups', {
      headers: { Cookie: liveAuth.cookie },
    });
    assert.equal(oldSessionCheck.status, 401);

    const restoredAuth = await login(baseUrl, 'inteva_admin', ADMIN_PASS_LEGACY);
    assert.equal(restoredAuth.status, 200);
    assert.ok(restoredAuth.cookie);

    // Verify restored asset, financial profile, and attachment consistency
    const activeDb = getActiveDb();
    const restoredAsset = await activeDb.queryOne<any>(
      "SELECT asset_number, name FROM assets WHERE asset_number = 'INTEVA-LEGACY-001'"
    );
    assert.equal(restoredAsset?.name, 'Inteva CNC Workstation');
    const restoredFinCount = await activeDb.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM asset_financial_profiles'
    );
    assert.equal(Number(restoredFinCount?.cnt), 1);

    const docsConsistency = await verifyAttachmentConsistency(
      activeDb,
      path.join(CHECK1_DATA_DIR, 'asset-documents')
    );
    assert.equal(docsConsistency.consistent, true);
    assert.equal(docsConsistency.verifiedCount, 1);

    // 1G. Interrupted restore marker blocks ordinary business API fail-closed
    const markerPath = path.join(CHECK1_DATA_DIR, '.restore-in-progress.json');
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        pid: process.pid,
        backupId: 1,
        backupFilename: 'interrupted.inasset-backup',
        phase: 'SWAPPING_DOCUMENTS',
        safetyFilePath: null,
        docsBackupSwapDir: null,
      })
    );
    try {
      const blockedRes = await httpRequest(baseUrl, 'GET', '/api/assets', {
        headers: { Cookie: restoredAuth.cookie },
      });
      assert.equal(blockedRes.status, 503);
      assert.equal(blockedRes.json?.code, 'INTERRUPTED_RESTORE_RECOVERY_REQUIRED');
    } finally {
      if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================================
// CHECK 2 — PERSISTENCE, SCHEDULER SAFEGUARDS & RECOVERY CONSOLE UPLOAD
// ============================================================================
test('Check 2 — Persistent INASSET_DATA_DIR Restart Continuity, Scheduler Safeguards & Missing-DB Recovery Console Upload', async () => {
  process.env.NODE_ENV = 'test';
  process.env.INASSET_DATA_DIR = CHECK2_DATA_DIR;
  process.env.INASSET_DB_PATH = path.join(CHECK2_DATA_DIR, 'inasset.db');
  process.env.INASSET_INSTALLATION_STATE_PATH = path.join(CHECK2_DATA_DIR, 'installation-state.json');

  // 2A. Fail-closed directory validation when explicitly configured storage is unavailable (zero silent fallback)
  const blockerFile = path.join(TMP_ROOT, 'not-a-directory.txt');
  fs.writeFileSync(blockerFile, 'file');
  const badDirCheck = validateRuntimeDataDirectory({
    dataDir: path.join(blockerFile, 'impossible-child'),
    createIfMissing: true,
    explicitEnvConfigured: true,
  });
  assert.equal(badDirCheck.ready, false);
  assert.ok(badDirCheck.errors.length > 0);

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetProvisioningServiceForTests();

  // Configure isolated Secret Vault inside CHECK2_DATA_DIR
  const check2MasterKey = crypto.randomBytes(32).toString('hex');
  configureDefaultSecretManagementService({
    dataDir: CHECK2_DATA_DIR,
    protector: new EnvInjectedMasterKeyProtector({ masterSecret: check2MasterKey }),
  });
  await initializeSecretManagementService();

  const dbPath = path.join(CHECK2_DATA_DIR, 'inasset.db');
  const cfgPath = path.join(CHECK2_DATA_DIR, 'db-runtime.enc.json');
  const statePath = path.join(CHECK2_DATA_DIR, 'installation-state.json');
  const docsDir = path.join(CHECK2_DATA_DIR, 'asset-documents');

  const boot1 = await bootstrapApplicationDatabase({
    sqliteDbPath: dbPath,
    configPath: cfgPath,
    installationStatePath: statePath,
    initialAdminUsername: 'persist_admin',
    initialAdminPassword: ADMIN_PASS_LIVE,
    allowDisposableDevInstall: true,
    skipSecretInit: true,
  });
  assert.equal(boot1.businessApiReady, true);

  // Create persistent business data, attachment, Vault secret, and scheduled verified backup
  const db1 = getActiveDb();
  const now = new Date().toISOString();
  const compId = await db1.executeInsert(
    `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
     VALUES ('PERS', 'Persistent Corp', 'INR', 1, ?, ?)`,
    [now, now]
  );
  const siteId = await db1.executeInsert(
    `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
     VALUES (?, 'PUN-01', 'Pune Persistent Plant', 1, ?, ?)`,
    [compId, now, now]
  );
  const catId = await db1.executeInsert(
    `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
     VALUES ('EAM-MCH', 'Plant Machinery', 1, ?, ?)`,
    [now, now]
  );
  const assetId = await db1.executeInsert(
    `INSERT INTO assets (
       company_id, asset_number, name, category_id, site_id, acquisition_cost,
       currency_code, capitalization_type, ownership_type, status, condition_code,
       created_by_user_id, updated_by_user_id, created_at, updated_at
     ) VALUES (?, 'PERS-AST-900', 'Persistent Press Machine', ?, ?, '950000.00',
       'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', 1, 1, ?, ?)`,
    [compId, catId, siteId, now, now]
  );
  fs.mkdirSync(docsDir, { recursive: true });
  const docBuf = Buffer.from('Persistent Press Calibration Certificate');
  const docSha = crypto.createHash('sha256').update(docBuf).digest('hex');
  fs.writeFileSync(path.join(docsDir, 'press-cal.txt'), docBuf);
  await db1.executeInsert(
    `INSERT INTO asset_documents (
       company_id, asset_id, document_category, original_filename, storage_key,
       content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
     ) VALUES (?, ?, 'WARRANTY_CERTIFICATE', 'press-cal.txt', 'press-cal.txt',
       'text/plain', ?, ?, 1, ?)`,
    [compId, assetId, docBuf.length, docSha, now]
  );

  // Store Vault secret
  const vaultSvc = getSecretManagementService();
  await vaultSvc.upsertSecret({
    id: 'wave6k.persist.check',
    name: 'Wave 6K Persistence Check Secret',
    category: 'api_key',
    sensitiveValues: { apiKey: 'super-secret-persisted-token-2026' },
    actor: 'persist_admin',
  });

  // Execute scheduled backup & verify automatic post-creation verification + retention protection
  const schedRow = await db1.queryOne<any>('SELECT id FROM backup_schedules ORDER BY id ASC LIMIT 1');
  assert.ok(schedRow?.id, 'Expected default backup schedule');
  const schedExec = await executeBackupScheduleById(db1, Number(schedRow.id), {
    actorUserId: 1,
    triggerType: 'MANUAL',
    activeDataDir: CHECK2_DATA_DIR,
    docsDir,
  });
  assert.equal(schedExec.success, true);
  assert.ok(schedExec.verifiedAt, 'Expected verifiedAt timestamp after auto-verification');
  const schedBackupPath = path.join(CHECK2_DATA_DIR, 'backups', schedExec.filename);
  assert.ok(fs.existsSync(schedBackupPath), 'Expected scheduled backup archive on disk');

  // Copy verified backup archive outside CHECK2_DATA_DIR to simulate user's local Windows computer copy
  const externalLocalCopyPath = path.join(TMP_ROOT, 'ExternalComputerBackup.inasset-backup');
  fs.copyFileSync(schedBackupPath, externalLocalCopyPath);

  // Backdate created_at so retention_days expires, proving retention pruning NEVER removes the last verified recoverable backup
  const oldDateIso = new Date(Date.now() - 60 * 86400_000).toISOString();
  await db1.execute('UPDATE backups SET created_at = ? WHERE id = ?', [oldDateIso, schedExec.backupId]);
  const pruneRes = await pruneScheduledBackupsSafely(
    db1,
    {
      retention_count: 1,
      retention_days: 7,
    },
    path.join(CHECK2_DATA_DIR, 'backups')
  );
  assert.equal(pruneRes.prunedCount, 0);
  assert.equal(pruneRes.protectedLastVerified, true);

  // Verify HTTP DELETE blocks deleting the last verified backup (409 LAST_VERIFIED_BACKUP_PROTECTED)
  const app1 = createApp();
  const srv1 = http.createServer(app1);
  await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl1 = `http://127.0.0.1:${(srv1.address() as any).port}`;
  try {
    const auth1 = await login(baseUrl1, 'persist_admin', ADMIN_PASS_LIVE);
    assert.equal(auth1.status, 200);
    assert.ok(auth1.cookie);
    const delLastRes = await httpRequest(baseUrl1, 'DELETE', `/api/admin/backups/${schedExec.backupId}`, {
      headers: { Cookie: auth1.cookie },
    });
    assert.equal(delLastRes.status, 409);
    assert.equal(delLastRes.json?.code, 'LAST_VERIFIED_BACKUP_PROTECTED');
  } finally {
    await new Promise<void>((resolve) => srv1.close(() => resolve()));
  }

  // Verify scheduled backup failure triggers error tracking + Wave 6I notification event
  await db1.execute('UPDATE backup_schedules SET destination_dir = ? WHERE id = ?', [
    path.join(blockerFile, 'bad-backup-dest'),
    Number(schedRow.id),
  ]);
  await assert.rejects(() =>
    executeBackupScheduleById(db1, Number(schedRow.id), {
      actorUserId: 1,
      triggerType: 'SCHEDULED',
      activeDataDir: CHECK2_DATA_DIR,
      docsDir,
    })
  );
  const failedSched = await db1.queryOne<any>('SELECT last_run_status, last_error FROM backup_schedules WHERE id = ?', [
    Number(schedRow.id),
  ]);
  assert.equal(failedSched?.last_run_status, 'FAILED');
  assert.ok(String(failedSched?.last_error || '').length > 5);
  await db1.execute('UPDATE backup_schedules SET destination_dir = NULL WHERE id = ?', [Number(schedRow.id)]);

  // 2B. Simulate FULL PROCESS RESTART against the SAME persistent INASSET_DATA_DIR
  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetProvisioningServiceForTests();

  configureDefaultSecretManagementService({
    dataDir: CHECK2_DATA_DIR,
    protector: new EnvInjectedMasterKeyProtector({ masterSecret: check2MasterKey }),
  });
  await initializeSecretManagementService();

  const boot2 = await bootstrapApplicationDatabase({
    sqliteDbPath: dbPath,
    configPath: cfgPath,
    installationStatePath: statePath,
    allowDisposableDevInstall: true,
    skipSecretInit: true,
  });
  assert.equal(boot2.businessApiReady, true);
  assert.equal(boot2.installationMode, 'EXISTING_PROVISIONED');

  const db2 = getActiveDb();
  const persistedAsset = await db2.queryOne<any>(
    "SELECT asset_number, name FROM assets WHERE asset_number = 'PERS-AST-900'"
  );
  assert.equal(persistedAsset?.name, 'Persistent Press Machine');
  const persistedSecret = await getSecretManagementService().getDecryptedSecretInternalAsync('wave6k.persist.check');
  assert.equal(persistedSecret?.sensitiveValues?.apiKey, 'super-secret-persisted-token-2026');

  // 2C. Simulate PRODUCTION OPERATIONAL DB LOSS -> Fail Closed -> Recovery Console Local Backup Upload & Restore
  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetProvisioningServiceForTests();

  // Delete operational DB & local server backups (leaving durable installation-state.json intact)
  fs.unlinkSync(dbPath);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${dbPath}${suffix}`)) fs.unlinkSync(`${dbPath}${suffix}`);
  }
  fs.rmSync(path.join(CHECK2_DATA_DIR, 'backups'), { recursive: true, force: true });
  fs.rmSync(docsDir, { recursive: true, force: true });

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const missingDbBoot = await bootstrapApplicationDatabase({
      sqliteDbPath: dbPath,
      configPath: cfgPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(missingDbBoot.businessApiReady, false);
    assert.equal(missingDbBoot.installationLifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(fs.existsSync(dbPath), false, 'CRITICAL: Missing DB must NEVER be silently recreated!');

    const appRec = createApp();
    const srvRec = http.createServer(appRec);
    await new Promise<void>((resolve) => srvRec.listen(0, '127.0.0.1', () => resolve()));
    const baseUrlRec = `http://127.0.0.1:${(srvRec.address() as any).port}`;

    try {
      // Business API blocked fail-closed (503)
      const blockedBiz = await httpRequest(baseUrlRec, 'GET', '/api/assets');
      assert.equal(blockedBiz.status, 503);

      // Authorize Recovery Console session with separate single-use host recovery credential
      const recCred = issueHostBootstrapCredential({ scope: 'recovery', actorLabel: 'host:ops-wave6k' });
      const sessRes = await httpRequest(baseUrlRec, 'POST', '/api/provisioning/recovery/session', {
        jsonBody: { recoveryToken: recCred.token },
      });
      assert.equal(sessRes.status, 200, `Recovery session failed: ${sessRes.text}`);
      const recToken = sessRes.json.sessionToken;
      assert.ok(recToken);

      // Diagnostics include Wave 6K storageHealth
      const diagRes = await httpRequest(baseUrlRec, 'GET', '/api/provisioning/recovery/diagnostics', {
        headers: { 'X-InAsset-Provisioning-Token': recToken },
      });
      assert.equal(diagRes.status, 200);
      assert.ok(diagRes.json.storageHealth);
      assert.equal(diagRes.json.availableBackupCount, 0);

      // Upload external backup archive from "local computer" into Recovery Console
      const extBytes = fs.readFileSync(externalLocalCopyPath);
      const recUploadRes = await httpRequest(baseUrlRec, 'POST', '/api/provisioning/recovery/backups/upload', {
        headers: {
          'X-InAsset-Provisioning-Token': recToken,
          'Content-Type': 'application/octet-stream',
          'X-Backup-Filename': encodeURIComponent('ExternalComputerBackup.inasset-backup'),
        },
        binaryBody: extBytes,
      });
      assert.equal(recUploadRes.status, 200, `Recovery upload failed: ${recUploadRes.text}`);
      assert.equal(recUploadRes.json.success, true);
      assert.equal(recUploadRes.json.preview.readyToRestore, true);
      assert.equal(recUploadRes.json.preview.restoredCounts.assets, 1);

      // Execute confirmed restore in Recovery Console
      const recRestoreRes = await httpRequest(baseUrlRec, 'POST', '/api/provisioning/recovery/backups/restore-uploaded', {
        headers: { 'X-InAsset-Provisioning-Token': recToken },
        jsonBody: {
          uploadId: recUploadRes.json.uploadId,
          confirmRestore: 'CONFIRM_RECOVERY_RESTORE',
          reason: 'Incident INC-6K-01: Restoring verified external backup after DB loss',
        },
      });
      assert.equal(recRestoreRes.status, 200, `Recovery restore failed: ${recRestoreRes.text}`);
      assert.equal(recRestoreRes.json.success, true);
      assert.equal(recRestoreRes.json.businessApiReady, true);
      assert.equal(recRestoreRes.json.lifecycleState, 'PROVISIONED');

      // Verify restored DB, attachment, and admin login work end-to-end
      const recoveredAuth = await login(baseUrlRec, 'persist_admin', ADMIN_PASS_LIVE);
      assert.equal(recoveredAuth.status, 200);
      const dbRec = getActiveDb();
      const recAsset = await dbRec.queryOne<any>(
        "SELECT asset_number, name FROM assets WHERE asset_number = 'PERS-AST-900'"
      );
      assert.equal(recAsset?.name, 'Persistent Press Machine');
      const recConsistency = await verifyAttachmentConsistency(dbRec, docsDir);
      assert.equal(recConsistency.consistent, true);
      assert.equal(recConsistency.verifiedCount, 1);
    } finally {
      await new Promise<void>((resolve) => srvRec.close(() => resolve()));
    }
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    delete process.env.INDOZUKI_MASTER_KEY_B64;
  }
});
