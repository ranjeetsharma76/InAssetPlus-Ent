import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.INASSET_SKIP_AUTO_START = 'true';

import {
  ENTERPRISE_PALETTES,
  buildThemeCssVariables,
  getEnterpriseChartPalette,
  validateSafeHexColor,
} from '../shared/enterpriseTheme.ts';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { getActiveDb, shutdownDatabaseProviders } from './database/providerRegistry.ts';
import {
  issueHostBootstrapCredential,
  resetProvisioningServiceForTests,
} from './provisioning/provisioningService.ts';
import {
  configureDefaultSecretManagementService,
  getSecretManagementService,
} from './secrets/secretManagementService.ts';
import {
  readInstallationState,
  writeInstallationStateAtomic,
} from './provisioning/installationLifecycle.ts';

interface HttpJsonResponse {
  status: number;
  json: any;
  text: string;
}

let cachedCreateApp: (() => any) | null = null;

async function startIsolatedServer(): Promise<{ port: number; close: () => Promise<void> }> {
  if (!cachedCreateApp) {
    const mod = await import('../server.ts');
    cachedCreateApp = mod.createApp;
  }
  const app = cachedCreateApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

async function httpJson(
  port: number,
  method: string,
  reqPath: string,
  opts?: { body?: any; headers?: Record<string, string> }
): Promise<HttpJsonResponse> {
  const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(opts?.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function compositeRgba(val: string, baseHex: string): string {
  if (val.startsWith('#')) return val;
  const m = val.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!m) return baseHex;
  const [br, bg, bb] = hexToRgb(baseHex);
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] !== undefined ? Number(m[4]) : 1;
  const cr = Math.round(r * a + br * (1 - a));
  const cg = Math.round(g * a + bg * (1 - a));
  const cb = Math.round(b * a + bb * (1 - a));
  return '#' + [cr, cg, cb].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex)
    .map((v) => v / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('Wave 3F.1: WCAG 2.2 AA contrast audit across all 8 palettes x Light/Dark/System (24 combinations) & CSS injection defense', () => {
  assert.equal(ENTERPRISE_PALETTES.length, 8);
  const expectedNames = [
    'Classic Enterprise',
    'Midnight Enterprise',
    'Sapphire & Ice',
    'Graphite & Emerald',
    'Oxford Blue & Copper',
    'Indigo & Lavender',
    'Ocean Blue & Turquoise',
    'Platinum & Cobalt',
  ];
  assert.deepEqual(
    ENTERPRISE_PALETTES.map((p) => p.name),
    expectedNames
  );

  // Verify all 24 palette/mode combinations resolve cleanly and all 224 contrast pairs meet WCAG 2.2 AA
  let combinationsChecked = 0;
  let pairsChecked = 0;
  for (const pal of ENTERPRISE_PALETTES) {
    for (const mode of ['light', 'dark', 'system'] as const) {
      const resolvedMode: 'light' | 'dark' = mode === 'dark' ? 'dark' : 'light';
      const vars = buildThemeCssVariables(pal.id, resolvedMode);
      assert.ok(vars['--ap-primary']);
      assert.ok(vars['--ap-canvas']);
      assert.ok(vars['--ap-surface']);
      const charts = getEnterpriseChartPalette(pal.id, resolvedMode);
      assert.ok(charts.length >= 6);
      combinationsChecked++;
    }

    for (const resolvedMode of ['light', 'dark'] as const) {
      const v = buildThemeCssVariables(pal.id, resolvedMode);
      const checks: Array<[string, string, string, number]> = [
        ['text on canvas', v['--ap-text'], v['--ap-canvas'], 4.5],
        ['text on surface', v['--ap-text'], v['--ap-surface'], 4.5],
        ['text-muted on surface', v['--ap-text-muted'], v['--ap-surface'], 4.5],
        ['primary-fg on primary', v['--ap-primary-fg'], v['--ap-primary'], 4.5],
        ['accent-fg on accent', v['--ap-accent-fg'], v['--ap-accent'], 4.5],
        ['sidebar-text on sidebar-bg', v['--ap-sidebar-text'], v['--ap-sidebar-bg'], 4.5],
        ['sidebar-muted on sidebar-bg', v['--ap-sidebar-muted'], v['--ap-sidebar-bg'], 4.5],
        ['sidebar-active-fg on sidebar-active', v['--ap-sidebar-active-fg'], v['--ap-sidebar-active'], 4.5],
        ['focus-ring on surface', v['--ap-focus-ring'], v['--ap-surface'], 3.0],
        ['primary on primary-soft', v['--ap-primary'], compositeRgba(v['--ap-primary-soft'], v['--ap-surface']), 4.5],
        ['success on success-soft', v['--ap-success'], compositeRgba(v['--ap-success-soft'], v['--ap-surface']), 4.5],
        ['warning on warning-soft', v['--ap-warning'], compositeRgba(v['--ap-warning-soft'], v['--ap-surface']), 4.5],
        ['danger on danger-soft', v['--ap-danger'], compositeRgba(v['--ap-danger-soft'], v['--ap-surface']), 4.5],
        ['info on info-soft', v['--ap-info'], compositeRgba(v['--ap-info-soft'], v['--ap-surface']), 4.5],
      ];
      for (const [label, fg, bg, minReq] of checks) {
        const ratio = contrastRatio(fg, bg);
        assert.ok(
          ratio >= minReq,
          `WCAG 2.2 AA failure for ${pal.id}/${resolvedMode} (${label}): ${fg} on ${bg} = ${ratio.toFixed(2)} < ${minReq}`
        );
        pairsChecked++;
      }
    }
  }
  assert.equal(combinationsChecked, 24);
  assert.equal(pairsChecked, 224);

  // Strict hex validation rejects CSS injection payloads
  assert.equal(validateSafeHexColor('#1D4ED8'), '#1D4ED8');
  assert.throws(() => validateSafeHexColor('#1D4ED8; background:url(javascript:alert(1))'));
  assert.throws(() => validateSafeHexColor('expression(alert(1))'));
  assert.throws(() => validateSafeHexColor('rgb(0,0,0)'));
});

test('Wave 3F.2: Production startup fails closed on complete data-directory loss and blocks unauthorized re-installation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-w3fg-prod-'));
  const dataDir = path.join(tmpDir, 'data');
  const dbPath = path.join(dataDir, 'inasset.db');
  const cfgPath = path.join(dataDir, 'db-runtime.enc.json');
  const statePath = path.join(dataDir, 'installation-state.json');
  const keystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w3fg-prod-ks-'));
  const externalAnchor = path.join(tmpDir, 'host-anchor', 'installation-anchor.json');

  const origNodeEnv = process.env.NODE_ENV;
  const origAnchor = process.env.INDOZUKI_HOST_ANCHOR_PATH;
  const origIntent = process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
  const origAdminPw = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;

  const server = await startIsolatedServer();
  try {
    process.env.NODE_ENV = 'production';
    process.env.INDOZUKI_HOST_ANCHOR_PATH = externalAnchor;
    delete process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
    delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;

    // 1. Fresh production start WITHOUT explicit host intent MUST NOT auto-provision
    const unauthDataDir = path.join(tmpDir, 'unauth-data');
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const unauthBoot = await bootstrapApplicationDatabase({
      configPath: path.join(unauthDataDir, 'db-runtime.enc.json'),
      sqliteDbPath: path.join(unauthDataDir, 'inasset.db'),
      installationStatePath: path.join(unauthDataDir, 'installation-state.json'),
      keystoreDir,
      skipSecretInit: true,
    });
    assert.equal(unauthBoot.businessApiReady, false);
    assert.equal(fs.existsSync(path.join(unauthDataDir, 'inasset.db')), false, 'Production must not auto-create DB without explicit host intent');

    // 2. Authorize explicit production installation and provision via setup wizard API
    process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL = 'true';
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const authBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
      skipSecretInit: true,
    });
    assert.equal(authBoot.businessApiReady, false);
    assert.equal(authBoot.installationLifecycleState, 'NEW_UNPROVISIONED');

    const setupCred = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 600 });
    const sessRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred.token },
    });
    assert.equal(sessRes.status, 200, sessRes.text);
    const setupToken = sessRes.json.sessionToken;

    const completeRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: {
        adminUsername: 'prodadmin',
        adminDisplayName: 'Production Global Admin',
        adminEmail: 'prodadmin@example.com',
        adminPassword: 'ProdAdmin#2026!StrongPass',
        adminPasswordConfirm: 'ProdAdmin#2026!StrongPass',
        enabledAuthProviders: ['LOCAL_AUTH'],
        organization: {
          organizationName: 'Prod Corp',
          companyName: 'Prod Corp Pvt. Ltd.',
          companyCode: 'PRODCORP',
          countryCode: 'IND',
          currencyCode: 'INR',
          fiscalYearStartMonth: 4,
          timeZone: 'Asia/Kolkata',
          financialBookName: 'Companies Act Book',
          financialBookCode: 'COMP-BOOKS',
        },
        appearance: {
          defaultPalette: 'classic_enterprise',
          defaultMode: 'light',
        },
        confirmIrreversible: true,
      },
    });
    assert.equal(completeRes.status, 200, completeRes.text);
    assert.equal(fs.existsSync(externalAnchor), true, 'External host anchor must be persisted outside data/');

    // 3. Simulate COMPLETE runtime data-directory loss (delete entire data/ directory)
    await shutdownDatabaseProviders();
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dataDir), false);

    // 4. Reboot in production WITHOUT new-install flag -> MUST FAIL CLOSED into RECOVERY_REQUIRED_MISSING_DB
    delete process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
    resetStartupStateForTests();
    const afterLossBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
      skipSecretInit: true,
    });
    assert.equal(afterLossBoot.businessApiReady, false);
    assert.equal(afterLossBoot.installationLifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(fs.existsSync(dbPath), false, 'Must NOT silently recreate replacement DB after data-dir loss');

    const statusAfterLoss = await httpJson(server.port, 'GET', '/api/provisioning/status');
    assert.equal(statusAfterLoss.status, 200);
    assert.equal(statusAfterLoss.json.lifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(statusAfterLoss.json.setupAuthorizationAllowed, false);
    assert.equal(statusAfterLoss.json.recoveryAuthorizationAllowed, true);

    // Business APIs MUST be blocked with 503
    const blockedBiz = await httpJson(server.port, 'GET', '/api/master/users');
    assert.equal(blockedBiz.status, 503);
  } finally {
    await server.close();
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origAnchor === undefined) delete process.env.INDOZUKI_HOST_ANCHOR_PATH;
    else process.env.INDOZUKI_HOST_ANCHOR_PATH = origAnchor;
    if (origIntent === undefined) delete process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL;
    else process.env.INASSET_ALLOW_NEW_PRODUCTION_INSTALL = origIntent;
    if (origAdminPw === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = origAdminPw;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(keystoreDir, { recursive: true, force: true });
  }
});

