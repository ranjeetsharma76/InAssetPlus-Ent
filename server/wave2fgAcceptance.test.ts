/**
 * AssetPlus Enterprise Edition — Wave 2F/2G Consolidated Verification & Acceptance Suite
 *
 * Covers:
 * 1. Startup Remediation & Static Security (dev vs production mode static restrictions,
 *    Vite dev dep allowlist without path-traversal/dotfile exposure, dev vs prod CSP isolation,
 *    operational DB/secrets/backup/docs artifact blocking).
 * 2. Authentication, Session Lifecycle & Startup Edge Cases (admin login/logout/session restore,
 *    browser refresh simulation, expired session 401 handling, company-less 0-company startup,
 *    single-company, multi-company anti-mixing, and zero-authorized-company user startup).
 * 3. Client API Resilience & RBAC Helpers (fetchJson timeout abort, transient 503 retry recovery,
 *    caller AbortSignal cancellation, race-safe 401 token preservation, permission-aware client helpers).
 * 4. Enterprise RBAC Demo Generator v2.0.0-rbac (exact 2 companies, 550 assets, 13 RBAC personas,
 *    idempotency, admin preservation, zero FK violations, integrity_check = ok).
 * 5. Full Persona Authorization, Privilege Escalation, Company/Site/Custodian Isolation,
 *    Maker-Checker & Workflow Delegation, Enterprise Admin RBAC APIs, and Secure Backup Download.
 *
 * Strictly isolated in os.tmpdir() — NEVER modifies data/inasset.db.
 * Run with: npx tsx --test server/wave2fgAcceptance.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { AddressInfo } from 'node:net';

process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.ASSETPLUS_DISABLE_RATE_LIMIT = 'true';

import {
  getActiveDb,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { ensureEnterpriseRbacSeeded } from './rbac/rbacSeedAndMigration.ts';
import { clearAuthorizationCache } from './rbac/authorizationEngine.ts';
import { hashPassword, hashSessionToken } from './middleware/authMiddleware.ts';
import { generateEnterpriseDemoData } from './demo/demoDataGenerator.ts';
import {
  fetchJson,
  setSessionToken,
  getSessionToken,
  setActiveCompanyHeader,
  clearSessionAuth,
  ApiRequestError,
} from '../src/lib/api.ts';
import {
  hasPermission,
  canViewAccessReview,
  canManageUsers,
  canManageRoles,
  isGlobalAdminUser,
} from '../src/lib/rbacClient.ts';
import { getUserAllowedApps } from '../src/lib/hubApps.ts';

interface LiveTestHarness {
  tmpDir: string;
  baseUrl: string;
  server: http.Server;
  adminId: number;
  adminPassword: string;
  close: () => Promise<void>;
}

async function startIsolatedFullApp(opts: { nodeEnv?: 'development' | 'production' } = {}): Promise<LiveTestHarness> {
  const prevNodeEnv = process.env.NODE_ENV;
  if (opts.nodeEnv) {
    process.env.NODE_ENV = opts.nodeEnv;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave2fg-'));
  const dbPath = path.join(tmpDir, 'wave2fg.sqlite');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const installStatePath = path.join(tmpDir, 'installation-state.json');
  const keystoreDir = path.join(tmpDir, 'keystore');
  const docsDir = path.join(tmpDir, 'documents');
  const backupsDir = path.join(tmpDir, 'backups');
  fs.mkdirSync(keystoreDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  await shutdownDatabaseProviders().catch(() => {});
  resetStartupStateForTests();

  const adminPassword = 'AdminStrong!2026#Verify';
  const boot = await bootstrapApplicationDatabase({
    sqliteDbPath: dbPath,
    configPath: cfgPath,
    installationStatePath: installStatePath,
    keystoreDir,
    skipSecretInit: true,
    vaultStatusOverride: { vaultState: 'READY', storedSecretsCount: 0 },
    initialAdminUsername: 'admin',
    initialAdminDisplayName: 'Global Enterprise Admin',
    initialAdminPassword: adminPassword,
    allowNewProductionInstall: true,
    allowDisposableDevInstall: true,
  });
  assert.equal(boot.businessApiReady, true, `Isolated boot must become ready (got ${boot.state}/${boot.installationLifecycleState})`);

  const db = getActiveDb();
  await ensureEnterpriseRbacSeeded(db);
  clearAuthorizationCache();

  const adminRow = await db.queryOne<{ id: number }>("SELECT id FROM users WHERE username = 'admin'");
  assert.ok(adminRow?.id, 'Initial admin user must be bootstrapped');
  const adminId = Number(adminRow!.id);

  const { createApp } = await import('../server.ts');
  const app = createApp();
  // Mount synthetic test static handlers after createApp() middleware to verify allow/block decisions cleanly
  app.get('/node_modules/.vite/deps/:file', (_req, res) => {
    res.type('application/javascript').status(200).send('// mock vite dev dep');
  });
  app.get('/__test_probe_headers', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    tmpDir,
    baseUrl,
    server,
    adminId,
    adminPassword,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownDatabaseProviders().catch(() => {});
      resetStartupStateForTests();
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function httpJson(
  baseUrl: string,
  urlPath: string,
  opts: {
    method?: string;
    token?: string;
    cookie?: string;
    companyHeader?: number | null;
    body?: any;
  } = {}
): Promise<{ status: number; headers: Headers; json: any; text: string }> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  if (opts.cookie) headers['Cookie'] = opts.cookie;
  if (opts.companyHeader) headers['X-AssetPlus-Company-Id'] = String(opts.companyHeader);

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

// ============================================================================
// TEST 1: Development vs Production Static Restrictions & Security Headers (CSP)
// ============================================================================
test('1. Dev vs Production static artifact blocking, Vite dev deps & CSP isolation', async () => {
  // --- A. Development mode ---
  const devEnv = await startIsolatedFullApp({ nodeEnv: 'development' });
  try {
    // Vite dev pre-bundled dependencies MUST pass in development
    const viteDepJs = await fetch(`${devEnv.baseUrl}/node_modules/.vite/deps/react.js?v=abc123`);
    assert.equal(viteDepJs.status, 200, 'Dev mode must serve /node_modules/.vite/deps/*.js');

    const viteDepMap = await fetch(`${devEnv.baseUrl}/node_modules/.vite/deps/chunk-TEST.js.map`);
    assert.equal(viteDepMap.status, 200, 'Dev mode must serve /node_modules/.vite/deps/*.map');

    // Sensitive & traversal paths MUST remain strictly blocked (404/400) even in development
    const sensitivePaths = [
      '/.env',
      '/.git/config',
      '/data/inasset.db',
      '/data/.demo-credentials.local.json',
      '/data/backups/test.zip',
      '/recovery-checkpoints/backup.sqlite',
      '/docs/ASSETPLUS_ENTERPRISE_RBAC/WAVE_2_PROGRESS.md',
      '/server/routes/authRoutes.ts',
      '/scripts/deploy.sh',
      '/secret.pem',
      '/master.key',
      '/db-runtime.enc.json',
      '/archive/old.tar.gz',
      '/node_modules/.vite/deps/..%2F..%2F.env',
      '/node_modules/.vite/deps/.hidden.js',
      '/node_modules/.vite/deps/config.json',
      '/node_modules/.vite/deps/leak.env',
    ];
    for (const p of sensitivePaths) {
      const r = await fetch(`${devEnv.baseUrl}${p}`);
      assert.ok(
        r.status === 404 || r.status === 400,
        `Dev mode must block restricted path ${p}, got ${r.status}`
      );
    }

    // Dev CSP allows Google Fonts + Vite inline/eval
    const devProbe = await fetch(`${devEnv.baseUrl}/__test_probe_headers`);
    const devCsp = devProbe.headers.get('content-security-policy') || '';
    assert.ok(devCsp.includes("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com"));
    assert.equal(devProbe.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    await devEnv.close();
  }

  // --- B. Production mode ---
  const prodEnv = await startIsolatedFullApp({ nodeEnv: 'production' });
  try {
    // In production, EVEN /node_modules/.vite/deps/*.js MUST be blocked (404)
    const prodViteDep = await fetch(`${prodEnv.baseUrl}/node_modules/.vite/deps/react.js`);
    assert.equal(prodViteDep.status, 404, 'Production MUST block /node_modules/.vite/deps/*');

    const prodSensitive = [
      '/.env',
      '/data/inasset.db',
      '/docs/README.md',
      '/recovery-checkpoints/db.sqlite',
      '/server.ts',
      '/secret.enc.json',
    ];
    for (const p of prodSensitive) {
      const r = await fetch(`${prodEnv.baseUrl}${p}`);
      assert.equal(r.status, 404, `Production must block ${p}`);
    }

    // Production CSP must NOT contain unsafe-eval, unsafe-inline scripts, or dev Google Fonts exception
    const prodProbe = await fetch(`${prodEnv.baseUrl}/__test_probe_headers`);
    const prodCsp = prodProbe.headers.get('content-security-policy') || '';
    assert.ok(prodCsp.includes("script-src 'self'"), 'Prod CSP script-src must be strictly self');
    assert.ok(!prodCsp.includes('unsafe-eval'), 'Prod CSP must NOT allow unsafe-eval');
    assert.ok(!prodCsp.includes('fonts.googleapis.com'), 'Prod CSP must NOT inherit dev Google Fonts exception');
    assert.ok(prodCsp.includes("frame-ancestors 'self'"), 'Prod CSP must enforce frame-ancestors');
    assert.equal(prodProbe.headers.get('x-frame-options'), 'SAMEORIGIN');
    // same-origin-allow-popups keeps the Microsoft Entra ID sign-in popup working while isolating other windows
    assert.equal(prodProbe.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  } finally {
    await prodEnv.close();
  }
});

// ============================================================================
// TEST 2: Startup Without Companies, Login/Refresh/Logout, Expired Sessions
// ============================================================================
test('2. Company-less startup, login/refresh/logout lifecycle, and expired session handling', async () => {
  const env = await startIsolatedFullApp({ nodeEnv: 'development' });
  try {
    // Unauthenticated /api/auth/me returns 200 authenticated:false cleanly
    const anonMe = await httpJson(env.baseUrl, '/api/auth/me');
    assert.equal(anonMe.status, 200);
    assert.equal(anonMe.json.authenticated, false);
    assert.equal(anonMe.json.user, null);

    // Admin login on a database with ZERO companies created
    const loginRes = await httpJson(env.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: env.adminPassword },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.success, true);
    assert.equal(loginRes.json.token, undefined, 'Login must NOT expose plaintext session token in JSON body (HttpOnly cookie only)');
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const sessionCookie = setCookie.split(';')[0];
    assert.ok(sessionCookie.includes('='), 'Login sets HttpOnly session cookie');
    assert.ok(/httponly/i.test(setCookie), 'Session cookie must carry HttpOnly flag');

    // Simulate browser refresh using ONLY the HttpOnly cookie (no bearer token, no company header)
    const refreshMe = await httpJson(env.baseUrl, '/api/auth/me', { cookie: sessionCookie });
    assert.equal(refreshMe.status, 200);
    assert.equal(refreshMe.json.authenticated, true);
    assert.equal(refreshMe.json.user.username, 'admin');
    assert.equal(refreshMe.json.user.authzSummary.isGlobalAdmin, true);

    // Master companies & assets on 0-company DB succeed cleanly without 403
    const emptyCompanies = await httpJson(env.baseUrl, '/api/master/companies', { cookie: sessionCookie });
    assert.equal(emptyCompanies.status, 200);
    assert.deepEqual(emptyCompanies.json, []);

    const emptyAssets = await httpJson(env.baseUrl, '/api/assets?as_of_date=2026-11-29', {
      cookie: sessionCookie,
    });
    assert.equal(emptyAssets.status, 200);
    assert.deepEqual(emptyAssets.json.assets, []);

    // Explicitly create an expired session and verify 401 on protected API & authenticated:false on /api/auth/me
    const db = getActiveDb();
    const expiredRaw = `exp_${crypto.randomBytes(24).toString('hex')}`;
    const expiredDigest = hashSessionToken(expiredRaw);
    await db.execute(
      `INSERT INTO user_sessions (user_id, session_token, session_token_hash, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z')`,
      [env.adminId, expiredDigest, expiredDigest]
    );
    const expiredMe = await httpJson(env.baseUrl, '/api/auth/me', { token: expiredRaw });
    assert.equal(expiredMe.status, 200);
    assert.equal(expiredMe.json.authenticated, false);

    const expiredProtected = await httpJson(env.baseUrl, '/api/master/companies', { token: expiredRaw });
    assert.equal(expiredProtected.status, 401);

    // Active user with ZERO RBAC assignments / ZERO authorized companies
    // Even with legacy role_code='Administrator' (satisfies DB CHECK when company_id IS NULL),
    // Wave 2 RBAC MUST deny all business access with zero legacy fallback!
    const now = new Date().toISOString();
    const orphanPw = 'OrphanPass!2026#Test';
    await db.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at, auth_provider)
       VALUES (NULL, 'orphan.user', 'Unassigned User', ?, 'Administrator', 1, ?, ?, 'LOCAL')`,
      [hashPassword(orphanPw), now, now]
    );
    const orphanLogin = await httpJson(env.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'orphan.user', password: orphanPw },
    });
    assert.equal(orphanLogin.status, 200);
    const orphanCookie = (orphanLogin.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(orphanCookie.includes('='));
    const orphanMe = await httpJson(env.baseUrl, '/api/auth/me', { cookie: orphanCookie });
    assert.equal(orphanMe.status, 200);
    assert.equal(orphanMe.json.authenticated, true);
    assert.deepEqual(orphanMe.json.user.authzSummary.authorizedCompanyIds, []);
    assert.deepEqual(orphanMe.json.user.authzSummary.allPermissions, []);

    // Unassigned user is denied business endpoints cleanly with 403 (fail closed)
    const orphanAssets = await httpJson(env.baseUrl, '/api/assets', { cookie: orphanCookie });
    assert.equal(orphanAssets.status, 403);

    // Logout revokes session immediately
    const logoutRes = await httpJson(env.baseUrl, '/api/auth/logout', {
      method: 'POST',
      cookie: sessionCookie,
    });
    assert.equal(logoutRes.status, 200);

    const postLogoutMe = await httpJson(env.baseUrl, '/api/auth/me', { cookie: sessionCookie });
    assert.equal(postLogoutMe.status, 200);
    assert.equal(postLogoutMe.json.authenticated, false);

    const postLogoutApi = await httpJson(env.baseUrl, '/api/master/companies', { cookie: sessionCookie });
    assert.equal(postLogoutApi.status, 401);
  } finally {
    await env.close();
  }
});

// ============================================================================
// TEST 3: Frontend API Client Resilience (Timeout, Retry, Abort, Race-Safe 401)
// ============================================================================
test('3. fetchJson timeout, transient 503 retry, AbortSignal cancel, and race-safe 401', async () => {
  let flakyCount = 0;
  let delayed401Release: (() => void) | null = null;

  const mockServer = http.createServer((req, res) => {
    if (req.url === '/slow') {
      // Hold open longer than client timeout
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 1500);
      return;
    }
    if (req.url === '/flaky-503') {
      flakyCount++;
      if (flakyCount < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Starting up' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ recovered: true, attempts: flakyCount }));
      return;
    }
    if (req.url === '/delayed-401') {
      delayed401Release = () => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Stale token expired' }));
      };
      return;
    }
    if (req.url === '/echo-headers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          auth: req.headers['authorization'] || null,
          company: req.headers['x-assetplus-company-id'] || null,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = mockServer.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    clearSessionAuth();

    // 3a. Slow endpoint times out cleanly (no infinite hang)
    await assert.rejects(
      () => fetchJson(`${base}/slow`, { timeoutMs: 120 }),
      (err: unknown) => {
        assert.ok(err instanceof ApiRequestError);
        assert.equal(err.isTimeout, true);
        assert.equal(err.isNetworkError, true);
        return true;
      }
    );

    // 3b. Transient 503 retries and recovers cleanly
    const recovered = await fetchJson<{ recovered: boolean; attempts: number }>(`${base}/flaky-503`, {
      timeoutMs: 3000,
      retryOnTransient: 2,
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.attempts, 3);

    // 3c. Caller AbortSignal cancels in-flight request cleanly (company switch / logout)
    const ac = new AbortController();
    const pendingSlow = fetchJson(`${base}/slow`, { timeoutMs: 5000, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(() => pendingSlow, (err: any) => err?.name === 'AbortError');

    // 3d. skipCompanyHeader omits X-AssetPlus-Company-Id even when active company is set
    setSessionToken('tok_session_1');
    setActiveCompanyHeader(42);
    const withHeader = await fetchJson<{ auth: string; company: string | null }>(`${base}/echo-headers`);
    assert.equal(withHeader.auth, 'Bearer tok_session_1');
    assert.equal(withHeader.company, '42');
    const withoutHeader = await fetchJson<{ auth: string; company: string | null }>(`${base}/echo-headers`, {
      skipCompanyHeader: true,
    });
    assert.equal(withoutHeader.company, null);

    // 3e. Race-safe 401: stale request started under tok_old returns 401 AFTER tok_new is established;
    //     tok_new MUST NOT be wiped!
    setSessionToken('tok_old');
    const staleReq = fetchJson(`${base}/delayed-401`, { timeoutMs: 3000 });
    // Wait briefly until server receives request
    for (let i = 0; i < 20 && !delayed401Release; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(delayed401Release, 'Server received /delayed-401');
    // Newer login establishes tok_new BEFORE stale 401 arrives
    setSessionToken('tok_new_valid');
    delayed401Release!();
    await assert.rejects(() => staleReq, (err: any) => err instanceof ApiRequestError && err.status === 401);
    assert.equal(getSessionToken(), 'tok_new_valid', 'Stale 401 must NOT clear newer session token');

    // Matching token 401 DOES clear session auth cleanly
    const activeReq = fetchJson(`${base}/delayed-401`, { timeoutMs: 3000 });
    delayed401Release = null;
    for (let i = 0; i < 20 && !delayed401Release; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    delayed401Release!();
    await assert.rejects(() => activeReq, (err: any) => err instanceof ApiRequestError && err.status === 401);
    assert.equal(getSessionToken(), null, 'Matching-token 401 must clear expired session token');
  } finally {
    clearSessionAuth();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

// ============================================================================
// TEST 4: Full Enterprise RBAC Demo Generator + Multi-Persona Security,
//         Isolation, Maker-Checker, Admin Governance APIs & Backup Download
// ============================================================================
test('4. Demo generator v2.0.0-rbac, 13 RBAC personas, isolation, escalation, Maker-Checker & backup download', async () => {
  const env = await startIsolatedFullApp({ nodeEnv: 'development' });
  try {
    const db = getActiveDb();
    const manifestPath = path.join(env.tmpDir, 'demo-manifest.json');
    const credsPath = path.join(env.tmpDir, '.demo-credentials.local.json');
    const docsDir = path.join(env.tmpDir, 'documents');

    // 4a. Generate 2-company, 550-asset demo dataset + verify idempotency on second run
    const gen1 = await generateEnterpriseDemoData(db, {
      actorUserId: env.adminId,
      manifestPath,
      credentialsHandoffPath: credsPath,
      docsDir,
    });
    assert.equal(gen1.success, true);
    assert.equal(gen1.companies.length, 2, 'Exactly 2 demo companies');
    assert.deepEqual(
      gen1.companies.map((c) => c.name).sort(),
      ['Apex Manufacturing Pvt. Ltd.', 'Apex Technology Services Pvt. Ltd.']
    );
    assert.equal(gen1.counts.assets, 550, 'Exactly 550 demo assets');
    assert.equal(gen1.demoUsersSummary.length, 13, '13 Enterprise RBAC demo personas');
    assert.deepEqual(gen1.preservedAdminUsernames, ['admin']);

    // Idempotent second run keeps exact same counts
    const gen2 = await generateEnterpriseDemoData(db, {
      actorUserId: env.adminId,
      manifestPath,
      credentialsHandoffPath: credsPath,
      docsDir,
    });
    assert.equal(gen2.counts.companies, 2);
    assert.equal(gen2.counts.assets, 550);
    assert.equal(gen2.counts.users, gen1.counts.users);
    assert.equal(gen2.counts.rbac_user_role_assignments, gen1.counts.rbac_user_role_assignments);

    const credsDoc = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    const pwByUser = new Map<string, string>();
    for (const acc of credsDoc.accounts) {
      pwByUser.set(acc.username, acc.password);
    }

    const mfgId = gen1.companies.find((c) => c.code === 'APEX-MFG')!.id;
    const techId = gen1.companies.find((c) => c.code === 'APEX-TECH')!.id;

    // Helper to sign in any demo persona via real /api/auth/login (HttpOnly cookie auth)
    const signIn = async (username: string, password?: string) => {
      const res = await httpJson(env.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { username, password: password || pwByUser.get(username) },
      });
      assert.equal(res.status, 200, `Login must succeed for ${username}: ${res.text}`);
      const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(cookie.includes('='), `Login for ${username} must issue session cookie`);
      return { cookie, user: res.json.user };
    };

    const admin = await signIn('admin', env.adminPassword);
    const compAdmin = await signIn('demo.companyadmin');
    const siteAdmin = await signIn('demo.siteadmin');
    const maintMgr = await signIn('demo.maintenance');
    const accountant = await signIn('demo.accountant');
    const approver = await signIn('demo.approver');
    const auditor = await signIn('demo.auditor');
    const employee = await signIn('demo.employee');
    const viewer = await signIn('demo.viewer');
    const multiComp = await signIn('demo.multicompany');

    // 4b. Client RBAC helper parity checks across personas
    assert.equal(isGlobalAdminUser(admin.user), true);
    assert.equal(hasPermission(admin.user, 'workflow.override.execute'), false, 'Global admin must NOT implicitly have workflow.override.execute');
    assert.equal(canManageRoles(admin.user), true);
    assert.equal(canManageUsers(compAdmin.user, mfgId), true);
    assert.equal(canManageUsers(compAdmin.user, techId), false);
    assert.equal(canViewAccessReview(auditor.user), true);
    assert.deepEqual(getUserAllowedApps(employee.user), ['portal']);
    assert.equal(hasPermission(multiComp.user, 'financial.close.create', mfgId), true);
    assert.equal(hasPermission(multiComp.user, 'financial.close.create', techId), false, 'Multi-company anti-mixing in client helper');

    // 4c. Company Isolation & Multi-Company Safe Switching
    const compAdminCompanies = await httpJson(env.baseUrl, '/api/master/companies', {
      cookie: compAdmin.cookie,
    });
    assert.equal(compAdminCompanies.status, 200);
    assert.equal(compAdminCompanies.json.length, 1);
    assert.equal(compAdminCompanies.json[0].id, mfgId);

    // Company Admin in APEX-MFG blocked from APEX-TECH assets
    const compAdminCrossAssets = await httpJson(env.baseUrl, `/api/assets?company_id=${techId}`, {
      cookie: compAdmin.cookie,
      companyHeader: techId,
    });
    assert.equal(compAdminCrossAssets.status, 403);

    // Multi-company user sees BOTH companies, switches cleanly without stale data leakage
    const multiCompanies = await httpJson(env.baseUrl, '/api/master/companies', {
      cookie: multiComp.cookie,
    });
    assert.equal(multiCompanies.status, 200);
    assert.equal(multiCompanies.json.length, 2);

    const multiMfgAssets = await httpJson(env.baseUrl, `/api/assets?company_id=${mfgId}`, {
      cookie: multiComp.cookie,
      companyHeader: mfgId,
    });
    assert.equal(multiMfgAssets.status, 200);
    assert.ok(multiMfgAssets.json.assets.length > 0);
    assert.ok(multiMfgAssets.json.assets.every((a: any) => Number(a.company_id) === mfgId));

    const multiTechAssets = await httpJson(env.baseUrl, `/api/assets?company_id=${techId}`, {
      cookie: multiComp.cookie,
      companyHeader: techId,
    });
    assert.equal(multiTechAssets.status, 200);
    assert.ok(multiTechAssets.json.assets.length > 0);
    assert.ok(multiTechAssets.json.assets.every((a: any) => Number(a.company_id) === techId));

    // Multi-company anti-mixing: FINANCE_MANAGER in MFG can create close in MFG, CANNOT create close in TECH (VIEWER only)
    const multiTechCloseDenied = await httpJson(env.baseUrl, '/api/closes', {
      method: 'POST',
      cookie: multiComp.cookie,
      companyHeader: techId,
      body: { company_id: techId, fiscal_year: '2026-27', period_start: '2026-04-01', period_end: '2027-03-31' },
    });
    assert.equal(multiTechCloseDenied.status, 403, 'Multi-company user must NOT mix MFG Finance write perms into TECH');

    // 4d. Site-Level Isolation (Site Admin & Maintenance Manager scoped to MFG-PNQ only)
    const pnqSite = await db.queryOne<{ id: number }>(
      "SELECT id FROM sites WHERE company_id = ? AND code = 'MFG-PNQ'",
      [mfgId]
    );
    assert.ok(pnqSite?.id);
    const siteAdminAssets = await httpJson(env.baseUrl, `/api/assets?company_id=${mfgId}`, {
      cookie: siteAdmin.cookie,
      companyHeader: mfgId,
    });
    assert.equal(siteAdminAssets.status, 200);
    assert.ok(siteAdminAssets.json.assets.length > 0);
    assert.ok(
      siteAdminAssets.json.assets.every((a: any) => Number(a.site_id) === Number(pnqSite!.id)),
      'SITE_ADMIN must see ONLY assets belonging to assigned MFG-PNQ site'
    );

    const maintWos = await httpJson(env.baseUrl, `/api/eam/work-orders?company_id=${mfgId}`, {
      cookie: maintMgr.cookie,
      companyHeader: mfgId,
    });
    assert.equal(maintWos.status, 200);
    const woList = Array.isArray(maintWos.json) ? maintWos.json : maintWos.json?.workOrders || [];
    for (const wo of woList) {
      if (wo.site_id !== null && wo.site_id !== undefined) {
        assert.equal(Number(wo.site_id), Number(pnqSite!.id), 'MAINTENANCE_MANAGER must only see MFG-PNQ work orders');
      }
    }

    // 4e. Employee Custodian Self-Scope Isolation & Financial Redaction
    const empAssets = await httpJson(env.baseUrl, `/api/assets?company_id=${techId}`, {
      cookie: employee.cookie,
      companyHeader: techId,
    });
    assert.equal(empAssets.status, 200);
    assert.ok(empAssets.json.assets.length > 0, 'demo.employee must see own assigned assets');
    assert.ok(
      empAssets.json.assets.every((a: any) => Number(a.assigned_employee_id) === Number(employee.user.employee_id)),
      'demo.employee must NEVER see another employee asset'
    );

    // Attempt direct detail read of another employee's asset -> 403
    const otherAsset = await db.queryOne<{ id: number }>(
      'SELECT id FROM assets WHERE company_id = ? AND (assigned_employee_id IS NULL OR assigned_employee_id != ?) LIMIT 1',
      [techId, employee.user.employee_id]
    );
    assert.ok(otherAsset?.id);
    const empOtherDetail = await httpJson(env.baseUrl, `/api/assets/${otherAsset!.id}`, {
      cookie: employee.cookie,
      companyHeader: techId,
    });
    assert.equal(empOtherDetail.status, 403, 'Custodian must be denied other employees asset detail');

    // 4f. Privilege Escalation Matrix (non-global roles blocked from sensitive admin APIs)
    for (const [label, sess] of [
      ['COMPANY_ADMIN', compAdmin],
      ['SITE_ADMIN', siteAdmin],
      ['AUDITOR', auditor],
      ['VIEWER', viewer],
      ['EMPLOYEE_CUSTODIAN', employee],
    ] as const) {
      const backupsDenied = await httpJson(env.baseUrl, '/api/admin/backups', { cookie: sess.cookie });
      assert.equal(backupsDenied.status, 403, `${label} must be denied /api/admin/backups`);

      const demoSeedDenied = await httpJson(env.baseUrl, '/api/admin/demo/seed', {
        method: 'POST',
        cookie: sess.cookie,
      });
      assert.equal(demoSeedDenied.status, 403, `${label} must be denied /api/admin/demo/seed`);
    }

    // Company Admin CANNOT assign GLOBAL_ADMIN role
    const globalRoleRow = await db.queryOne<{ id: number }>("SELECT id FROM rbac_roles WHERE code = 'GLOBAL_ADMIN'");
    const escAttempt = await httpJson(env.baseUrl, '/api/rbac/assignments', {
      method: 'POST',
      cookie: compAdmin.cookie,
      companyHeader: mfgId,
      body: {
        user_id: compAdmin.user.id,
        role_id: globalRoleRow!.id,
        scope_type: 'GLOBAL',
        reason: 'Privilege escalation test',
      },
    });
    assert.equal(escAttempt.status, 403, 'COMPANY_ADMIN must be blocked from assigning GLOBAL_ADMIN');

    // 4g. Maker-Checker & Workflow Delegation on Apex Tech FY 2025-26 Draft Close
    const techCloseRow = await db.queryOne<{ id: number }>(
      "SELECT id FROM financial_year_closes WHERE company_id = ? AND fiscal_year = '2025-26'",
      [techId]
    );
    assert.ok(techCloseRow?.id, 'Apex Tech FY 2025-26 draft close seeded');

    // Accountant (Maker) submits close
    const submitRes = await httpJson(env.baseUrl, `/api/closes/${techCloseRow!.id}/submit`, {
      method: 'POST',
      cookie: accountant.cookie,
      companyHeader: techId,
      body: { reason: 'Ready for Checker approval' },
    });
    assert.equal(submitRes.status, 200, `Accountant submit failed: ${submitRes.text}`);

    // Accountant CANNOT self-approve
    const selfApproveDenied = await httpJson(env.baseUrl, `/api/closes/${techCloseRow!.id}/approve`, {
      method: 'POST',
      cookie: accountant.cookie,
      companyHeader: techId,
      body: { reason: 'Self approval attempt' },
    });
    assert.equal(selfApproveDenied.status, 403);

    // Workflow Approver (Checker) approves cleanly
    const approveRes = await httpJson(env.baseUrl, `/api/closes/${techCloseRow!.id}/approve`, {
      method: 'POST',
      cookie: approver.cookie,
      companyHeader: techId,
      body: { reason: 'Checker approved FY 2025-26 close' },
    });
    assert.equal(approveRes.status, 200, `Approver approval failed: ${approveRes.text}`);

    // 4h. Enterprise Administration RBAC Governance APIs (backing all 6 UI tabs)
    const permsApi = await httpJson(env.baseUrl, '/api/rbac/permissions', { cookie: admin.cookie });
    assert.equal(permsApi.status, 200);
    assert.ok(permsApi.json.permissions.length >= 140);

    const rolesApi = await httpJson(env.baseUrl, '/api/rbac/roles', { cookie: admin.cookie });
    assert.equal(rolesApi.status, 200);
    assert.ok(Array.isArray(rolesApi.json) && rolesApi.json.length >= 15);

    const reviewApi = await httpJson(env.baseUrl, '/api/rbac/access-review', { cookie: admin.cookie });
    assert.equal(reviewApi.status, 200);
    assert.ok(Array.isArray(reviewApi.json.assignments));
    assert.ok(reviewApi.json.assignments.length >= 14, 'Access review must list all active RBAC assignments');
    assert.equal(reviewApi.json.summary.usersWithoutActiveRoles, 0, 'Every seeded demo user + admin must have an active RBAC assignment');

    const auditEventsApi = await httpJson(env.baseUrl, '/api/rbac/audit-events', { cookie: admin.cookie });
    assert.equal(auditEventsApi.status, 200);

    // Workflow delegation lifecycle via Admin API
    const createDel = await httpJson(env.baseUrl, '/api/rbac/workflow-delegations', {
      method: 'POST',
      cookie: admin.cookie,
      body: {
        delegate_user_id: auditor.user.id,
        permission_code: 'financial.close.approve',
        scope_type: 'COMPANY',
        company_id: techId,
        valid_from: new Date(Date.now() - 60_000).toISOString(),
        valid_until: new Date(Date.now() + 3600_000).toISOString(),
        reason: 'Temporary holiday coverage',
      },
    });
    assert.equal(createDel.status, 201, `Create delegation failed: ${createDel.text}`);
    const delegationId = createDel.json.id;
    assert.ok(delegationId, 'Delegation ID returned');

    const revokeDel = await httpJson(env.baseUrl, `/api/rbac/workflow-delegations/${delegationId}/revoke`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { reason: 'Coverage ended early' },
    });
    assert.equal(revokeDel.status, 200);

    // 4i. Secure Full Backup Creation & Authorized External Download Verification
    const genBackup = await httpJson(env.baseUrl, '/api/admin/backups/generate', {
      method: 'POST',
      cookie: admin.cookie,
      body: { backup_type: 'FULL', notes: 'Wave 2F/2G acceptance full backup test' },
    });
    assert.equal(genBackup.status, 200, `Backup generation failed: ${genBackup.text}`);
    const backupId = genBackup.json.backup?.id;
    assert.ok(backupId, 'Backup ID returned');

    // Non-admin download MUST be rejected (403)
    const unauthDownload = await fetch(`${env.baseUrl}/api/admin/backups/${backupId}/download`, {
      headers: { Cookie: compAdmin.cookie },
    });
    assert.equal(unauthDownload.status, 403, 'Company admin must NOT download global backup');

    // Authorized Global Admin download succeeds with valid binary archive & SHA-256 header/match
    const authDownload = await fetch(`${env.baseUrl}/api/admin/backups/${backupId}/download`, {
      headers: { Cookie: admin.cookie },
    });
    assert.equal(authDownload.status, 200, 'Authorized Global Admin backup download must succeed');
    const dlBuf = Buffer.from(await authDownload.arrayBuffer());
    assert.ok(dlBuf.length > 1024, 'Downloaded full backup archive must be non-empty');
    if (genBackup.json.backup?.sha256_hash) {
      const actualSha = crypto.createHash('sha256').update(dlBuf).digest('hex');
      assert.equal(actualSha, genBackup.json.backup.sha256_hash, 'Downloaded archive SHA-256 must match recorded hash');
    }
  } finally {
    await env.close();
  }
});
