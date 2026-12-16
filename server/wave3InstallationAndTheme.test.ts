/**
 * Wave 3A–3E & Wave 3A.1 — Isolated Enterprise Installation, Recovery & Theme Implementation Test Suite
 *
 * Strictly uses isolated temporary directories, isolated SQLite databases, and synthetic credentials.
 * NEVER modifies operational `data/inasset.db`, operational backups, or operational secret vault files.
 *
 * Run with:
 *   npx tsx --test server/wave3InstallationAndTheme.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.env.INASSET_SKIP_AUTO_START = 'true';

import {
  SQLITE_MIGRATIONS,
  MSSQL_MIGRATIONS,
  runPendingMigrations,
} from './database/versionedMigrations.ts';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import {
  getActiveDb,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import {
  issueHostBootstrapCredential,
  resetProvisioningServiceForTests,
} from './provisioning/provisioningService.ts';
import { evaluateDatabaseSchemaCompatibility } from './provisioning/prerequisiteChecks.ts';
import {
  ENTERPRISE_PALETTES,
  buildThemeCssVariables,
  validateSafeHexColor,
} from '../shared/enterpriseTheme.ts';

function httpJson(
  port: number,
  method: string,
  reqPath: string,
  options?: { body?: any; headers?: Record<string, string> }
): Promise<{ status: number; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload).toString(),
              }
            : {}),
          ...(options?.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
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
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

let cachedCreateApp: (() => any) | null = null;
async function startTestHttpServer() {
  if (!cachedCreateApp) {
    const mod = await import('../server.ts');
    cachedCreateApp = mod.createApp;
  }
  const app = cachedCreateApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Wave 3A.1 Theme Foundation: 8 enterprise palettes, semantic tokens, and strict hex injection protection', () => {
  assert.equal(ENTERPRISE_PALETTES.length, 8);
  assert.deepEqual(
    ENTERPRISE_PALETTES.map((p) => p.id),
    [
      'classic_enterprise',
      'midnight_enterprise',
      'sapphire_ice',
      'graphite_emerald',
      'oxford_copper',
      'indigo_lavender',
      'ocean_turquoise',
      'platinum_cobalt',
    ]
  );

  for (const palette of ENTERPRISE_PALETTES) {
    const lightVars = buildThemeCssVariables(palette.id, 'light');
    const darkVars = buildThemeCssVariables(palette.id, 'dark');
    assert.ok(lightVars['--ap-primary'].startsWith('#'));
    assert.ok(darkVars['--ap-primary'].startsWith('#'));
    assert.ok(lightVars['--ap-sidebar-bg'].startsWith('#'));
    assert.ok(darkVars['--ap-canvas'].startsWith('#'));
  }

  assert.equal(validateSafeHexColor('#2563eb'), '#2563EB');
  assert.equal(validateSafeHexColor(null), null);
  assert.equal(validateSafeHexColor(''), null);

  // CSS injection attempts must throw
  assert.throws(() => validateSafeHexColor('red; background:url(javascript:alert(1))'));
  assert.throws(() => validateSafeHexColor('#GGG123'));
  assert.throws(() => validateSafeHexColor('javascript:alert(1)'));
  assert.throws(() => validateSafeHexColor('#123'));
});

test('Migration 2026.11.009 & 2026.11.010 parity across SQLite and MSSQL + historical migration order preserved', async () => {
  assert.equal(SQLITE_MIGRATIONS.length, MSSQL_MIGRATIONS.length);
  const sqliteVersions = SQLITE_MIGRATIONS.map((m) => m.version);
  const mssqlVersions = MSSQL_MIGRATIONS.map((m) => m.version);
  assert.deepEqual(sqliteVersions, mssqlVersions);
  // Later migrations are appended after these; the historical order must stay intact
  const idx010 = sqliteVersions.indexOf('2026.11.010');
  assert.ok(idx010 >= 2, '2026.11.010 must be present');
  assert.equal(sqliteVersions[idx010 - 1], '2026.11.009');
  assert.equal(sqliteVersions[idx010 - 2], '2026.11.008');
  assert.deepEqual([...sqliteVersions].sort(), sqliteVersions, 'migrations must stay in version order');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-w3-mig-'));
  const dbPath = path.join(tmpDir, 'mig.db');
  const rawSync = new DatabaseSync(dbPath);
  const provider = new SqliteDatabaseProvider(rawSync, dbPath);
  try {
    await runPendingMigrations(provider);
    assert.equal(await provider.tableExists('organization_appearance_settings'), true);
    assert.equal(await provider.tableExists('company_branding_settings'), true);

    const compat = await evaluateDatabaseSchemaCompatibility(provider);
    assert.equal(compat.compatible, true);

    // Inject unrecognized future schema version -> must be flagged incompatible
    await provider.execute(
      `INSERT INTO schema_migrations (version, name, provider, checksum_sha256, applied_at)
       VALUES ('2099.01.001', 'future_unrecognized', 'sqlite', 'abc123', '2099-01-01T00:00:00Z')`
    );
    const incompat = await evaluateDatabaseSchemaCompatibility(provider);
    assert.equal(incompat.compatible, false);
    assert.match(incompat.detail || '', /unrecognized|incompatible|newer/i);
  } finally {
    await provider.close().catch(() => {});
    try { rawSync.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 3A–3C End-to-End Setup API: prerequisites, DB config validation, secret protection, admin+org+appearance provisioning, lockout prevention & single-use replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-w3-setup-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'fresh.db');
  const existingDbPath = path.join(dataDir, 'already-exists.db');
  const cfgPath = path.join(dataDir, 'runtime.enc.json');
  const statePath = path.join(dataDir, 'installation-state.json');
  const keystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w3-ks-'));
  const externalAnchorPath = path.join(tmpDir, 'host-anchor', 'anchor.json');
  fs.writeFileSync(existingDbPath, 'NOT-EMPTY-EXISTING-DB', 'utf8');

  const origAnchor = process.env.INASSET_INSTALLATION_ANCHOR_PATH;
  const origIntent = process.env.INASSET_ALLOW_NEW_INSTALLATION;
  process.env.INASSET_INSTALLATION_ANCHOR_PATH = externalAnchorPath;
  process.env.INASSET_ALLOW_NEW_INSTALLATION = 'true';

  const server = await startTestHttpServer();

  try {
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    resetProvisioningServiceForTests();

    const boot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
    });
    assert.equal(boot.businessApiReady, false);
    assert.equal(boot.installationLifecycleState, 'NEW_UNPROVISIONED');

    // Public status must expose readiness dimensions without leaking paths or secrets
    const statusRes = await httpJson(server.port, 'GET', '/api/provisioning/status');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.businessApiReady, false);
    assert.equal(statusRes.json.setupAuthorizationAllowed, true);
    assert.ok(statusRes.json.readiness);
    assert.equal(statusRes.json.readiness.businessAppReady, false);
    assert.equal(statusRes.text.includes(tmpDir), false, 'Public status must not leak host filesystem paths');

    // Issue setup token and open setup session
    const issued = issueHostBootstrapCredential({
      scope: 'setup',
      ttlSeconds: 900,
    });
    const sessionRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: issued.token },
    });
    assert.equal(sessionRes.status, 200, sessionRes.text);
    const setupToken: string = sessionRes.json.sessionToken;
    assert.ok(setupToken);

    // Scope isolation: setup session MUST be rejected on recovery endpoints
    const badScope = await httpJson(server.port, 'GET', '/api/provisioning/recovery/diagnostics', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
    });
    assert.equal(badScope.status, 403);

    // Prerequisites check
    const prereqRes = await httpJson(server.port, 'GET', '/api/provisioning/setup/prerequisites', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
    });
    assert.equal(prereqRes.status, 200, prereqRes.text);
    assert.equal(prereqRes.json.overallReady, true);
    assert.ok(Array.isArray(prereqRes.json.checks) && prereqRes.json.checks.length >= 5);

    // Save resumable wizard progress
    const progRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/progress', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: { currentStep: 3, completedSteps: [1, 2], selectedDialect: 'sqlite' },
    });
    assert.equal(progRes.status, 200, progRes.text);
    assert.equal(progRes.json.wizardProgress.currentStep, 3);

    // Verify setup state reads persisted progress
    const stateRes = await httpJson(server.port, 'GET', '/api/provisioning/setup/state', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
    });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.wizardProgress.currentStep, 3);

    // Wave 3B: SQLite overwrite protection rejects corrupt/existing file without overwriting
    const overwriteTest = await httpJson(server.port, 'POST', '/api/provisioning/setup/database/test', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: { dialect: 'sqlite', sqliteFilename: path.basename(existingDbPath) },
    });
    assert.equal(overwriteTest.status, 200);
    assert.equal(overwriteTest.json.success, false);
    assert.match(overwriteTest.json.message, /corrupt|integrity|overwrite|already/i);

    // Wave 3B: MSSQL invalid config fails closed with zero silent SQLite fallback
    const badMssql = await httpJson(server.port, 'POST', '/api/provisioning/setup/database/configure', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: {
        dialect: 'mssql',
        mssql: { server: '', database: '', authMode: 'sql', username: '', password: '' },
      },
    });
    assert.equal(badMssql.status, 400);

    // Wave 3B: Configure valid isolated SQLite database
    const cfgDbRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/database/configure', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: { dialect: 'sqlite', sqliteFilename: path.basename(dbPath) },
    });
    assert.equal(cfgDbRes.status, 200, cfgDbRes.text);
    assert.equal(cfgDbRes.json.success, true);

    // Wave 3B: Secret protection status & Protected Key Backup export during setup
    const secStatus = await httpJson(server.port, 'GET', '/api/provisioning/setup/secrets/status', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
    });
    assert.equal(secStatus.status, 200, secStatus.text);
    assert.ok(secStatus.json.vaultState);

    const exportKey = await httpJson(
      server.port,
      'POST',
      '/api/provisioning/setup/secrets/backup-export',
      {
        headers: { 'X-InAsset-Provisioning-Token': setupToken },
        body: { passphrase: 'RecoveryBundle#Passphrase2026!' },
      }
    );
    assert.equal(exportKey.status, 200, exportKey.text);
    assert.ok(exportKey.json.bundle);
    assert.equal(exportKey.text.includes('RecoveryBundle#Passphrase2026!'), false);

    const confirmSec = await httpJson(
      server.port,
      'POST',
      '/api/provisioning/setup/secrets/confirm',
      {
        headers: { 'X-InAsset-Provisioning-Token': setupToken },
        body: { recoveryBackupConfirmed: true },
      }
    );
    assert.equal(confirmSec.status, 200, confirmSec.text);

    // Wave 3C: Password confirmation mismatch rejected
    const adminPass = 'Wave3GlobalAdmin#2026!Strong';
    const mismatchRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: {
        adminUsername: 'w3admin',
        adminDisplayName: 'Wave 3 Global Admin',
        adminEmail: 'w3admin@example.com',
        adminPassword: adminPass,
        adminPasswordConfirm: 'DifferentPassword#2026!Strong',
        enabledAuthProviders: ['LOCAL_AUTH'],
      },
    });
    assert.equal(mismatchRes.status, 400);
    assert.match(mismatchRes.json.error, /match/i);

    // Wave 3C: Lockout prevention — rejecting Wave 4 unimplemented provider alone without LOCAL_AUTH
    const lockoutRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: {
        adminUsername: 'w3admin',
        adminDisplayName: 'Wave 3 Global Admin',
        adminEmail: 'w3admin@example.com',
        adminPassword: adminPass,
        adminPasswordConfirm: adminPass,
        enabledAuthProviders: ['MICROSOFT_ENTRA_OIDC'],
      },
    });
    assert.equal(lockoutRes.status, 400);
    assert.match(lockoutRes.json.error, /LOCAL_AUTH|lockout/i);

    // Wave 3C: Complete installation with org, financial book, site, dept, and appearance defaults
    const completeRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
      body: {
        adminUsername: 'w3admin',
        adminDisplayName: 'Wave 3 Global Admin',
        adminEmail: 'w3admin@example.com',
        adminPassword: adminPass,
        adminPasswordConfirm: adminPass,
        seedStarterOrganization: true,
        company: {
          organizationName: 'Wave 3 Global Holdings',
          code: 'W3CORP',
          name: 'Wave 3 Manufacturing Ltd.',
          legalName: 'Wave 3 Manufacturing Private Limited',
          countryCode: 'IND',
          baseCurrencyCode: 'INR',
          fiscalYearStartMonth: 4,
          timeZone: 'Asia/Kolkata',
          initialFinancialBook: {
            bookCode: 'COMP-BOOKS',
            bookName: 'Companies Act Primary Ledger',
            bookType: 'STATUTORY',
          },
          initialSite: { code: 'HQ-BLR', name: 'Bengaluru Headquarters', city: 'Bengaluru' },
          initialDepartment: { code: 'IT', name: 'Information Technology' },
          appearance: {
            defaultPalette: 'graphite_emerald',
            defaultMode: 'dark',
          },
        },
        enabledAuthProviders: ['LOCAL_AUTH', 'MICROSOFT_ENTRA_OIDC'],
      },
    });
    assert.equal(completeRes.status, 200, completeRes.text);
    assert.equal(completeRes.json.success, true);
    assert.equal(completeRes.json.lifecycleState, 'PROVISIONED');

    const postStatus = await httpJson(server.port, 'GET', '/api/provisioning/status');
    assert.equal(postStatus.status, 200);
    assert.equal(postStatus.json.businessApiReady, true);
    assert.equal(postStatus.json.readiness?.businessAppReady, true);

    // Setup session must be invalidated immediately (no replay)
    const replayRes = await httpJson(server.port, 'GET', '/api/provisioning/setup/state', {
      headers: { 'X-InAsset-Provisioning-Token': setupToken },
    });
    assert.equal(replayRes.status, 401);

    // Public appearance reflects configured org defaults
    const pubApp = await httpJson(server.port, 'GET', '/api/appearance/public');
    assert.equal(pubApp.status, 200);
    assert.equal(pubApp.json.organizationName, 'Wave 3 Global Holdings');
    assert.equal(pubApp.json.defaultPalette, 'graphite_emerald');
    assert.equal(pubApp.json.defaultMode, 'dark');

    // Login as newly provisioned Global Admin
    const loginRes = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'w3admin', password: adminPass },
    });
    assert.equal(loginRes.status, 200, loginRes.text);
    const adminSession: string = loginRes.json.sessionToken;
    assert.ok(adminSession);
    assert.equal(loginRes.json.user.authzSummary?.isGlobalAdmin, true);

    // Verify starter company, site, department, and financial book persisted
    const db = getActiveDb();
    const companyRow = await db.queryOne<{ id: number; code: string }>(
      "SELECT id, code FROM companies WHERE code = 'W3CORP'"
    );
    assert.ok(companyRow);
    const siteRow = await db.queryOne<{ id: number }>(
      "SELECT id FROM sites WHERE code = 'HQ-BLR' AND company_id = ?",
      [companyRow.id]
    );
    assert.ok(siteRow);
    const bookRow = await db.queryOne<{ id: number; book_code: string }>(
      "SELECT id, book_code FROM financial_books WHERE company_id = ? AND book_code = 'COMP-BOOKS'",
      [companyRow.id]
    );
    assert.ok(bookRow);

    // Wave 3A.1 RBAC Enforcement on Appearance APIs:
    // Create a second company and a non-admin Viewer user scoped only to company 1
    await db.execute(
      `INSERT INTO companies (code, name, country_code, base_currency_code, fiscal_year_start_month, is_active, created_at, updated_at)
       VALUES ('W3SUB', 'Wave 3 Subsidiary Ltd.', 'IND', 'INR', 4, 1, '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')`
    );
    const subCompany = await db.queryOne<{ id: number }>(
      "SELECT id FROM companies WHERE code = 'W3SUB'"
    );
    assert.ok(subCompany);

    const createViewerRes = await httpJson(server.port, 'POST', '/api/master/users', {
      headers: { Authorization: `Bearer ${adminSession}` },
      body: {
        username: 'w3viewer',
        display_name: 'Wave 3 Viewer',
        email: 'w3viewer@example.com',
        password: 'ViewerPassword#2026!Secure',
        role_code: 'Viewer',
        company_id: companyRow.id,
        app_access: ['operations', 'portal'],
      },
    });
    assert.ok(createViewerRes.status === 200 || createViewerRes.status === 201, createViewerRes.text);

    const viewerLogin = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'w3viewer', password: 'ViewerPassword#2026!Secure' },
    });
    assert.equal(viewerLogin.status, 200, viewerLogin.text);
    const viewerSession: string = viewerLogin.json.sessionToken;

    // Non-admin viewer MUST be denied 403 on organization appearance update
    const viewerOrgUpd = await httpJson(server.port, 'PUT', '/api/admin/appearance/organization', {
      headers: { Authorization: `Bearer ${viewerSession}` },
      body: { defaultPalette: 'oxford_copper', defaultMode: 'light' },
    });
    assert.equal(viewerOrgUpd.status, 403);

    // Non-admin viewer MUST be denied 403 on cross-company effective appearance & branding
    const viewerCrossComp = await httpJson(
      server.port,
      'GET',
      `/api/appearance/effective?company_id=${subCompany.id}`,
      { headers: { Authorization: `Bearer ${viewerSession}` } }
    );
    assert.equal(viewerCrossComp.status, 403);

    // Global Admin CAN update org defaults, but CSS injection hex is rejected with 400
    const cssInjectRes = await httpJson(server.port, 'PUT', '/api/admin/appearance/organization', {
      headers: { Authorization: `Bearer ${adminSession}` },
      body: {
        defaultPalette: 'classic_enterprise',
        defaultMode: 'light',
        primaryColorOverride: '#2563EB; background:url(evil)',
      },
    });
    assert.equal(cssInjectRes.status, 400);

    const validOrgUpd = await httpJson(server.port, 'PUT', '/api/admin/appearance/organization', {
      headers: { Authorization: `Bearer ${adminSession}` },
      body: {
        organizationName: 'Wave 3 Global Holdings',
        defaultPalette: 'oxford_copper',
        defaultMode: 'system',
        allowUserThemeOverride: true,
        primaryColorOverride: '#1E293B',
      },
    });
    assert.equal(validOrgUpd.status, 200, validOrgUpd.text);
    assert.equal(validOrgUpd.json.organization.defaultPalette, 'oxford_copper');

    // Global Admin CAN update company-specific branding
    const compUpd = await httpJson(
      server.port,
      'PUT',
      `/api/admin/appearance/company/${companyRow.id}`,
      {
        headers: { Authorization: `Bearer ${adminSession}` },
        body: {
          paletteId: 'sapphire_ice',
          defaultMode: 'light',
          timeZone: 'Asia/Kolkata',
        },
      }
    );
    assert.equal(compUpd.status, 200, compUpd.text);
    assert.equal(compUpd.json.company.paletteId, 'sapphire_ice');

    // Viewer authorized for company 1 reads effective appearance reflecting company 1 override
    const viewerEffective = await httpJson(
      server.port,
      'GET',
      `/api/appearance/effective?company_id=${companyRow.id}`,
      { headers: { Authorization: `Bearer ${viewerSession}` } }
    );
    assert.equal(viewerEffective.status, 200, viewerEffective.text);
    assert.equal(viewerEffective.json.effectiveDefaults.paletteId, 'sapphire_ice');
  } finally {
    await server.close();
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    resetProvisioningServiceForTests();
    if (origAnchor === undefined) delete process.env.INASSET_INSTALLATION_ANCHOR_PATH;
    else process.env.INASSET_INSTALLATION_ANCHOR_PATH = origAnchor;
    if (origIntent === undefined) delete process.env.INASSET_ALLOW_NEW_INSTALLATION;
    else process.env.INASSET_ALLOW_NEW_INSTALLATION = origIntent;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(keystoreDir, { recursive: true, force: true });
  }
});

test('Wave 3E Recovery Console API: incompatible schema -> recovery state, backup deep validation & Wave 1 safe restore reuse', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-w3-recovery-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'ops.db');
  const cfgPath = path.join(dataDir, 'runtime.enc.json');
  const statePath = path.join(dataDir, 'installation-state.json');
  const keystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w3-ks-rec-'));
  const backupDir = path.join(dataDir, 'backups');
  const externalAnchorPath = path.join(tmpDir, 'host-anchor', 'anchor.json');
  fs.mkdirSync(backupDir, { recursive: true });

  const origAnchor = process.env.INASSET_INSTALLATION_ANCHOR_PATH;
  const origEnvPass = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  process.env.INASSET_INSTALLATION_ANCHOR_PATH = externalAnchorPath;

  const server = await startTestHttpServer();

  try {
    // 1. Provision a healthy isolated installation
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    resetProvisioningServiceForTests();
    process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = 'RecTestAdmin#2026!Secure';

    const boot1 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
      seedStarterOrganization: true,
    });
    assert.equal(boot1.businessApiReady, true);

    // 2. Create a legitimate point-in-time SQLite .inasset-db backup of this isolated DB
    const backupFilename = 'Wave3E_Isolated_Recovery_Test.inasset-db';
    const backupFilePath = path.join(backupDir, backupFilename);
    const activeDb = getActiveDb();
    await activeDb.execute(`VACUUM INTO '${backupFilePath.replace(/'/g, "''")}';`);
    assert.ok(fs.existsSync(backupFilePath));

    // 3. Simulate an incompatible schema corruption (future migration entry) and reboot
    await shutdownDatabaseProviders();
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(
      `INSERT INTO schema_migrations (version, name, provider, checksum_sha256, applied_at)
       VALUES ('2099.99.001', 'future_incompatible_schema', 'sqlite', 'deadbeef', '2099-01-01T00:00:00Z')`
    );
    rawDb.close();

    resetStartupStateForTests();
    resetProvisioningServiceForTests();

    const boot2 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir,
    });
    assert.equal(boot2.businessApiReady, false);
    assert.equal(boot2.installationLifecycleState, 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA');

    // 4. Issue host recovery token & open recovery session
    const recCred = issueHostBootstrapCredential({
      scope: 'recovery',
      ttlSeconds: 900,
    });
    const recSess = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: recCred.token },
    });
    assert.equal(recSess.status, 200, recSess.text);
    const recToken: string = recSess.json.sessionToken;

    // Scope isolation: recovery token MUST be rejected on setup endpoints
    const crossSetup = await httpJson(server.port, 'GET', '/api/provisioning/setup/state', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
    });
    assert.equal(crossSetup.status, 403);

    // Diagnostics & backup listing
    const diagRes = await httpJson(server.port, 'GET', '/api/provisioning/recovery/diagnostics', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
    });
    assert.equal(diagRes.status, 200, diagRes.text);
    assert.equal(diagRes.json.lifecycleState, 'RECOVERY_IN_PROGRESS');
    assert.ok(Array.isArray(diagRes.json.recoveryLayers) && diagRes.json.recoveryLayers.length > 0);

    const listRes = await httpJson(server.port, 'GET', '/api/provisioning/recovery/backups', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
    });
    assert.equal(listRes.status, 200, listRes.text);
    assert.ok(listRes.json.backups.some((b: any) => b.filename === backupFilename));

    // Deep backup validation & restore preview
    const valRes = await httpJson(server.port, 'POST', '/api/provisioning/recovery/backups/validate', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
      body: { filename: backupFilename },
    });
    assert.equal(valRes.status, 200, valRes.text);
    assert.equal(valRes.json.verified, true);
    assert.equal(valRes.json.restorePreview?.canRestore, true);

    // Execute confirmed restore via Wave 1 restore engine
    const restoreRes = await httpJson(server.port, 'POST', '/api/provisioning/recovery/restore', {
      headers: { 'X-InAsset-Provisioning-Token': recToken },
      body: {
        mode: 'BACKUP_FILE',
        filename: backupFilename,
        confirmRestore: 'CONFIRM_RECOVERY_RESTORE',
        reason: 'Recovering from incompatible schema test injection',
      },
    });
    assert.equal(restoreRes.status, 200, restoreRes.text);
    assert.equal(restoreRes.json.success, true);
    assert.equal(restoreRes.json.businessApiReady, true);
    assert.equal(restoreRes.json.lifecycleState, 'PROVISIONED');

    // Confirm restored installation boots & serves authenticated admin login again
    const loginAfter = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: 'RecTestAdmin#2026!Secure' },
    });
    assert.equal(loginAfter.status, 200, loginAfter.text);
  } finally {
    await server.close();
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    resetProvisioningServiceForTests();
    if (origAnchor === undefined) delete process.env.INASSET_INSTALLATION_ANCHOR_PATH;
    else process.env.INASSET_INSTALLATION_ANCHOR_PATH = origAnchor;
    if (origEnvPass === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = origEnvPass;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(keystoreDir, { recursive: true, force: true });
  }
});