test('Wave 3F.3: Resumable setup progress, interrupted setup recovery, concurrent admin race prevention, and per-user theme isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-w3fg-setup-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'inasset.db');
  const cfgPath = path.join(dataDir, 'db-runtime.enc.json');
  const statePath = path.join(dataDir, 'installation-state.json');
  const keystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w3fg-ks-'));
  const externalAnchor = path.join(tmpDir, 'anchor.json');

  const origAnchor = process.env.INASSET_INSTALLATION_ANCHOR_PATH;
  const origIntent = process.env.INASSET_ALLOW_NEW_INSTALLATION;
  process.env.INASSET_INSTALLATION_ANCHOR_PATH = externalAnchor;
  process.env.INASSET_ALLOW_NEW_INSTALLATION = 'true';

  // Record operational secrets-audit.json mtime to verify ZERO operational leakage
  const opAuditPath = path.resolve(process.cwd(), 'data', 'secrets-audit.json');
  const opAuditMtimeBefore = fs.existsSync(opAuditPath) ? fs.statSync(opAuditPath).mtimeMs : null;

  const server = await startIsolatedServer();
  try {
    await shutdownDatabaseProviders();
    resetStartupStateForTests();

    const boot1 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
    });
    assert.equal(boot1.businessApiReady, false);

    // 1. Open setup session and persist non-sensitive wizard progress
    const cred1 = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 600 });
    const sess1 = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: cred1.token },
    });
    assert.equal(sess1.status, 200, sess1.text);
    const setupToken1 = sess1.json.sessionToken;

    // Replay of already-consumed bootstrap token MUST be rejected
    const replayBoot = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: cred1.token },
    });
    assert.ok(replayBoot.status === 401 || replayBoot.status === 409, `Expected 401/409 replay rejection, got ${replayBoot.status}`);

    const progSave = await httpJson(server.port, 'POST', '/api/provisioning/setup/progress', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken1 },
      body: {
        currentStep: 4,
        completedSteps: [1, 2, 3],
        selectedDatabaseDialect: 'sqlite',
        selectedAuthProviders: ['LOCAL_AUTH'],
        selectedPaletteId: 'graphite_emerald',
        selectedAppearanceMode: 'dark',
      },
    });
    assert.equal(progSave.status, 200, progSave.text);

    // 2. Simulate process restart mid-installation (interrupted installation state)
    const stateBeforeRestart = readInstallationState(statePath);
    assert.ok(stateBeforeRestart);
    writeInstallationStateAtomic(
      {
        ...stateBeforeRestart,
        state: 'INTERRUPTED_INSTALLATION',
        lastStateReason: 'Simulated host interruption during setup step 4',
      },
      statePath
    );

    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const bootInterrupted = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
    });
    assert.equal(bootInterrupted.businessApiReady, false);
    assert.equal(bootInterrupted.installationLifecycleState, 'INTERRUPTED_INSTALLATION');

    // Resume setup with a fresh host setup credential and verify wizard progress persisted cleanly
    const cred2 = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 600 });
    const sess2 = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: cred2.token },
    });
    assert.equal(sess2.status, 200, sess2.text);
    const setupToken2 = sess2.json.sessionToken;

    const resumedState = await httpJson(server.port, 'GET', '/api/provisioning/setup/state', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken2 },
    });
    assert.equal(resumedState.status, 200, resumedState.text);
    assert.equal(resumedState.json.wizardProgress?.currentStep, 4);
    assert.equal(resumedState.json.wizardProgress?.selectedPaletteId, 'graphite_emerald');

    // 3. Verify unsupported Wave 4 external auth providers cannot replace LOCAL_AUTH
    const externalOnlyAttempt = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken2 },
      body: {
        adminUsername: 'w3admin',
        adminDisplayName: 'Wave 3 Admin',
        adminEmail: 'w3admin@example.com',
        adminPassword: 'Wave3Admin#2026!Secure',
        adminPasswordConfirm: 'Wave3Admin#2026!Secure',
        enabledAuthProviders: ['MICROSOFT_ENTRA_OIDC'],
        organization: {
          organizationName: 'Test Org',
          companyName: 'Test Co Ltd.',
          companyCode: 'TESTCO',
          countryCode: 'IND',
          currencyCode: 'INR',
          fiscalYearStartMonth: 4,
          timeZone: 'Asia/Kolkata',
          financialBookName: 'Companies Act Book',
          financialBookCode: 'COMP-BOOKS',
        },
        confirmIrreversible: true,
      },
    });
    assert.equal(externalOnlyAttempt.status, 400);

    // 4. Concurrent / duplicate initial administrator creation race test
    const completeBody = {
      adminUsername: 'w3admin',
      adminDisplayName: 'Wave 3 Global Admin',
      adminEmail: 'w3admin@example.com',
      adminPassword: 'Wave3Admin#2026!Secure',
      adminPasswordConfirm: 'Wave3Admin#2026!Secure',
      enabledAuthProviders: ['LOCAL_AUTH'],
      seedStarterOrganization: true,
      company: {
        organizationName: 'Wave 3 Holdings',
        code: 'W3PRIM',
        name: 'Wave 3 Primary Co.',
        countryCode: 'IND',
        baseCurrencyCode: 'INR',
        fiscalYearStartMonth: 4,
        timeZone: 'Asia/Kolkata',
        initialFinancialBook: {
          bookCode: 'COMP-BOOKS',
          bookName: 'Companies Act Book',
          bookType: 'STATUTORY',
        },
        appearance: {
          defaultPalette: 'graphite_emerald',
          defaultMode: 'light',
        },
      },
    };

    const [rA, rB] = await Promise.all([
      httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
        headers: { 'X-InAsset-Provisioning-Token': setupToken2 },
        body: completeBody,
      }),
      httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
        headers: { 'X-InAsset-Provisioning-Token': setupToken2 },
        body: completeBody,
      }),
    ]);

    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    assert.equal(statuses[0], 200, `Expected exactly one 200 success, got ${statuses.join(',')}`);
    assert.ok(statuses[1] >= 400, `Expected concurrent duplicate to be rejected, got ${statuses[1]}`);

    const db = getActiveDb();
    const userCount = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM users');
    assert.equal(Number(userCount?.c), 1, 'Exactly one initial administrator must exist');

    // 5. Unauthorized reinstallation blocked after completion
    const postStatus = await httpJson(server.port, 'GET', '/api/provisioning/status');
    assert.equal(postStatus.status, 200);
    assert.equal(postStatus.json.setupAuthorizationAllowed, false);
    const postCompleteCredAttempt = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: 'any-token' },
    });
    assert.ok(
      postCompleteCredAttempt.status === 401 ||
        postCompleteCredAttempt.status === 403 ||
        postCompleteCredAttempt.status === 409,
      `Expected 401/403/409 rejection, got ${postCompleteCredAttempt.status}`
    );

    // 6. Ordinary Global Admin login & verify Global Admin CANNOT access recovery endpoints without host recovery token
    const adminLogin = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'w3admin', password: 'Wave3Admin#2026!Secure' },
    });
    assert.equal(adminLogin.status, 200, adminLogin.text);
    const adminBearer = adminLogin.json.sessionToken;

    const adminRecoveryDenied = await httpJson(server.port, 'GET', '/api/provisioning/recovery/diagnostics', {
      headers: { Authorization: `Bearer ${adminBearer}` },
    });
    assert.ok(
      adminRecoveryDenied.status === 401 || adminRecoveryDenied.status === 403,
      `Ordinary Global Admin must NOT access recovery endpoints (got ${adminRecoveryDenied.status})`
    );

    // 7. Per-user theme preference isolation & reset to organization defaults
    const comp = await db.queryOne<{ id: number }>("SELECT id FROM companies WHERE code = 'W3PRIM'");
    assert.ok(comp);

    const mkUserB = await httpJson(server.port, 'POST', '/api/master/users', {
      headers: { Authorization: `Bearer ${adminBearer}` },
      body: {
        username: 'userb',
        display_name: 'User B Viewer',
        email: 'userb@example.com',
        password: 'Copper-Lantern#2026!Strong',
        role_code: 'Viewer',
        company_id: comp.id,
        app_access: ['operations', 'portal'],
      },
    });
    assert.ok(mkUserB.status === 200 || mkUserB.status === 201, mkUserB.text);

    const userBLogin = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'userb', password: 'Copper-Lantern#2026!Strong' },
    });
    assert.equal(userBLogin.status, 200);
    const userBBearer = userBLogin.json.sessionToken;

    // Admin saves dark + indigo_lavender; User B saves light + ocean_turquoise
    const saveAdminPrefs = await httpJson(server.port, 'POST', '/api/user/preferences', {
      headers: { Authorization: `Bearer ${adminBearer}` },
      body: {
        preference_key: 'global_ui',
        preference_value: { theme: 'dark', appearance_mode: 'dark', appearance_palette: 'indigo_lavender', density: 'comfortable' },
      },
    });
    assert.equal(saveAdminPrefs.status, 200, saveAdminPrefs.text);

    const saveUserBPrefs = await httpJson(server.port, 'POST', '/api/user/preferences', {
      headers: { Authorization: `Bearer ${userBBearer}` },
      body: {
        preference_key: 'global_ui',
        preference_value: { theme: 'light', appearance_mode: 'light', appearance_palette: 'ocean_turquoise', density: 'compact' },
      },
    });
    assert.equal(saveUserBPrefs.status, 200, saveUserBPrefs.text);

    // Verify complete per-user isolation
    const readAdminPrefs = await httpJson(server.port, 'GET', '/api/user/preferences', {
      headers: { Authorization: `Bearer ${adminBearer}` },
    });
    const readUserBPrefs = await httpJson(server.port, 'GET', '/api/user/preferences', {
      headers: { Authorization: `Bearer ${userBBearer}` },
    });
    assert.equal(readAdminPrefs.json.preferences.global_ui.appearance_palette, 'indigo_lavender');
    assert.equal(readAdminPrefs.json.preferences.global_ui.appearance_mode, 'dark');
    assert.equal(readUserBPrefs.json.preferences.global_ui.appearance_palette, 'ocean_turquoise');
    assert.equal(readUserBPrefs.json.preferences.global_ui.appearance_mode, 'light');

    // User B resets preferences -> effective defaults resolve back to organization default (graphite_emerald)
    const resetUserB = await httpJson(server.port, 'DELETE', '/api/user/preferences/global_ui', {
      headers: { Authorization: `Bearer ${userBBearer}` },
    });
    assert.equal(resetUserB.status, 200, resetUserB.text);

    const effUserB = await httpJson(
      server.port,
      'GET',
      `/api/appearance/effective?company_id=${comp.id}`,
      { headers: { Authorization: `Bearer ${userBBearer}` } }
    );
    assert.equal(effUserB.status, 200, effUserB.text);
    assert.equal(effUserB.json.effectiveDefaults.paletteId, 'graphite_emerald');
    assert.equal(effUserB.json.effectiveDefaults.mode, 'light');

    // Verify operational secrets-audit.json was NOT touched by isolated test
    if (opAuditMtimeBefore !== null) {
      const opAuditMtimeAfter = fs.statSync(opAuditPath).mtimeMs;
      assert.equal(
        opAuditMtimeAfter,
        opAuditMtimeBefore,
        'Isolated test MUST NOT write to operational data/secrets-audit.json'
      );
    }
  } finally {
    await server.close();
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    if (origAnchor === undefined) delete process.env.INASSET_INSTALLATION_ANCHOR_PATH;
    else process.env.INASSET_INSTALLATION_ANCHOR_PATH = origAnchor;
    if (origIntent === undefined) delete process.env.INASSET_ALLOW_NEW_INSTALLATION;
    else process.env.INASSET_ALLOW_NEW_INSTALLATION = origIntent;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(keystoreDir, { recursive: true, force: true });
  }
});

