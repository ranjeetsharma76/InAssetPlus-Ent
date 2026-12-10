/**
 * AssetPlus Enterprise Edition — Wave 1B.1 Automated Regression & Security Verification Suite
 *
 * Covers:
 *  - DEF-05 (P0): Safe staged point-in-time restore (.inasset-db & .inasset-backup tar.gz),
 *                 tar-slip/symlink rejection, SHA-256 verification, strict session invalidation,
 *                 explicit post-restore integrity & FK checks, and tested automatic rollback.
 *  - DEF-04 (P1): Complete replacement of vulnerable xlsx@0.18.5 with ExcelJS across export & import,
 *                 formula-injection neutralization, and prototype-pollution guards.
 *  - DEF-06 (P1): Versioned migration 2026.11.005 replacing UNIQUE(asset_id, profile_revision) with
 *                 UNIQUE(asset_id, financial_book_id, profile_revision) without data/FK loss.
 *  - DEF-09 (Targeted): Unfiltered report & export domain scoping preventing unauthorized ITAM/EAM disclosure.
 *  - NEW-01 & NEW-02: Obsolete IIS archive quarantine & static-serving protection for internal artifacts.
 *
 * Strictly isolated: runs against temporary SQLite & storage directories; NEVER touches operational data/inasset.db.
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
import ExcelJS from 'exceljs';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-wave1b1-'));
const ISO_DATA_DIR = path.join(TMP_ROOT, 'data');
const ISO_DB_PATH = path.join(ISO_DATA_DIR, 'wave1b1.db');
const ISO_CFG_PATH = path.join(TMP_ROOT, 'runtime-db-config.json');
const ISO_INSTALL_STATE_PATH = path.join(ISO_DATA_DIR, 'installation-state.json');

fs.mkdirSync(ISO_DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(ISO_DATA_DIR, 'backups'), { recursive: true });
fs.mkdirSync(path.join(ISO_DATA_DIR, 'asset-documents'), { recursive: true });

// Configure isolated runtime BEFORE importing server modules
process.env.NODE_ENV = 'test';
process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';
process.env.INASSET_ENABLE_RESTORE_TEST_HOOKS = 'true';
process.env.INASSET_DATA_DIR = ISO_DATA_DIR;
process.env.INASSET_DB_PATH = ISO_DB_PATH;
process.env.INASSET_INSTALLATION_STATE_PATH = ISO_INSTALL_STATE_PATH;

const { bootstrapApplicationDatabase, resetStartupStateForTests } = await import(
  './database/startupBootstrap.ts'
);
const { getActiveDb, shutdownDatabaseProviders } = await import('./database/providerRegistry.ts');
const { hashPassword } = await import('./middleware/authMiddleware.ts');
const { parseSpreadsheetInput } = await import('./assetImportService.ts');
const { buildExcelWorkbookBuffer } = await import('./utils/exportHelpers.ts');
const { buildAuditEvidenceWorkbookBuffer } = await import('./services/reportGovernanceService.ts');
const { setRestoreTestHooksForTests } = await import('./services/backupRestoreService.ts');
const {
  MSSQL_MIGRATIONS,
  SQLITE_MIGRATIONS,
  computeMigrationChecksum,
  runPendingMigrations,
} = await import('./database/versionedMigrations.ts');
const { SqliteDatabaseProvider } = await import('./database/sqliteProvider.ts');
const { createApp } = await import('../server.ts');

const ADMIN_PASS = 'Wave1b1Admin!2026';
const USER_PASS = 'Wave1b1User!2026';

let server: http.Server;
let baseUrl = '';
let companyId = 0;
let siteId = 0;
let categoryId = 0;
let vendorId = 0;

async function httpReq(
  method: string,
  urlPath: string,
  opts: {
    token?: string;
    body?: any;
    rawBinary?: boolean;
  } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json?: any; text: string; buffer: Buffer }> {
  const url = `${baseUrl}${urlPath}`;
  const headers: Record<string, string> = {};
  if (opts.token) {
    headers['Authorization'] = `Bearer ${opts.token}`;
  }
  let payload: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(opts.body);
  }

  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json: any;
        if (!opts.rawBinary) {
          try {
            json = JSON.parse(text);
          } catch {}
        }
        resolve({ status: res.statusCode || 0, headers: res.headers, json, text, buffer });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function loginAs(username: string, password: string): Promise<string> {
  const res = await httpReq('POST', '/api/auth/login', {
    body: { username, password },
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${res.text}`);
  assert.ok(res.json?.sessionToken, `Missing sessionToken for ${username}`);
  return String(res.json.sessionToken);
}

test.before(async () => {
  await shutdownDatabaseProviders().catch(() => {});
  resetStartupStateForTests();

  const boot = await bootstrapApplicationDatabase({
    configPath: ISO_CFG_PATH,
    sqliteDbPath: ISO_DB_PATH,
    initialAdminPassword: ADMIN_PASS,
    seedStarterOrganization: true,
    skipSecretInit: true,
  });
  assert.equal(boot.state, 'READY');
  assert.equal(boot.businessApiReady, true);

  const db = getActiveDb();
  const comp = await db.queryOne<any>('SELECT id FROM companies ORDER BY id ASC LIMIT 1');
  companyId = Number(comp.id);

  const nowIso = new Date().toISOString();
  siteId = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, city, state_region, country_code, is_active, created_at, updated_at)
       VALUES (?, 'HQ1', 'Wave1B1 HQ', 'Pune', 'MH', 'IND', 1, ?, ?)`,
      [companyId, nowIso, nowIso]
    )
  );
  categoryId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('W1B1-CAT', 'Wave1B1 Test Equipment', 1, ?, ?)`,
      [nowIso, nowIso]
    )
  );
  vendorId = Number(
    await db.executeInsert(
      `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
       VALUES (?, 'VND-W1B1', 'Synthetic Vendor Corp', 1, ?, ?)`,
      [companyId, nowIso, nowIso]
    )
  );

  // Create ITAM-only, EAM-only, and Finance users for DEF-09 and RBAC verification
  const userHash = hashPassword(USER_PASS);
  await db.execute(
    `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at, app_access_json)
     VALUES (?, 'itam_only_w1b1', 'ITAM Only Manager', ?, 'AssetManager', 1, 0, ?, ?, ?)`,
    [companyId, userHash, nowIso, nowIso, JSON.stringify(['itam'])]
  );
  await db.execute(
    `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at, app_access_json)
     VALUES (?, 'eam_only_w1b1', 'EAM Only Manager', ?, 'AssetManager', 1, 0, ?, ?, ?)`,
    [companyId, userHash, nowIso, nowIso, JSON.stringify(['eam'])]
  );
  await db.execute(
    `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at, app_access_json)
     VALUES (?, 'finance_w1b1', 'Finance Controller', ?, 'Finance', 1, 0, ?, ?, ?)`,
    [companyId, userHash, nowIso, nowIso, JSON.stringify(['finance'])]
  );
  const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
  const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
  await ensureEnterpriseRbacSeeded(db);
  clearAuthorizationCache();

  // Seed one ITAM asset and one EAM asset
  const adminRow = await db.queryOne<any>("SELECT id FROM users WHERE username = 'admin'");
  const adminId = Number(adminRow.id);
  await db.execute(
    `INSERT INTO assets (
       company_id, asset_number, asset_tag, name, category_id, site_id, acquisition_vendor_id,
       purchase_order_number, acquisition_date, acquisition_cost, currency_code, status, condition_code,
       created_at, created_by_user_id, updated_at, updated_by_user_id, asset_domain, asset_sub_type
     ) VALUES (?, 'AST-ITAM-001', 'TAG-ITAM-001', 'ITAM_SECRET_LAPTOP_ALPHA', ?, ?, ?, 'PO-ITAM-9001', '2025-01-15', '125000', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?, 'ITAM', 'HARDWARE')`,
    [companyId, categoryId, siteId, vendorId, nowIso, adminId, nowIso, adminId]
  );
  await db.execute(
    `INSERT INTO assets (
       company_id, asset_number, asset_tag, name, category_id, site_id, acquisition_vendor_id,
       purchase_order_number, acquisition_date, acquisition_cost, currency_code, status, condition_code,
       created_at, created_by_user_id, updated_at, updated_by_user_id, asset_domain, asset_sub_type
     ) VALUES (?, 'AST-EAM-001', 'TAG-EAM-001', 'EAM_PLANT_TURBINE_OMEGA', ?, ?, ?, 'PO-EAM-8001', '2024-06-10', '980000', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?, 'EAM', 'MACHINERY')`,
    [companyId, categoryId, siteId, vendorId, nowIso, adminId, nowIso, adminId]
  );

  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  setRestoreTestHooksForTests(null);
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await shutdownDatabaseProviders().catch(() => {});
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

// ============================================================================
// 1. DEF-05 (P0) — Safe Staged Point-in-Time Restore, Session Invalidation & Rollback
// ============================================================================
test('DEF-05 (P0): Raw SQLite backup & restore restores state, verifies integrity/FKs, and invalidates ALL active sessions', async () => {
  const adminToken = await loginAs('admin', ADMIN_PASS);
  const financeToken = await loginAs('finance_w1b1', USER_PASS);

  // 1. Generate raw SQLite backup
  const genRes = await httpReq('POST', '/api/admin/backups/generate', {
    token: adminToken,
    body: { backup_name: 'W1B1_RAW_SNAP', scope: 'DB_ONLY', includes_documents: 0 },
  });
  assert.equal(genRes.status, 200, genRes.text);
  assert.equal(genRes.json?.success, true);
  const backupId = Number(genRes.json.backup.id);

  // 2. Mutate live operational DB after snapshot
  const db = getActiveDb();
  const nowIso = new Date().toISOString();
  await db.execute(
    "UPDATE assets SET name = 'MUTATED_AFTER_BACKUP' WHERE asset_number = 'AST-ITAM-001'"
  );
  await db.execute(
    `INSERT INTO assets (
       company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost,
       currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id, asset_domain
     ) VALUES (?, 'AST-POST-SNAP', 'Post Snapshot Asset', ?, ?, '2026-01-01', '50000', 'INR', 'IN_STOCK', 'GOOD', ?, 1, ?, 1, 'ITAM')`,
    [companyId, categoryId, siteId, nowIso, nowIso]
  );

  // 3. Reject non-admin restore (403) and wrong admin password (401)
  const nonAdminRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: financeToken,
    body: { backup_id: backupId, admin_password: ADMIN_PASS },
  });
  assert.equal(nonAdminRes.status, 403);

  const badPassRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: backupId, admin_password: 'WrongPassword!123' },
  });
  assert.equal(badPassRes.status, 401);

  // 4. Execute verified point-in-time restore
  const restoreRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: backupId, admin_password: ADMIN_PASS },
  });
  assert.equal(restoreRes.status, 200, restoreRes.text);
  assert.equal(restoreRes.json?.success, true);
  assert.equal(restoreRes.json?.integrityCheck, 'ok');
  assert.equal(restoreRes.json?.foreignKeyViolations, 0);
  assert.equal(restoreRes.json?.sessionsInvalidated, true);
  assert.equal(restoreRes.json?.reauthenticationRequired, true);
  assert.ok(restoreRes.json?.safetyBackupId > 0);

  // 5. Verify live DB was genuinely restored to pre-mutation state
  const restoredAsset = await db.queryOne<any>(
    "SELECT name FROM assets WHERE asset_number = 'AST-ITAM-001'"
  );
  assert.equal(restoredAsset?.name, 'ITAM_SECRET_LAPTOP_ALPHA');
  const postSnapAsset = await db.queryOne<any>(
    "SELECT id FROM assets WHERE asset_number = 'AST-POST-SNAP'"
  );
  assert.equal(postSnapAsset, undefined, 'Post-snapshot asset must be removed by restore');

  // 6. Verify BOTH pre-restore sessions (admin AND finance) were strictly invalidated!
  const oldAdminCheck = await httpReq('GET', '/api/admin/backups', { token: adminToken });
  assert.equal(oldAdminCheck.status, 401, 'Restoring admin session MUST be invalidated after restore');

  const oldFinanceCheck = await httpReq('GET', '/api/reports/age', { token: financeToken });
  assert.equal(oldFinanceCheck.status, 401, 'Other active user sessions MUST be invalidated after restore');

  // 7. Fresh login succeeds cleanly
  const freshAdminToken = await loginAs('admin', ADMIN_PASS);
  const freshCheck = await httpReq('GET', '/api/admin/backups', { token: freshAdminToken });
  assert.equal(freshCheck.status, 200);
});

test('DEF-05 (P0): Full .inasset-backup (.tar.gz) restores BOTH database and asset documents', async () => {
  const adminToken = await loginAs('admin', ADMIN_PASS);
  const docsDir = path.join(ISO_DATA_DIR, 'asset-documents');
  const docFile = path.join(docsDir, 'warranty-proof.txt');
  fs.writeFileSync(docFile, 'ORIGINAL_WARRANTY_CONTENT_2026', 'utf8');

  const genRes = await httpReq('POST', '/api/admin/backups/generate', {
    token: adminToken,
    body: { backup_name: 'W1B1_FULL_ARCHIVE', scope: 'FULL', includes_documents: 1 },
  });
  assert.equal(genRes.status, 200, genRes.text);
  assert.ok(String(genRes.json.backup.filename).endsWith('.inasset-backup'));
  const fullBackupId = Number(genRes.json.backup.id);

  // Overwrite document and mutate DB
  fs.writeFileSync(docFile, 'CORRUPTED_AFTER_BACKUP', 'utf8');
  const extraDoc = path.join(docsDir, 'unwanted-post-backup.txt');
  fs.writeFileSync(extraDoc, 'SHOULD_DISAPPEAR', 'utf8');

  const restoreRes = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: fullBackupId, admin_password: ADMIN_PASS },
  });
  assert.equal(restoreRes.status, 200, restoreRes.text);
  assert.equal(restoreRes.json?.success, true);
  assert.equal(restoreRes.json?.documentsRestored, true);
  assert.equal(restoreRes.json?.backupFormat, 'tar_gz');

  assert.equal(fs.readFileSync(docFile, 'utf8'), 'ORIGINAL_WARRANTY_CONTENT_2026');
  assert.equal(fs.existsSync(extraDoc), false);
});

test('DEF-05 (P0): Fail-closed rejection of tampered SHA-256, corrupt DB, tar-slip traversal, symlink tar, and incomplete DB', async () => {
  const adminToken = await loginAs('admin', ADMIN_PASS);
  const db = getActiveDb();
  const backupsDir = path.join(ISO_DATA_DIR, 'backups');

  const registerTestBackup = async (filename: string, filePath: string, overrideSha?: string) => {
    const buf = fs.readFileSync(filePath);
    const sha = overrideSha ?? crypto.createHash('sha256').update(buf).digest('hex');
    return Number(
      await db.executeInsert(
        `INSERT INTO backups (
           filename, file_path, file_size_bytes, sha256_hash, backup_type, scope,
           includes_documents, notes, created_by_user_id, created_at, status
         ) VALUES (?, ?, ?, ?, 'MANUAL', 'FULL', 1, 'test', 1, ?, 'COMPLETED')`,
        [filename, filePath, buf.length, sha, new Date().toISOString()]
      )
    );
  };

  // A. Tampered SHA-256 digest
  const tamperedPath = path.join(backupsDir, 'tampered.inasset-db');
  fs.writeFileSync(tamperedPath, 'not matching hash', 'utf8');
  const tamperedId = await registerTestBackup('tampered.inasset-db', tamperedPath, '0'.repeat(64));
  const resTampered = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: tamperedId, admin_password: ADMIN_PASS },
  });
  assert.equal(resTampered.status, 400);
  assert.equal(resTampered.json?.success, false);
  assert.equal(resTampered.json?.code, 'BACKUP_CHECKSUM_MISMATCH');

  // B. Corrupt non-SQLite / non-tar file with valid SHA-256
  const corruptPath = path.join(backupsDir, 'corrupt.inasset-db');
  fs.writeFileSync(corruptPath, 'CORRUPT_RANDOM_BYTES_1234567890', 'utf8');
  const corruptId = await registerTestBackup('corrupt.inasset-db', corruptPath);
  const resCorrupt = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: corruptId, admin_password: ADMIN_PASS },
  });
  assert.equal(resCorrupt.status, 400);
  assert.equal(resCorrupt.json?.success, false);

  // C. Tar-slip path traversal archive (../escaped_evil.txt using -P so tar preserves ../)
  const evilStage = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-tarslip-'));
  const subDir = path.join(evilStage, 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(evilStage, 'escaped_evil.txt'), 'EVIL', 'utf8');
  const tarSlipPath = path.join(backupsDir, 'tarslip.inasset-backup');
  child_process.execFileSync('tar', ['-cPzf', tarSlipPath, '-C', subDir, '../escaped_evil.txt']);
  fs.rmSync(evilStage, { recursive: true, force: true });

  const tarSlipId = await registerTestBackup('tarslip.inasset-backup', tarSlipPath);
  const resTarSlip = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: tarSlipId, admin_password: ADMIN_PASS },
  });
  assert.equal(resTarSlip.status, 400);
  assert.equal(resTarSlip.json?.success, false);
  assert.match(String(resTarSlip.json?.error || ''), /traversal|Unsafe backup archive/i);

  // C2. Symlink tar archive rejection
  const symStage = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-symlink-'));
  fs.symlinkSync('/etc/passwd', path.join(symStage, 'evil-link.db'));
  const symTarPath = path.join(backupsDir, 'symlink.inasset-backup');
  child_process.execFileSync('tar', ['-czf', symTarPath, '-C', symStage, 'evil-link.db']);
  fs.rmSync(symStage, { recursive: true, force: true });

  const symTarId = await registerTestBackup('symlink.inasset-backup', symTarPath);
  const resSymTar = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: symTarId, admin_password: ADMIN_PASS },
  });
  assert.equal(resSymTar.status, 400);
  assert.equal(resSymTar.json?.success, false);
  assert.match(String(resSymTar.json?.error || ''), /disallowed tar entry type|Unsafe backup archive/i);

  // D. SQLite DB missing required core tables
  const incompleteDbPath = path.join(backupsDir, 'incomplete.inasset-db');
  const incompleteDb = new DatabaseSync(incompleteDbPath);
  incompleteDb.exec('CREATE TABLE dummy_only (id INTEGER PRIMARY KEY);');
  incompleteDb.close();
  const incompleteId = await registerTestBackup('incomplete.inasset-db', incompleteDbPath);
  const resIncomplete = await httpReq('POST', '/api/admin/backups/restore', {
    token: adminToken,
    body: { backup_id: incompleteId, admin_password: ADMIN_PASS },
  });
  assert.equal(resIncomplete.status, 400);
  assert.equal(resIncomplete.json?.success, false);
  assert.match(String(resIncomplete.json?.error || ''), /missing required core table/i);

  // Operational data remains completely untouched after all 4 rejected attempts
  const stillIntact = await db.queryOne<any>("SELECT name FROM assets WHERE asset_number = 'AST-ITAM-001'");
  assert.equal(stillIntact?.name, 'ITAM_SECRET_LAPTOP_ALPHA');
});

test('DEF-05 (P0): Simulated mid-transaction AND post-commit failures automatically roll back and NEVER return success:true', async () => {
  const adminToken = await loginAs('admin', ADMIN_PASS);
  const db = getActiveDb();

  // Generate clean baseline backup
  const genRes = await httpReq('POST', '/api/admin/backups/generate', {
    token: adminToken,
    body: { backup_name: 'W1B1_ROLLBACK_TARGET', scope: 'DB_ONLY', includes_documents: 0 },
  });
  assert.equal(genRes.status, 200);
  const targetBackupId = Number(genRes.json.backup.id);

  // Make a live edit so we can verify rollback preserves live state
  await db.execute(
    "UPDATE assets SET name = 'LIVE_STATE_MUST_SURVIVE_ROLLBACK' WHERE asset_number = 'AST-ITAM-001'"
  );

  // Case 1: Mid-transaction failure (beforeCommit hook throws)
  setRestoreTestHooksForTests({
    beforeCommit: () => {
      throw new Error('Injected mid-transaction failure for rollback verification');
    },
  });
  try {
    const failTxRes = await httpReq('POST', '/api/admin/backups/restore', {
      token: adminToken,
      body: { backup_id: targetBackupId, admin_password: ADMIN_PASS },
    });
    assert.equal(failTxRes.status, 500, failTxRes.text);
    assert.equal(failTxRes.json?.success, false);
    assert.equal(failTxRes.json?.rolledBack, true);

    const afterTxRollback = await db.queryOne<any>(
      "SELECT name FROM assets WHERE asset_number = 'AST-ITAM-001'"
    );
    assert.equal(afterTxRollback?.name, 'LIVE_STATE_MUST_SURVIVE_ROLLBACK');
  } finally {
    setRestoreTestHooksForTests(null);
  }

  // Case 2: Post-commit failure (afterDbCommitBeforeDocsSwap hook throws -> must restore from safety snapshot!)
  setRestoreTestHooksForTests({
    afterDbCommitBeforeDocsSwap: () => {
      throw new Error('Injected post-commit failure to prove safety-snapshot rollback');
    },
  });
  try {
    const failPostRes = await httpReq('POST', '/api/admin/backups/restore', {
      token: adminToken,
      body: { backup_id: targetBackupId, admin_password: ADMIN_PASS },
    });
    assert.equal(failPostRes.status, 500, failPostRes.text);
    assert.equal(failPostRes.json?.success, false);
    assert.equal(failPostRes.json?.rolledBack, true);

    const afterSafetyRollback = await db.queryOne<any>(
      "SELECT name FROM assets WHERE asset_number = 'AST-ITAM-001'"
    );
    assert.equal(afterSafetyRollback?.name, 'LIVE_STATE_MUST_SURVIVE_ROLLBACK');

    const integrity = await db.queryAll<any>('PRAGMA integrity_check;');
    assert.equal(integrity.length, 1);
    assert.equal(integrity[0]?.integrity_check, 'ok');
    const fk = await db.queryAll<any>('PRAGMA foreign_key_check;');
    assert.equal(fk.length, 0);
  } finally {
    setRestoreTestHooksForTests(null);
    // Restore original asset name for subsequent tests
    await db.execute(
      "UPDATE assets SET name = 'ITAM_SECRET_LAPTOP_ALPHA' WHERE asset_number = 'AST-ITAM-001'"
    );
  }
});

// ============================================================================
// 2. DEF-04 (P1) — ExcelJS Replacement & xlsx Removal
// ============================================================================
test('DEF-04 (P1): xlsx@0.18.5 removed from package.json; ExcelJS export, audit pack, and import parsing work securely', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.xlsx, undefined, 'Vulnerable xlsx must be absent from package.json');
  assert.ok(pkg.dependencies?.exceljs, 'exceljs must be installed in package.json');

  // 1. Direct ExcelJS export buffer + formula-injection neutralization
  const buf = await buildExcelWorkbookBuffer('FormulaCheck', [
    { Name: 'Normal Asset', FormulaPayload: '=CMD|calc', NegativeNumber: -42.5 },
  ]);
  assert.equal(buf[0], 0x50);
  assert.equal(buf[1], 0x4b);

  const parsed = await parseSpreadsheetInput({ file_base64: buf.toString('base64'), filename: 'test.xlsx' });
  assert.equal(parsed.fileFormat, 'XLSX');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].Name, 'Normal Asset');
  assert.equal(parsed.rows[0].FormulaPayload, "'=CMD|calc", 'Leading = formula payload must be neutralized');
  assert.equal(parsed.rows[0].NegativeNumber, -42.5);

  // 2. Reject legacy binary .xls OLE2 header and arbitrary garbage
  const oleFake = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x00, 0x00, 0x00]);
  await assert.rejects(
    () => parseSpreadsheetInput({ file_base64: oleFake.toString('base64'), filename: 'old.xls' }),
    /Legacy binary \.xls/i
  );

  // 3. Multi-sheet Audit Evidence Pack workbook via ExcelJS
  const auditPack = await buildAuditEvidenceWorkbookBuffer(companyId, '2026-11-27', 'ALL', 'Wave1B1 Test');
  const wbRead = new ExcelJS.Workbook();
  await wbRead.xlsx.load(auditPack.buffer as any);
  assert.ok(wbRead.worksheets.length >= 2);
  assert.equal(wbRead.worksheets[0].name, '00_Cover_Manifest');
});

// ============================================================================
// 3. DEF-06 (P1) — Multi-book asset_financial_profiles Uniqueness (2026.11.005)
// ============================================================================
test('DEF-06 (P1): Migration 2026.11.005 enables multi-book revision-1 profiles without losing data or FKs', async () => {
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-def06-'));
  const migDbPath = path.join(migDir, 'def06.db');
  const rawDb = new DatabaseSync(migDbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const provider = new SqliteDatabaseProvider(rawDb, migDbPath, true);

  try {
    // 1. Run migrations 2026.01.001 through 2026.11.004 only
    const pre202611005 = SQLITE_MIGRATIONS.filter((m) => m.version <= '2026.11.004');
    await runPendingMigrations(provider, { migrationsOverride: pre202611005 });

    const now = new Date().toISOString();
    await provider.execute(
      "INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)"
    );
    const compId = Number(
      await provider.executeInsert(
        `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
         VALUES ('MBCO', 'MultiBook Corp', 'INR', 1, ?, ?)`,
        [now, now]
      )
    );
    const usrId = Number(
      await provider.executeInsert(
        `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at)
         VALUES (?, 'mb_admin', 'MB Admin', ?, 'Administrator', 1, 0, ?, ?)`,
        [compId, hashPassword(ADMIN_PASS), now, now]
      )
    );
    const stId = Number(
      await provider.executeInsert(
        `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at) VALUES (?, 'S1', 'Site 1', 1, ?, ?)`,
        [compId, now, now]
      )
    );
    const catId = Number(
      await provider.executeInsert(
        `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at) VALUES ('CAT1', 'Machinery', 1, ?, ?)`,
        [now, now]
      )
    );
    const book1Id = Number(
      await provider.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, created_at, updated_at)
         VALUES (?, 'STAT', 'Statutory Book', 'STATUTORY', 'INR', 4, 1, ?, ?)`,
        [compId, now, now]
      )
    );
    const book2Id = Number(
      await provider.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, created_at, updated_at)
         VALUES (?, 'TAX', 'Income Tax Book', 'INCOME_TAX', 'INR', 4, 1, ?, ?)`,
        [compId, now, now]
      )
    );
    const assetId = Number(
      await provider.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost,
           currency_code, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'MB-001', 'MultiBook Machine', ?, ?, '2025-04-01', '500000', 'INR', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [compId, catId, stId, now, usrId, now, usrId]
      )
    );
    const profile1Id = Number(
      await provider.executeInsert(
        `INSERT INTO asset_financial_profiles (
           company_id, asset_id, financial_book_id, profile_revision, capitalization_date,
           capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
           book_method, effective_from, change_reason, created_by_user_id, created_at
         ) VALUES (?, ?, ?, 1, '2025-04-01', 'CAPITALIZED', '500000', 'INR', '25000', 60, 'SLM', '2025-04-01', 'Initial Statutory', ?, ?)`,
        [compId, assetId, book1Id, usrId, now]
      )
    );
    // Insert child row referencing asset_financial_profiles(id) to prove FK preservation across table rebuild
    const closeId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_year_closes (
           company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number, status,
           prepared_by_user_id, created_at, updated_at
         ) VALUES (?, ?, '2025-04-01', '2026-03-31', 'FY2025-26', 1, 'DRAFT', ?, ?, ?)`,
        [compId, book1Id, usrId, now, now]
      )
    );
    await provider.execute(
      `INSERT INTO financial_adjustments (
         company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type, signed_amount,
         currency_code, status, reason, created_by_user_id, created_at
       ) VALUES (?, ?, ?, ?, ?, 'MANUAL', '1000', 'INR', 'DRAFT', 'FK Preservation Test', ?, ?)`,
      [compId, book1Id, closeId, assetId, profile1Id, usrId, now]
    );

    // Before 2026.11.005, second book revision-1 fails on UNIQUE(asset_id, profile_revision)
    await assert.rejects(
      () =>
        provider.execute(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, effective_from, change_reason, created_by_user_id, created_at
           ) VALUES (?, ?, ?, 1, '2025-04-01', 'CAPITALIZED', '500000', 'INR', '0', 60, 'WDV', '2025-04-01', 'Tax Book', ?, ?)`,
          [compId, assetId, book2Id, usrId, now]
        ),
      /UNIQUE constraint failed/i
    );

    // 2. Apply full migration set (adds 2026.11.005+ non-destructively)
    const migRes = await runPendingMigrations(provider);
    assert.ok(migRes.applied.includes('2026.11.005'), 'Migration 2026.11.005 must be applied');

    // 3. Verify integrity, FK preservation, and multi-book revision-1 insert succeeds!
    const integrity = await provider.queryAll<any>('PRAGMA integrity_check;');
    assert.equal(integrity.length, 1);
    assert.equal(integrity[0]?.integrity_check, 'ok');
    const fk = await provider.queryAll<any>('PRAGMA foreign_key_check;');
    assert.equal(fk.length, 0);

    const adjStillThere = await provider.queryOne<any>(
      'SELECT profile_id FROM financial_adjustments WHERE profile_id = ?',
      [profile1Id]
    );
    assert.equal(Number(adjStillThere?.profile_id), profile1Id);

    const profile2Id = await provider.executeInsert(
      `INSERT INTO asset_financial_profiles (
         company_id, asset_id, financial_book_id, profile_revision, capitalization_date,
         capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
         book_method, effective_from, change_reason, created_by_user_id, created_at
       ) VALUES (?, ?, ?, 1, '2025-04-01', 'CAPITALIZED', '500000', 'INR', '0', 60, 'WDV', '2025-04-01', 'Income Tax Book Rev 1', ?, ?)`,
      [compId, assetId, book2Id, usrId, now]
    );
    assert.ok(Number(profile2Id) > 0, 'Multi-book revision 1 on book 2 must succeed after 2026.11.005');

    // Duplicate on SAME (asset_id, financial_book_id, profile_revision) must still be rejected
    await assert.rejects(
      () =>
        provider.execute(
          `INSERT INTO asset_financial_profiles (
             company_id, asset_id, financial_book_id, profile_revision, capitalization_date,
             capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
             book_method, effective_from, change_reason, created_by_user_id, created_at
           ) VALUES (?, ?, ?, 1, '2025-04-01', 'CAPITALIZED', '500000', 'INR', '0', 60, 'WDV', '2025-04-01', 'Duplicate', ?, ?)`,
          [compId, assetId, book2Id, usrId, now]
        ),
      /UNIQUE constraint failed/i
    );

    // Verify MSSQL parity definition exists
    const mssql005 = MSSQL_MIGRATIONS.find((m) => m.version === '2026.11.005');
    assert.ok(mssql005, 'MSSQL migration 2026.11.005 must exist');
    assert.ok(computeMigrationChecksum(mssql005!).length === 64);
    assert.match(mssql005!.upSql.join('\n'), /UQ_asset_financial_profiles_asset_book_revision/);
  } finally {
    await provider.close();
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. DEF-09 (Targeted) — Unfiltered Report & Export Domain Disclosure Prevention
// ============================================================================
test('DEF-09 (Targeted): Unfiltered reports & exports never disclose unauthorized ITAM or EAM records', async () => {
  const itamToken = await loginAs('itam_only_w1b1', USER_PASS);
  const eamToken = await loginAs('eam_only_w1b1', USER_PASS);
  const financeToken = await loginAs('finance_w1b1', USER_PASS);

  // Unfiltered PO, Age, Location, CSV export, XLSX export, and Audit Pack for ITAM-only user
  const itamPo = await httpReq('GET', '/api/reports/po', { token: itamToken });
  assert.equal(itamPo.status, 200);
  assert.ok(itamPo.text.includes('PO-ITAM-9001'));
  assert.equal(itamPo.text.includes('PO-EAM-8001'), false, 'ITAM-only unfiltered PO report leaked EAM PO');

  const itamAge = await httpReq('GET', '/api/reports/age', { token: itamToken });
  assert.equal(itamAge.status, 200);
  assert.ok(itamAge.text.includes('ITAM_SECRET_LAPTOP_ALPHA'));
  assert.equal(itamAge.text.includes('EAM_PLANT_TURBINE_OMEGA'), false, 'ITAM-only unfiltered Age report leaked EAM asset');

  const itamLoc = await httpReq('GET', '/api/reports/location', { token: itamToken });
  assert.equal(itamLoc.status, 200);
  assert.ok(itamLoc.text.includes('ITAM_SECRET_LAPTOP_ALPHA'));
  assert.equal(itamLoc.text.includes('EAM_PLANT_TURBINE_OMEGA'), false, 'ITAM-only unfiltered Location report leaked EAM asset');

  const itamCsv = await httpReq('GET', '/api/reports/export.csv?type=location&view=detail', { token: itamToken });
  assert.equal(itamCsv.status, 200);
  assert.ok(itamCsv.text.includes('ITAM_SECRET_LAPTOP_ALPHA'));
  assert.equal(itamCsv.text.includes('EAM_PLANT_TURBINE_OMEGA'), false, 'ITAM-only unfiltered CSV export leaked EAM asset');

  const itamXlsx = await httpReq('GET', '/api/reports/export.xlsx?type=location&view=detail', {
    token: itamToken,
    rawBinary: true,
  });
  assert.equal(itamXlsx.status, 200);
  const wbItam = new ExcelJS.Workbook();
  await wbItam.xlsx.load(itamXlsx.buffer as any);
  const xlsxStrings: string[] = [];
  wbItam.worksheets[0].eachRow((row) => {
    row.eachCell((cell) => xlsxStrings.push(String(cell.value ?? '')));
  });
  assert.ok(xlsxStrings.includes('ITAM_SECRET_LAPTOP_ALPHA'));
  assert.equal(xlsxStrings.includes('EAM_PLANT_TURBINE_OMEGA'), false, 'ITAM-only unfiltered XLSX export leaked EAM asset');

  const itamAudit = await httpReq('GET', '/api/reports/audit-pack/preview', { token: itamToken });
  assert.equal(itamAudit.status, 200);
  assert.equal(itamAudit.json?.domain, 'ITAM');

  // Unfiltered reports for EAM-only user must NOT disclose ITAM records
  const eamAge = await httpReq('GET', '/api/reports/age', { token: eamToken });
  assert.equal(eamAge.status, 200);
  assert.ok(eamAge.text.includes('EAM_PLANT_TURBINE_OMEGA'));
  assert.equal(eamAge.text.includes('ITAM_SECRET_LAPTOP_ALPHA'), false, 'EAM-only unfiltered Age report leaked ITAM asset');

  const eamCsv = await httpReq('GET', '/api/reports/export.csv?type=age&view=detail', { token: eamToken });
  assert.equal(eamCsv.status, 200);
  assert.ok(eamCsv.text.includes('EAM_PLANT_TURBINE_OMEGA'));
  assert.equal(eamCsv.text.includes('ITAM_SECRET_LAPTOP_ALPHA'), false, 'EAM-only unfiltered CSV export leaked ITAM asset');

  // Explicit cross-domain requests remain strictly blocked with 403
  assert.equal((await httpReq('GET', '/api/reports/age?asset_domain=EAM', { token: itamToken })).status, 403);
  assert.equal((await httpReq('GET', '/api/reports/age?asset_domain=ITAM', { token: eamToken })).status, 403);
  assert.equal((await httpReq('GET', '/api/reports/audit-pack/preview?asset_domain=EAM', { token: itamToken })).status, 403);

  // Finance user sees BOTH domains in unfiltered report
  const finAge = await httpReq('GET', '/api/reports/age', { token: financeToken });
  assert.equal(finAge.status, 200);
  assert.ok(finAge.text.includes('ITAM_SECRET_LAPTOP_ALPHA'));
  assert.ok(finAge.text.includes('EAM_PLANT_TURBINE_OMEGA'));
});

// ============================================================================
// 5. NEW-01 & NEW-02 — Obsolete IIS Package Quarantine & Public Exposure Prevention
// ============================================================================
test('NEW-01 & NEW-02: Obsolete IIS archive is quarantined and restricted engineering artifacts are not publicly served', async () => {
  const root = process.cwd();

  // NEW-01 checks
  assert.equal(
    fs.existsSync(path.join(root, 'inasset-iis-publish.tar.gz')),
    false,
    'Obsolete inasset-iis-publish.tar.gz must not remain in workspace root'
  );
  assert.equal(
    fs.existsSync(path.join(root, 'archive', 'obsolete-packages', 'inasset-iis-publish.tar.gz')),
    true,
    'Historical IIS package should be preserved in archive/obsolete-packages/'
  );
  assert.equal(
    fs.existsSync(path.join(root, 'archive', 'obsolete-packages', 'OBSOLETE_DO_NOT_DEPLOY.md')),
    true
  );

  // NEW-02 filesystem checks on public/
  assert.equal(
    fs.existsSync(path.join(root, 'public', 'assets', 'aistudio')),
    false,
    'public/assets/aistudio must not exist'
  );
  const publicFiles: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else publicFiles.push(path.relative(path.join(root, 'public'), full));
    }
  };
  walk(path.join(root, 'public'));
  for (const rel of publicFiles) {
    assert.equal(
      /\.(zip|tar|gz|tgz|db|sqlite|md|txt|env|json)$/i.test(rel),
      false,
      `Restricted artifact type found in public/: ${rel}`
    );
  }

  // NEW-02 HTTP probes against Express server
  const blockedPaths = [
    '/assets/aistudio/InAssetMgmt_Document_Pack_2026-11-03_b495432e.zip',
    '/inasset-iis-publish.tar.gz',
    '/.env',
    '/data/inasset.db',
    '/docs/ASSETPLUS_SECURITY_REMEDIATION/UPDATED_DEFECT_STATUS_REGISTER.md',
    '/archive/obsolete-packages/inasset-iis-publish.tar.gz',
  ];
  for (const p of blockedPaths) {
    const r = await httpReq('GET', p);
    assert.equal(r.status, 404, `Expected 404 for restricted static path ${p}, got ${r.status}`);
  }
});
