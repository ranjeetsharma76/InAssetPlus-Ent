/**
 * AssetPlus Enterprise Edition — Wave 1A Targeted Security Regression Suite
 *
 * Covers DEF-01, DEF-02, DEF-03, DEF-07, DEF-09, DEF-10, DEF-11, DEF-12
 * strictly against an isolated temporary SQLite database (zero mutations to operational data/inasset.db).
 *
 * Run with: npx tsx --test server/wave1aSecurity.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';
process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX = '100';
process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX = '100';

import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { getActiveDb, shutdownDatabaseProviders } from './database/providerRegistry.ts';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { runPendingMigrations, SQLITE_MIGRATIONS } from './database/versionedMigrations.ts';
import {
  classifyPasswordHashFormat,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from './middleware/authMiddleware.ts';
import { resetRateLimitersForTests } from './middleware/securityHeadersAndRateLimit.ts';

function httpRequest(
  port: number,
  method: string,
  urlPath: string,
  options?: {
    body?: any;
    token?: string;
    headers?: Record<string, string>;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: string; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const reqHeaders: Record<string, string> = {
      ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
      ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options?.headers || {}),
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function login(port: number, username: string, password: string, extraHeaders?: Record<string, string>) {
  return httpRequest(port, 'POST', '/api/auth/login', {
    body: { username, password },
    headers: extraHeaders,
  });
}

test('DEF-01 unit: verifyPassword strictly accepts salted scrypt and rejects legacy/unknown formats', () => {
  const validPw = `Valid!Pass#${crypto.randomBytes(6).toString('hex')}`;
  const scryptHash = hashPassword(validPw);

  assert.equal(classifyPasswordHashFormat(scryptHash), 'scrypt');
  assert.equal(verifyPassword(validPw, scryptHash), true);
  assert.equal(verifyPassword('WrongPassword!123', scryptHash), false);

  // Legacy placeholder hash must NEVER verify for any password
  assert.equal(classifyPasswordHashFormat('pbkdf2_test_hash'), 'legacy_pbkdf2_placeholder');
  for (const probe of ['InAsset@2026', 'admin123', 'password', 'inteva2026', 'pbkdf2_test_hash', '']) {
    assert.equal(verifyPassword(probe, 'pbkdf2_test_hash'), false);
  }

  // Unsalted SHA-256 hex must be rejected
  const unsalted = crypto.createHash('sha256').update(validPw).digest('hex');
  assert.equal(classifyPasswordHashFormat(unsalted), 'legacy_unsalted_sha256');
  assert.equal(verifyPassword(validPw, unsalted), false);

  // Malformed / plaintext / empty formats rejected
  assert.equal(verifyPassword(validPw, validPw), false);
  assert.equal(verifyPassword(validPw, 'scrypt$short$bad'), false);
  assert.equal(verifyPassword(validPw, ''), false);
});

test('DEF-03 migration: 2026.11.004 adds digest columns and revokes pre-existing plaintext session rows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-mig004-'));
  const dbPath = path.join(tmpDir, 'upgrade.db');
  const rawDb = new DatabaseSync(dbPath);
  const provider = new SqliteDatabaseProvider(rawDb, dbPath, true);
  try {
    // Apply only migrations 2026.01.001 .. 2026.11.003
    await runPendingMigrations(provider, {
      migrationsOverride: SQLITE_MIGRATIONS.slice(0, 3),
      appliedBy: 'test-pre004',
    });

    const now = new Date().toISOString();
    await provider.execute(
      `INSERT INTO users (id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (1, 'admin', 'Admin', ?, 'Administrator', 1, ?, ?)`,
      [hashPassword('StrongAdmin!2026#Test'), now, now]
    );
    await provider.execute(
      `INSERT INTO user_sessions (user_id, session_token, created_at, last_seen_at, expires_at)
       VALUES (1, 'sess_legacy_plaintext_token_001', ?, ?, '2099-01-01T00:00:00.000Z')`,
      [now, now]
    );

    // Upgrade to full migration set including 2026.11.004
    const upgrade = await runPendingMigrations(provider, { appliedBy: 'test-post004' });
    assert.ok(upgrade.applied.includes('2026.11.004'), 'Migration 2026.11.004 must be applied');

    const row = await provider.queryOne<any>('SELECT * FROM user_sessions WHERE user_id = 1');
    assert.ok(row.revoked_at, 'Legacy plaintext session must be revoked by migration 2026.11.004');
    assert.equal(
      String(row.session_token).includes('sess_legacy_plaintext_token_001'),
      false,
      'Legacy plaintext bearer token must be scrubbed from user_sessions'
    );
    assert.ok(String(row.session_public_id).startsWith('sid_legacy_'));

    // Idempotent re-run applies 0 migrations
    const rerun = await runPendingMigrations(provider, { appliedBy: 'test-rerun' });
    assert.equal(rerun.applied.length, 0);
  } finally {
    await provider.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 1A End-to-End Isolated Security Suite: DEF-01, DEF-02, DEF-03, DEF-07, DEF-09, DEF-10, DEF-11, DEF-12', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave1a-e2e-'));
  const dbPath = path.join(tmpDir, 'wave1a.db');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');

  const adminPassword = `AdminSec!${crypto.randomBytes(6).toString('hex')}#9`;
  const itamPassword = `ItamMgr!${crypto.randomBytes(6).toString('hex')}#9`;
  const eamPassword = `EamMgr!${crypto.randomBytes(6).toString('hex')}#9`;
  const financePassword = `FinUsr!${crypto.randomBytes(6).toString('hex')}#9`;
  const viewerPassword = `ViewUsr!${crypto.randomBytes(6).toString('hex')}#9`;
  const empPassword = `EmpUsr!${crypto.randomBytes(6).toString('hex')}#9`;

  const prevAdminEnv = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  const prevDevDisposable = process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL;
  const prevDataDir = process.env.INASSET_DATA_DIR;
  process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = adminPassword;
  process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = 'true';
  process.env.INASSET_DATA_DIR = tmpDir;

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetRateLimitersForTests();

  let server: http.Server | null = null;

  try {
    const boot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(boot.businessApiReady, true, 'Isolated test DB should boot ready');

    // Seed 2 companies, sites, categories, classes, employees, domain assets, documents, and role-specific users
    const db = getActiveDb();
    const now = new Date().toISOString();

    await db.withTransaction(async (tx) => {
      // Configure tight lockout & timeout settings for deterministic testing
      await tx.execute(
        `UPDATE system_security_settings
         SET session_timeout_minutes = 60, min_password_length = 10, require_special_char = 1,
             max_failed_logins = 3, lockout_duration_minutes = 15, updated_at = ?
         WHERE id = 1`,
        [now]
      );

      await tx.execute(
        `INSERT INTO companies (id, code, name, base_currency_code, is_active, created_at, updated_at)
         VALUES (1, 'APEX-MFG', 'Apex Manufacturing Pvt. Ltd.', 'INR', 1, ?, ?),
                (2, 'APEX-TECH', 'Apex Technology Services Pvt. Ltd.', 'INR', 1, ?, ?)`,
        [now, now, now, now]
      );
      await tx.execute(
        `INSERT INTO sites (id, company_id, code, name, is_active, created_at, updated_at)
         VALUES (1, 1, 'MFG-S1', 'Pune Plant 1', 1, ?, ?),
                (2, 2, 'TECH-S1', 'Bengaluru Tech Park', 1, ?, ?)`,
        [now, now, now, now]
      );
      await tx.execute(
        `INSERT INTO asset_categories (id, code, name, is_active, created_at, updated_at)
         VALUES (1, 'LAPTOP', 'Laptops', 1, ?, ?),
                (2, 'CNC', 'CNC Machinery', 1, ?, ?)`,
        [now, now, now, now]
      );
      await tx.execute(
        `INSERT INTO asset_classes (id, scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, created_at, updated_at)
         VALUES (1, NULL, 'CLS-IT', 'IT Equipment', 36, '5.00', 'SLM', ?, ?),
                (2, NULL, 'CLS-EAM', 'Plant Machinery', 120, '5.00', 'WDV', ?, ?)`,
        [now, now, now, now]
      );
      await tx.execute(
        `INSERT INTO employees (id, company_id, employee_number, first_name, last_name, display_name, email, employment_status, created_at, updated_at)
         VALUES (101, 1, 'EMP-101', 'Assigned', 'Custodian', 'Assigned Custodian', 'emp101@apex.test', 'ACTIVE', ?, ?),
                (102, 1, 'EMP-102', 'Other', 'Employee', 'Other Employee', 'emp102@apex.test', 'ACTIVE', ?, ?)`,
        [now, now, now, now]
      );

      // Seed ITAM asset (company 1, assigned to emp 101), EAM asset (company 1, assigned to emp 102), and ITAM asset (company 2)
      await tx.execute(
        `INSERT INTO assets (
           id, company_id, asset_number, asset_tag, name, category_id, asset_class_id, site_id,
           assigned_employee_id, acquisition_date, acquisition_cost, currency_code,
           capitalization_type, ownership_type, status, condition_code, asset_domain,
           created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES
           (1001, 1, 'MFG-IT-0001', 'TAG-IT-1', 'ThinkPad T14', 1, 1, 1, 101, '2025-04-01', '95000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', 'ITAM', ?, 1, ?, 1),
           (1002, 1, 'MFG-EAM-0001', 'TAG-EAM-1', 'CNC Lathe X500', 2, 2, 1, 102, '2025-04-01', '1250000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', 'EAM', ?, 1, ?, 1),
           (2001, 2, 'TECH-IT-0001', 'TAG-IT-2', 'MacBook Pro 16', 1, 1, 2, NULL, '2025-04-01', '210000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', 'ITAM', ?, 1, ?, 1)`,
        [now, now, now, now, now, now]
      );

      // Seed documents linked to assets 1001 (ITAM, emp 101), 1002 (EAM, emp 102), 2001 (company 2 ITAM)
      const testDocsDir = path.join(tmpDir, 'asset-documents');
      fs.mkdirSync(testDocsDir, { recursive: true });
      fs.writeFileSync(path.join(testDocsDir, 'test_doc_501.pdf'), Buffer.from('%PDF-1.4 test doc 501'));
      fs.writeFileSync(path.join(testDocsDir, 'test_doc_502.pdf'), Buffer.from('%PDF-1.4 test doc 502'));
      fs.writeFileSync(path.join(testDocsDir, 'test_doc_503.pdf'), Buffer.from('%PDF-1.4 test doc 503'));
      await tx.execute(
        `INSERT INTO asset_documents (
           id, company_id, asset_id, document_category, original_filename, storage_key,
           content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
         ) VALUES
           (501, 1, 1001, 'INVOICE', 'itam_laptop_inv.pdf', 'test_doc_501.pdf', 'application/pdf', 128, 'abc', 1, ?),
           (502, 1, 1002, 'CALIBRATION', 'eam_cnc_cert.pdf', 'test_doc_502.pdf', 'application/pdf', 128, 'def', 1, ?),
           (503, 2, 2001, 'INVOICE', 'tech_mac_inv.pdf', 'test_doc_503.pdf', 'application/pdf', 128, 'ghi', 1, ?)`,
        [now, now, now]
      );

      // Seed role-scoped users + legacy pbkdf2_test_hash user
      await tx.execute(
        `INSERT INTO users (
           company_id, employee_id, username, display_name, email, password_hash, role_code, sub_role,
           app_access_json, auth_provider, is_active, created_at, updated_at
         ) VALUES
           (1, NULL, 'itam_only', 'ITAM Manager', 'itam@apex.test', ?, 'AssetManager', 'ITAM', '["itam","operations","portal"]', 'LOCAL', 1, ?, ?),
           (1, NULL, 'eam_only', 'EAM Manager', 'eam@apex.test', ?, 'AssetManager', 'EAM', '["eam","operations","portal"]', 'LOCAL', 1, ?, ?),
           (1, NULL, 'fin_c1', 'Finance Officer', 'fin@apex.test', ?, 'Finance', 'Maker', '["finance","portal"]', 'LOCAL', 1, ?, ?),
           (1, NULL, 'viewer_c1', 'Read Only Viewer', 'viewer@apex.test', ?, 'Viewer', 'Viewer', '["itam","eam","operations","finance","portal"]', 'LOCAL', 1, ?, ?),
           (1, 101, 'emp_portal', 'Portal Employee', 'emp101@apex.test', ?, 'Viewer', 'Employee', '["portal"]', 'LOCAL', 1, ?, ?),
           (1, NULL, 'legacy_user', 'Legacy Account', 'legacy@apex.test', 'pbkdf2_test_hash', 'Viewer', 'Viewer', '["portal"]', 'LOCAL', 1, ?, ?)`,
        [
          hashPassword(itamPassword), now, now,
          hashPassword(eamPassword), now, now,
          hashPassword(financePassword), now, now,
          hashPassword(viewerPassword), now, now,
          hashPassword(empPassword), now, now,
          now, now,
        ]
      );
    });

    const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
    const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
    await ensureEnterpriseRbacSeeded(db);
    clearAuthorizationCache();

    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;

    // ---------------------------------------------------------
    // 1. DEF-01: Legacy login blocked; valid admin login succeeds
    // ---------------------------------------------------------
    const legacyLogin = await login(port, 'legacy_user', 'InAsset@2026');
    assert.equal(legacyLogin.status, 401, 'Legacy pbkdf2_test_hash user must be rejected');

    const adminLogin = await login(port, 'admin', adminPassword);
    assert.equal(adminLogin.status, 200, 'Valid admin scrypt login must succeed');
    const adminToken = adminLogin.json.sessionToken as string;
    assert.ok(adminToken.startsWith('sess_'));
    assert.ok(String(adminLogin.json.sessionPublicId).startsWith('sid_'));

    // ---------------------------------------------------------
    // 2. DEF-12: HTTP Security Headers verification
    // ---------------------------------------------------------
    assert.equal(adminLogin.headers['x-content-type-options'], 'nosniff');
    assert.equal(adminLogin.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.ok(String(adminLogin.headers['content-security-policy'] || '').includes("object-src 'none'"));
    assert.equal(adminLogin.headers['x-powered-by'], undefined, 'X-Powered-By must be disabled');
    assert.ok(String(adminLogin.headers['cache-control'] || '').includes('no-store'));

    // ---------------------------------------------------------
    // 3. DEF-03: Token digest storage & zero raw token exposure in /api/admin/sessions
    // ---------------------------------------------------------
    const rawSessionRow = await db.queryOne<any>('SELECT * FROM user_sessions WHERE user_id = 1 ORDER BY id DESC LIMIT 1');
    assert.equal(rawSessionRow.session_token, hashSessionToken(adminToken), 'session_token column must store SHA-256 digest, never raw token');
    assert.equal(rawSessionRow.session_token_hash, hashSessionToken(adminToken));
    assert.equal(String(rawSessionRow.session_token).includes(adminToken), false);

    const sessionsRes = await httpRequest(port, 'GET', '/api/admin/sessions', { token: adminToken });
    assert.equal(sessionsRes.status, 200);
    assert.equal(sessionsRes.raw.includes(adminToken), false, 'Admin sessions API must NEVER expose raw bearer token');
    assert.equal(sessionsRes.raw.includes('sess_'), false, 'Admin sessions API must NEVER contain sess_ prefix');
    assert.equal(sessionsRes.raw.includes('session_token'), false, 'Admin sessions API must NEVER serialize session_token field');
    assert.ok(Array.isArray(sessionsRes.json) && sessionsRes.json.length >= 1);
    assert.equal(sessionsRes.json[0].is_current, true);
    assert.equal(sessionsRes.json[0].status, 'ACTIVE');
    assert.ok(String(sessionsRes.json[0].session_public_id).startsWith('sid_'));

    // Security metrics endpoint works with digest-based sessions and reports active sessions
    const metricsRes = await httpRequest(port, 'GET', '/api/admin/security/metrics', { token: adminToken });
    assert.equal(metricsRes.status, 200);
    assert.ok(Number(metricsRes.json.activeSessions) >= 1);

    // Demo credential file must NEVER be served over HTTP
    const demoFileProbe = await httpRequest(port, 'GET', '/data/.demo-credentials.local.json');
    assert.notEqual(demoFileProbe.status, 200, 'Local demo credentials path must not be served over HTTP');

    // Provisioning endpoint emits strict security headers and no-store cache control
    const provStatusRes = await httpRequest(port, 'GET', '/api/provisioning/status');
    assert.equal(provStatusRes.headers['x-content-type-options'], 'nosniff');
    assert.ok(String(provStatusRes.headers['cache-control'] || '').includes('no-store'));

    // ---------------------------------------------------------
    // 4. DEF-02: Failed-login tracking, lockout, generic errors, expiry & admin unlock
    // ---------------------------------------------------------
    const unknownLogin = await login(port, 'no_such_user_xyz', 'AnyPass!12345');
    assert.equal(unknownLogin.status, 401);

    // 3 failed logins for viewer_c1 trigger lockout
    for (let i = 0; i < 3; i++) {
      const failRes = await login(port, 'viewer_c1', `WrongPass!${i}`);
      assert.equal(failRes.status, 401);
      assert.equal(failRes.json.error, unknownLogin.json.error, 'Error message must remain generic (anti-enumeration)');
    }

    const viewerDbAfterLock = await db.queryOne<any>("SELECT id, failed_login_count, locked_until FROM users WHERE username = 'viewer_c1'");
    assert.equal(Number(viewerDbAfterLock.failed_login_count), 3);
    assert.ok(viewerDbAfterLock.locked_until && new Date(viewerDbAfterLock.locked_until).getTime() > Date.now());

    // Valid password MUST be rejected while locked, and locked_until must NOT be extended
    const blockedValidLogin = await login(port, 'viewer_c1', viewerPassword);
    assert.equal(blockedValidLogin.status, 401, 'Valid password must be blocked while temporary lockout is active');
    const viewerDbAfterProbe = await db.queryOne<any>("SELECT locked_until FROM users WHERE username = 'viewer_c1'");
    assert.equal(viewerDbAfterProbe.locked_until, viewerDbAfterLock.locked_until, 'Probing a locked account must not extend lockout infinitely');

    // Authorized Admin unlock clears lockout immediately
    const unlockRes = await httpRequest(port, 'POST', `/api/master/users/${viewerDbAfterLock.id}/unlock`, {
      token: adminToken,
    });
    assert.equal(unlockRes.status, 200);
    const viewerLoginAfterUnlock = await login(port, 'viewer_c1', viewerPassword);
    assert.equal(viewerLoginAfterUnlock.status, 200, 'Login must succeed immediately after Admin unlock');
    const viewerToken = viewerLoginAfterUnlock.json.sessionToken as string;

    // Expired temporary lockout allows valid login automatically
    await db.execute(
      "UPDATE users SET failed_login_count = 3, locked_until = ? WHERE username = 'viewer_c1'",
      [new Date(Date.now() - 60_000).toISOString()]
    );
    const viewerLoginAfterExpiry = await login(port, 'viewer_c1', viewerPassword);
    assert.equal(viewerLoginAfterExpiry.status, 200, 'Login must succeed after temporary lockout expires');

    // ---------------------------------------------------------
    // 5. DEF-07: Server-side idle & absolute session timeout + revocation
    // ---------------------------------------------------------
    // Initial TTL matches 60m policy (not 7 days!)
    const initialTtlMinutes = (new Date(adminLogin.json.expiresAt).getTime() - Date.now()) / 60_000;
    assert.ok(initialTtlMinutes > 55 && initialTtlMinutes <= 61, `Expected ~60m idle TTL, got ${initialTtlMinutes}`);

    const idleTestLogin = await login(port, 'viewer_c1', viewerPassword);
    assert.equal(idleTestLogin.status, 200);
    const idleToken = idleTestLogin.json.sessionToken as string;
    const idleHash = hashSessionToken(idleToken);

    // Simulate idle timeout expired
    await db.execute(
      'UPDATE user_sessions SET last_seen_at = ?, expires_at = ? WHERE session_token_hash = ?',
      [new Date(Date.now() - 120 * 60_000).toISOString(), new Date(Date.now() - 60 * 60_000).toISOString(), idleHash]
    );
    const expiredRes = await httpRequest(port, 'GET', '/api/assets', { token: idleToken });
    assert.equal(expiredRes.status, 401, 'Idle-expired session must be rejected with 401');

    // Simulate absolute lifetime expired even with recent last_seen_at
    const absTestLogin = await login(port, 'viewer_c1', viewerPassword);
    const absToken = absTestLogin.json.sessionToken as string;
    const absHash = hashSessionToken(absToken);
    await db.execute(
      'UPDATE user_sessions SET last_seen_at = ?, expires_at = ?, absolute_expires_at = ? WHERE session_token_hash = ?',
      [
        new Date().toISOString(),
        new Date(Date.now() + 60 * 60_000).toISOString(),
        new Date(Date.now() - 10_000).toISOString(),
        absHash,
      ]
    );
    const absExpiredRes = await httpRequest(port, 'GET', '/api/assets', { token: absToken });
    assert.equal(absExpiredRes.status, 401, 'Absolute-expired session must be rejected with 401');

    // Admin revoke session by numeric ID immediately blocks token
    const revTestLogin = await login(port, 'viewer_c1', viewerPassword);
    const revToken = revTestLogin.json.sessionToken as string;
    const revRow = await db.queryOne<{ id: number }>('SELECT id FROM user_sessions WHERE session_token_hash = ?', [hashSessionToken(revToken)]);
    const revokeRes = await httpRequest(port, 'POST', `/api/admin/sessions/${revRow!.id}/revoke`, { token: adminToken });
    assert.equal(revokeRes.status, 200);
    const afterRevokeRes = await httpRequest(port, 'GET', '/api/assets', { token: revToken });
    assert.equal(afterRevokeRes.status, 401, 'Revoked session must return 401 immediately');

    // ---------------------------------------------------------
    // 6. DEF-10 & DEF-11: Password policy & Admin/company assignment safety
    // ---------------------------------------------------------
    // Creating Administrator with non-null company_id MUST be rejected (400)
    const badAdminCompany = await httpRequest(port, 'POST', '/api/master/users', {
      token: adminToken,
      body: {
        username: 'bad_company_admin',
        display_name: 'Bad Admin',
        role_code: 'Administrator',
        company_id: 1,
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(badAdminCompany.status, 400, 'Administrator with company_id must be rejected');

    // Creating Administrator with company_id: null succeeds
    const goodAdmin = await httpRequest(port, 'POST', '/api/master/users', {
      token: adminToken,
      body: {
        username: 'global_admin_2',
        display_name: 'Second Global Admin',
        role_code: 'Administrator',
        company_id: null,
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(goodAdmin.status, 201);
    assert.equal(goodAdmin.json.company_id, null);

    // Creating AssetManager with null company_id rejected (400)
    const badNonAdmin = await httpRequest(port, 'POST', '/api/master/users', {
      token: adminToken,
      body: {
        username: 'orphan_mgr',
        display_name: 'Orphan Mgr',
        role_code: 'AssetManager',
        company_id: null,
        password: 'StrongPassword!2026',
      },
    });
    assert.equal(badNonAdmin.status, 400, 'Non-Admin without company_id must be rejected');

    // Password policy enforced on POST (missing special char rejected)
    const weakPost = await httpRequest(port, 'POST', '/api/master/users', {
      token: adminToken,
      body: {
        username: 'weak_user',
        display_name: 'Weak User',
        role_code: 'Viewer',
        company_id: 1,
        password: 'LongPasswordWithoutSpecial123',
      },
    });
    assert.equal(weakPost.status, 400, 'POST /api/master/users must enforce require_special_char');

    // Password policy enforced on PUT /api/master/users/:id
    const weakPut = await httpRequest(port, 'PUT', `/api/master/users/${viewerDbAfterLock.id}`, {
      token: adminToken,
      body: { password: 'short' },
    });
    assert.equal(weakPut.status, 400, 'PUT /api/master/users/:id must reject weak password');

    // Omitting password on PUT preserves existing password hash
    const hashBeforePut = (await db.queryOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [viewerDbAfterLock.id]))!.password_hash;
    const noPwdPut = await httpRequest(port, 'PUT', `/api/master/users/${viewerDbAfterLock.id}`, {
      token: adminToken,
      body: { display_name: 'Read Only Viewer Updated' },
    });
    assert.equal(noPwdPut.status, 200);
    const hashAfterPut = (await db.queryOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [viewerDbAfterLock.id]))!.password_hash;
    assert.equal(hashAfterPut, hashBeforePut, 'Omitting password on PUT must preserve existing password_hash');

    // Admin cannot demote themselves
    const selfDemote = await httpRequest(port, 'PUT', '/api/master/users/1', {
      token: adminToken,
      body: { role_code: 'Viewer', company_id: 1 },
    });
    assert.equal(selfDemote.status, 400, 'Admin must not be able to demote self via user edit');

    // Non-admin cannot modify users or escalate role (403)
    const viewerEscalate = await httpRequest(port, 'PUT', `/api/master/users/${viewerDbAfterLock.id}`, {
      token: viewerToken,
      body: { role_code: 'Administrator', company_id: null },
    });
    assert.equal(viewerEscalate.status, 403, 'Non-admin cannot escalate role via PUT /api/master/users/:id');

    // Self-service password change enforces policy and revokes OTHER sessions
    const sessA = (await login(port, 'viewer_c1', viewerPassword)).json.sessionToken as string;
    const sessB = (await login(port, 'viewer_c1', viewerPassword)).json.sessionToken as string;
    const weakSelfChange = await httpRequest(port, 'POST', '/api/auth/change-password', {
      token: sessA,
      body: { current_password: viewerPassword, new_password: 'NoSpecialChar12345' },
    });
    assert.equal(weakSelfChange.status, 400);

    const newViewerPassword = `Rotated!Viewer#${crypto.randomBytes(4).toString('hex')}`;
    const goodSelfChange = await httpRequest(port, 'POST', '/api/auth/change-password', {
      token: sessA,
      body: { current_password: viewerPassword, new_password: newViewerPassword },
    });
    assert.equal(goodSelfChange.status, 200);
    // Session B must be invalidated, Session A remains valid
    assert.equal((await httpRequest(port, 'GET', '/api/assets', { token: sessB })).status, 401);
    assert.equal((await httpRequest(port, 'GET', '/api/assets', { token: sessA })).status, 200);

    // Non-LOCAL directory account creation does not fail local password complexity
    const adUserRes = await httpRequest(port, 'POST', '/api/master/users', {
      token: adminToken,
      body: {
        username: 'ad_directory_user',
        display_name: 'AD User',
        role_code: 'Viewer',
        company_id: 1,
        auth_provider: 'ACTIVE_DIRECTORY',
      },
    });
    assert.equal(adUserRes.status, 201);

    // ---------------------------------------------------------
    // 7. DEF-09: ITAM / EAM / Finance / Viewer / Document / Report / Tenant Isolation
    // ---------------------------------------------------------
    const itamToken = (await login(port, 'itam_only', itamPassword)).json.sessionToken as string;
    const eamToken = (await login(port, 'eam_only', eamPassword)).json.sessionToken as string;
    const finToken = (await login(port, 'fin_c1', financePassword)).json.sessionToken as string;
    const empToken = (await login(port, 'emp_portal', empPassword)).json.sessionToken as string;

    // ITAM-only user: ITAM allowed (200), EAM blocked (403)
    assert.equal((await httpRequest(port, 'GET', '/api/itam/hardware', { token: itamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/itam/software', { token: itamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/eam/assets', { token: itamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/eam/work-orders', { token: itamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/eam/spare-parts', { token: itamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/eam/meters', { token: itamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/501/download', { token: itamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/502/download', { token: itamToken })).status, 403, 'ITAM-only user must NOT download EAM asset document');
    assert.equal((await httpRequest(port, 'GET', '/api/reports/export.csv?type=po&asset_domain=ITAM', { token: itamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/reports/export.csv?type=po&asset_domain=EAM', { token: itamToken })).status, 403, 'ITAM-only user must NOT export EAM domain report');

    // EAM-only user: EAM allowed (200), ITAM blocked (403)
    assert.equal((await httpRequest(port, 'GET', '/api/eam/assets', { token: eamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/eam/work-orders', { token: eamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/itam/hardware', { token: eamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/itam/software', { token: eamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/itam/incidents', { token: eamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/502/download', { token: eamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/501/download', { token: eamToken })).status, 403, 'EAM-only user must NOT download ITAM asset document');
    assert.equal((await httpRequest(port, 'GET', '/api/reports/export.csv?type=po&asset_domain=EAM', { token: eamToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/reports/export.csv?type=po&asset_domain=ITAM', { token: eamToken })).status, 403, 'EAM-only user must NOT export ITAM domain report');

    // Finance user: blocked from ITAM & EAM operational endpoints, allowed on financials & PO reports
    assert.equal((await httpRequest(port, 'GET', '/api/itam/hardware', { token: finToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/eam/work-orders', { token: finToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/reports/po', { token: finToken })).status, 200);

    // Viewer blocked on mutations
    assert.equal(
      (await httpRequest(port, 'POST', '/api/eam/work-orders', { token: sessA, body: { asset_id: 1002, title: 'Unauthorized WO' } })).status,
      403
    );

    // Portal-only employee: can download own assigned asset doc (501), blocked from unassigned EAM doc (502) and cross-company doc (503)
    assert.equal((await httpRequest(port, 'GET', '/api/documents/501/download', { token: empToken })).status, 200);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/502/download', { token: empToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/503/download', { token: empToken })).status, 403);

    // Cross-company direct API isolation
    assert.equal((await httpRequest(port, 'GET', '/api/assets?company_id=2', { token: itamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/itam/hardware?company_id=2', { token: itamToken })).status, 403);
    assert.equal((await httpRequest(port, 'GET', '/api/documents/503/download', { token: itamToken })).status, 403);

    // ---------------------------------------------------------
    // 8. DEF-12: Rate limiting enforcement (429 + Retry-After)
    // ---------------------------------------------------------
    // Build a fresh app instance with tight login limit (5/window) to verify 429 cleanly
    const prevAcctMax = process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX;
    process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX = '5';
    resetRateLimitersForTests();
    const rlApp = createApp();
    const rlServer = await new Promise<http.Server>((resolve) => {
      const s = rlApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const rlPort = (rlServer.address() as any).port;
    try {
      let saw429 = false;
      for (let i = 0; i < 7; i++) {
        // Attempt spoofed X-Forwarded-For to confirm account-keyed limiter still trips
        const r = await login(rlPort, 'nonexistent_rl_probe', 'BadPass!1234', {
          'X-Forwarded-For': `203.0.113.${i + 10}`,
        });
        if (r.status === 429) {
          saw429 = true;
          assert.ok(r.headers['retry-after'], '429 response must include Retry-After header');
          break;
        }
      }
      assert.equal(saw429, true, 'Login rate limiter must return HTTP 429 after exceeding account threshold');
    } finally {
      await new Promise<void>((resolve) => rlServer.close(() => resolve()));
      process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX = prevAcctMax;
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    if (prevAdminEnv === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = prevAdminEnv;
    if (prevDevDisposable === undefined) delete process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL;
    else process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = prevDevDisposable;
    if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