test('Wave 3F.4: Recovery Console — token expiry/replay, locked vault & Protected Key Backup restore, interrupted restore & destructive guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-w3fg-rec-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'inasset.db');
  const cfgPath = path.join(dataDir, 'db-runtime.enc.json');
  const statePath = path.join(dataDir, 'installation-state.json');
  const keystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w3fg-ks-'));
  const emptyKeystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w3fg-ks-empty-'));
  const externalAnchor = path.join(tmpDir, 'anchor.json');

  const origAnchor = process.env.INASSET_INSTALLATION_ANCHOR_PATH;
  const origIntent = process.env.INASSET_ALLOW_NEW_INSTALLATION;
  const origAdminPw = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;

  const server = await startIsolatedServer();
  try {
    process.env.INASSET_INSTALLATION_ANCHOR_PATH = externalAnchor;
    process.env.INASSET_ALLOW_NEW_INSTALLATION = 'true';
    process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = 'RecVaultAdmin#2026!Secure';

    await shutdownDatabaseProviders();
    resetStartupStateForTests();

    // 1. Provision isolated instance with real isolated Secret Vault, store a test secret & export Protected Key Backup
    const boot1 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
      seedStarterOrganization: true,
    });
    assert.equal(boot1.businessApiReady, true);

    const vaultSvc = getSecretManagementService();
    await vaultSvc.upsertSecret({
      id: 'test.recovery.secret',
      name: 'Recovery Test Secret',
      category: 'api_key',
      description: 'Isolated Wave 3F recovery test secret',
      sensitiveValues: { apiKey: 'SUPER-SENSITIVE-VALUE-2026' },
      actor: 'system:test',
    });
    const keyBackupPassphrase = 'ProtectedKeyBackup#2026!Passphrase';
    const keyBackup = await vaultSvc.exportProtectedBackup(keyBackupPassphrase, 'system:test');
    assert.ok(keyBackup && typeof keyBackup === 'object');

    // 2. Simulate missing/lost keystore (booting with emptyKeystoreDir while data/secrets-vault.enc.json exists)
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    delete process.env.INASSET_ALLOW_NEW_INSTALLATION;
    delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;

    const lockedBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir: emptyKeystoreDir,
      requireHealthyVault: true,
    });
    assert.equal(lockedBoot.businessApiReady, false);
    assert.equal(lockedBoot.installationLifecycleState, 'RECOVERY_REQUIRED_VAULT_LOCKED');

    // Verify recovery token expiry (ttlSeconds = 1)
    const expiringCred = issueHostBootstrapCredential({ scope: 'recovery', ttlSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1200));
    const expiredRes = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: expiringCred.token },
    });
    assert.ok(expiredRes.status === 401 || expiredRes.status === 403, 'Expired recovery credential MUST be rejected');

    // Open valid recovery session & verify single-use replay prevention
    const validRecCred = issueHostBootstrapCredential({ scope: 'recovery', ttlSeconds: 600 });
    const recSess = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: validRecCred.token },
    });
    assert.equal(recSess.status, 200, recSess.text);
    const recToken = recSess.json.sessionToken;

    const replayRec = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: validRecCred.token },
    });
    assert.ok(replayRec.status === 401 || replayRec.status === 409, 'Replayed recovery credential MUST be rejected');

    // Destructive action without explicit confirmation phrase MUST be blocked
    const badDestructive = await httpJson(server.port, 'POST', '/api/provisioning/recovery/action', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
      body: { action: 'AUTHORIZE_FRESH_REPROVISION', confirmationPhrase: 'WRONG-PHRASE' },
    });
    assert.ok(badDestructive.status === 400 || badDestructive.status === 403);

    // 3. Restore Protected Key Backup through Recovery Console API -> unlocks vault & recovers secret!
    const badPassRestore = await httpJson(server.port, 'POST', '/api/provisioning/recovery/vault/restore-key-backup', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
      body: { bundle: keyBackup, passphrase: 'WrongPassphrase#2026!' },
    });
    assert.ok(badPassRestore.status >= 400, 'Wrong key-backup passphrase MUST be rejected');

    const goodKeyRestore = await httpJson(server.port, 'POST', '/api/provisioning/recovery/vault/restore-key-backup', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
      body: { bundle: keyBackup, passphrase: keyBackupPassphrase },
    });
    assert.equal(goodKeyRestore.status, 200, goodKeyRestore.text);

    // Verify original stored secret decrypts cleanly after key backup restoration
    const recoveredSecret = await getSecretManagementService().getDecryptedSecretInternalAsync('test.recovery.secret');
    assert.equal(recoveredSecret?.sensitiveValues?.apiKey, 'SUPER-SENSITIVE-VALUE-2026');

    // 4. Verify interrupted restore marker blocks business APIs until recovery reconciliation
    const markerPath = path.join(dataDir, '.restore-in-progress.json');
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        startedAt: new Date().toISOString(),
        backupFilename: 'simulated_interrupted.inasset-backup',
        phase: 'REPLACING_DATABASE',
        actorUsername: 'admin',
      }),
      'utf8'
    );

    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const interruptedBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir: emptyKeystoreDir,
      requireHealthyVault: true,
    });
    assert.equal(interruptedBoot.businessApiReady, false);
    assert.ok(interruptedBoot.interruptedRestore, 'Interrupted restore marker must be surfaced');
  } finally {
    await server.close();
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    configureDefaultSecretManagementService(null);
    if (origAnchor === undefined) delete process.env.INASSET_INSTALLATION_ANCHOR_PATH;
    else process.env.INASSET_INSTALLATION_ANCHOR_PATH = origAnchor;
    if (origIntent === undefined) delete process.env.INASSET_ALLOW_NEW_INSTALLATION;
    else process.env.INASSET_ALLOW_NEW_INSTALLATION = origIntent;
    if (origAdminPw === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = origAdminPw;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(keystoreDir, { recursive: true, force: true });
    fs.rmSync(emptyKeystoreDir, { recursive: true, force: true });
  }
});
