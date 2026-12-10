/**
 * Phase 5A — Secure Enterprise Installation & Recovery Foundation Validation Suite
 *
 * Uses strictly isolated temporary directories, databases, installation-state files,
 * and temporary vaults (NEVER touches operational `data/inasset.db` or locked vault files).
 *
 * Covers all 12 required validation areas:
 *   1. Secure administrator provisioning (15-char policy, salted scrypt, env & secret file,
 *      starter org opt-in, process-env clearing vs persistent secret cleanup advisory, non-reuse).
 *   2. Successful authenticated login & rejection of setup/recovery tokens on business routes.
 *   3. Existing administrator preservation across restarts even if host bootstrap secret remains.
 *   4. Missing database & wiped database detection after a previously completed installation.
 *   5. Fresh explicitly authorized disposable development installation vs genuinely new installation.
 *   6. Locked secret vault fail-closed protection (zero key regeneration, vault artifacts untouched).
 *   7. Invalid provider configuration fail-closed behavior.
 *   8. Setup credential expiry, single-use replay prevention (in-process & across restart), and concurrency lock.
 *   9. Strict setup vs recovery authorization separation, interrupted setup detection, reattach & reprovision.
 *  10. Startup & provisioning readiness enforcement across all lifecycle states + 4 agreed auth providers.
 *  11. Repeated application restart idempotency.
 *  12. Provider lifecycle and background scheduler safety.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
process.env.INASSET_SKIP_AUTO_START = 'true';
import {
  bootstrapApplicationDatabase,
  getInstallationLifecycleState,
  getStartupState,
  isBusinessApiReady,
  isStartupReady,
  registerBusinessReadyListener,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import {
  getActiveDb,
  getProviderStatus,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { isSqliteConnectionOpen } from './database/sqliteConnection.ts';
import {
  INITIAL_ADMIN_MIN_PASSWORD_LENGTH,
  validateInitialAdminPassword,
} from './database/providerBootstrap.ts';
import {
  issueHostBootstrapCredential,
  resetProvisioningServiceForTests,
} from './provisioning/provisioningService.ts';
import { readInstallationState } from './provisioning/installationLifecycle.ts';
import { ENTERPRISE_AUTH_PROVIDERS } from './provisioning/types.ts';
import { SecretManagementService } from './secrets/secretManagementService.ts';
import { EnvInjectedMasterKeyProtector } from './secrets/protectors.ts';
import {
  isAlertSchedulerRunning,
  startAlertScheduler,
  stopAlertScheduler,
} from './services/alertEngine.ts';
import {
  isReportSchedulerRunning,
  startReportScheduler,
  stopReportScheduler,
} from './services/reportGovernanceService.ts';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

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

test('Phase 5A.1-3: Secure 15-char admin provisioning (env & secret file), authenticated login, process-env clearing vs persistent-secret advisory, and existing admin preservation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p5a-admin-'));
  const dbPath = path.join(tmpDir, 'dev.db');
  const cfgPath = path.join(tmpDir, 'runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const secretFilePath = path.join(tmpDir, 'admin-pass.secret');
  const envPass = 'EnvBootAdmin#2026_Secure!';
  const filePass = 'FileBootAdmin#2026_Secure!';
  const origEnvPass = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  const origFileEnv = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE;
  const server = await startTestHttpServer();

  try {
    // 1a. Enforce 15-character minimum policy & predictable password rejection
    assert.equal(INITIAL_ADMIN_MIN_PASSWORD_LENGTH, 15);
    assert.throws(() => validateInitialAdminPassword('ShortPass#1234'), /at least 15 characters/i);
    assert.throws(() => validateInitialAdminPassword('InAsset@2026!Admin'), /predictable/i);
    assert.throws(() => validateInitialAdminPassword('123456789012345'), /predictable|character classes/i);
    assert.doesNotThrow(() => validateInitialAdminPassword(envPass));

    // 1b. Provision via INDOZUKI_INITIAL_ADMIN_PASSWORD + starter org
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = envPass;
    delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE;

    const boot1 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      seedStarterOrganization: true,
      skipSecretInit: true,
    });
    assert.equal(boot1.state, 'READY');
    assert.equal(boot1.businessApiReady, true);
    assert.equal(boot1.installationLifecycleState, 'PROVISIONED');
    assert.equal(boot1.seedSummary?.seededInitialAdmin, true);
    assert.equal(boot1.seedSummary?.credentialSource, 'ENV_VAR');
    assert.equal(
      process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD,
      undefined,
      'Active process env var must be cleared immediately after consumption'
    );
    assert.match(
      boot1.operatorCleanupAdvisory || '',
      /cleared from this Node\.js process environment.*MUST still remove the persistent environment secret/i
    );

    // Verify salted scrypt storage
    const db = getActiveDb();
    const adminRow = await db.queryOne<{ username: string; password_hash: string; role_code: string }>(
      "SELECT username, password_hash, role_code FROM users WHERE username = 'admin'"
    );
    assert.ok(adminRow);
    assert.equal(adminRow.role_code, 'Administrator');
    assert.ok(adminRow.password_hash.startsWith('scrypt$'));
    assert.ok(!adminRow.password_hash.includes(envPass));

    // 2. Successful authenticated login & business API access
    const loginRes = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: envPass },
    });
    assert.equal(loginRes.status, 200, loginRes.text);
    assert.ok(loginRes.json?.sessionToken);

    const companiesRes = await httpJson(server.port, 'GET', '/api/master/companies', {
      headers: {
        Authorization: `Bearer ${loginRes.json.sessionToken}`,
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    assert.equal(companiesRes.status, 200);
    assert.ok(Array.isArray(companiesRes.json) && companiesRes.json.length === 1);

    // 3. Existing administrator preservation across restart even if another bootstrap password is supplied
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = 'DifferentReplacement#2026!';
    const boot2 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(boot2.installationLifecycleState, 'PROVISIONED');
    assert.equal(boot2.installationMode, 'EXISTING_PROVISIONED');
    assert.equal(boot2.seedSummary?.seededInitialAdmin, false);
    assert.equal(
      Number((await getActiveDb().queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c),
      1,
      'Must NEVER create a second administrator on restart'
    );
    // Original password still logs in, replacement password rejected
    const loginOrig = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: envPass },
    });
    assert.equal(loginOrig.status, 200);
    const loginRepl = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: 'DifferentReplacement#2026!' },
    });
    assert.equal(loginRepl.status, 401);

    // 1c. Verify INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE provisioning on a separate isolated DB
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const dbFileMode = path.join(tmpDir, 'file-mode.db');
    const stateFileMode = path.join(tmpDir, 'file-mode-state.json');
    fs.writeFileSync(secretFilePath, `${filePass}\n`, { mode: 0o600 });
    process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE = secretFilePath;

    const bootFile = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbFileMode,
      installationStatePath: stateFileMode,
      skipSecretInit: true,
    });
    assert.equal(bootFile.installationLifecycleState, 'PROVISIONED');
    assert.equal(bootFile.seedSummary?.credentialSource, 'SECRET_FILE');
    assert.match(
      bootFile.operatorCleanupAdvisory || '',
      /does not delete host-mounted secret files.*MUST remove or unmount/i
    );
    assert.equal(fs.existsSync(secretFilePath), true, 'App must not delete host-mounted secret file');

    const fileLogin = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: filePass },
    });
    assert.equal(fileLogin.status, 200);
  } finally {
    if (origEnvPass === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = origEnvPass;
    if (origFileEnv === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD_FILE = origFileEnv;
    await server.close();
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5A.4 & 5A.9: Missing or wiped DB after prior provisioning enters RECOVERY_REQUIRED_MISSING_DB, blocks auto-reprovisioning & business APIs, enforces setup/recovery separation, and supports reattach or explicit fresh reprovision', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p5a-recovery-'));
  const dbPath = path.join(tmpDir, 'enterprise.db');
  const backupCopyPath = path.join(tmpDir, 'enterprise-backup.db');
  const cfgPath = path.join(tmpDir, 'runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const adminPass = 'EnterpriseVaultAdmin#2026!';
  const server = await startTestHttpServer();

  try {
    // 1. Provision an enterprise installation cleanly
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const initialBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      initialAdminPassword: adminPass,
      seedStarterOrganization: true,
      skipSecretInit: true,
    });
    assert.equal(initialBoot.installationLifecycleState, 'PROVISIONED');
    assert.equal(initialBoot.businessApiReady, true);

    // Create a clean offline backup copy before simulating DB loss
    await shutdownDatabaseProviders();
    fs.copyFileSync(dbPath, backupCopyPath);

    // 2. Simulate container recreation / storage loss: delete SQLite DB while installation-state.json persists
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    assert.equal(fs.existsSync(dbPath), false);

    // 3. Restart — even WITH an initialAdminPassword supplied — MUST fail closed into RECOVERY_REQUIRED_MISSING_DB
    //    and MUST NOT auto-create a fresh SQLite DB file!
    resetStartupStateForTests();
    const missingBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      initialAdminPassword: 'AttemptedAutoReprov#2026!',
      skipSecretInit: true,
    });
    assert.equal(missingBoot.state, 'RECOVERY_REQUIRED');
    assert.equal(missingBoot.installationLifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(missingBoot.businessApiReady, false);
    assert.equal(fs.existsSync(dbPath), false, 'Missing DB recovery must NOT auto-create a fresh SQLite file');
    assert.equal(isSqliteConnectionOpen(), false);

    // Ordinary business APIs and login MUST be blocked with HTTP 503 RECOVERY_REQUIRED_MISSING_DB
    const assetsBlocked = await httpJson(server.port, 'GET', '/api/assets');
    assert.equal(assetsBlocked.status, 503);
    assert.equal(assetsBlocked.json?.code, 'RECOVERY_REQUIRED_MISSING_DB');

    const loginBlocked = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPass },
    });
    assert.equal(loginBlocked.status, 503);
    assert.equal(loginBlocked.json?.code, 'RECOVERY_REQUIRED_MISSING_DB');

    // Public provisioning status reports non-sensitive recovery state
    const statusRes = await httpJson(server.port, 'GET', '/api/provisioning/status');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json?.lifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(statusRes.json?.setupAuthorizationAllowed, false);
    assert.equal(statusRes.json?.recoveryAuthorizationAllowed, true);
    assert.equal(statusRes.json?.supportedAuthProviders?.length, 4);

    // 4. Strict Setup vs Recovery Separation:
    //    - Setup credential cannot start setup in RECOVERY_REQUIRED_MISSING_DB (409)
    //    - Setup credential cannot start recovery (403 CREDENTIAL_SCOPE_MISMATCH)
    const setupCred = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 300, actorLabel: 'ops:setup' });
    const recoveryCred = issueHostBootstrapCredential({ scope: 'recovery', ttlSeconds: 300, actorLabel: 'ops:recovery' });

    const setupInRecovery = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred.token },
    });
    assert.equal(setupInRecovery.status, 409);
    assert.equal(setupInRecovery.json?.code, 'SETUP_NOT_ALLOWED_IN_CURRENT_STATE');

    const setupUsedForRecovery = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: setupCred.token },
    });
    assert.equal(setupUsedForRecovery.status, 403);
    assert.equal(setupUsedForRecovery.json?.code, 'CREDENTIAL_SCOPE_MISMATCH');

    // 5. Redeem valid recovery credential -> restricted recovery session
    const recovSessRes = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: recoveryCred.token },
    });
    assert.equal(recovSessRes.status, 200, recovSessRes.text);
    const recovToken = recovSessRes.json?.sessionToken as string;
    assert.ok(recovToken.startsWith('prov_recov_'));
    assert.equal(recovSessRes.json?.lifecycleState, 'RECOVERY_IN_PROGRESS');

    // Recovery token cannot be replayed
    const recovReplay = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: recoveryCred.token },
    });
    assert.equal(recovReplay.status, 409); // RECOVERY_IN_PROGRESS blocks second session

    // Recovery session CANNOT call setup/complete (403) and CANNOT call ordinary business API (503)
    const recovTriesSetup = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { Authorization: `Bearer ${recovToken}` },
      body: { adminPassword: 'RogueAdminPass#2026!' },
    });
    assert.equal(recovTriesSetup.status, 403);
    assert.equal(recovTriesSetup.json?.code, 'PROVISIONING_SESSION_SCOPE_MISMATCH');

    const recovTriesAssets = await httpJson(server.port, 'GET', '/api/assets', {
      headers: { Authorization: `Bearer ${recovToken}` },
    });
    assert.equal(recovTriesAssets.status, 503);

    // Recovery diagnostics work cleanly and expose zero secrets
    const diagRes = await httpJson(server.port, 'GET', '/api/provisioning/recovery/diagnostics', {
      headers: { Authorization: `Bearer ${recovToken}` },
    });
    assert.equal(diagRes.status, 200);
    assert.equal(diagRes.json?.databaseTargetExists, false);
    assert.equal(diagRes.json?.preRecoveryState, 'RECOVERY_REQUIRED_MISSING_DB');

    // Reattach fails while file is still missing
    const reattachFail = await httpJson(server.port, 'POST', '/api/provisioning/recovery/action', {
      headers: { Authorization: `Bearer ${recovToken}` },
      body: { action: 'VERIFY_AND_REATTACH_DATABASE', reason: 'Testing missing DB check' },
    });
    assert.equal(reattachFail.status, 409);

    // 6. Operator restores SQLite backup -> VERIFY_AND_REATTACH_DATABASE verifies users and restores PROVISIONED!
    fs.copyFileSync(backupCopyPath, dbPath);
    const reattachOk = await httpJson(server.port, 'POST', '/api/provisioning/recovery/action', {
      headers: { Authorization: `Bearer ${recovToken}` },
      body: { action: 'VERIFY_AND_REATTACH_DATABASE', reason: 'Restored verified SQLite backup' },
    });
    assert.equal(reattachOk.status, 200, reattachOk.text);
    assert.equal(reattachOk.json?.lifecycleState, 'PROVISIONED');
    assert.equal(reattachOk.json?.businessApiReady, true);

    // Recovery session is revoked on completion and CANNOT access ordinary business routes (401)
    const revokedRecovOnBusiness = await httpJson(server.port, 'GET', '/api/assets', {
      headers: { Authorization: `Bearer ${recovToken}` },
    });
    assert.equal(revokedRecovOnBusiness.status, 401);

    // Original admin can immediately log in again!
    const restoredLogin = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPass },
    });
    assert.equal(restoredLogin.status, 200);
  } finally {
    await server.close();
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5A.5, 5A.8, 5A.9b & 5A.10: Disposable dev vs new install, setup expiry & replay across restart, interrupted setup recovery, restricted setup session & 4 agreed auth providers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p5a-setup-'));
  const dbPath = path.join(tmpDir, 'fresh-setup.db');
  const cfgPath = path.join(tmpDir, 'runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const devDbPath = path.join(tmpDir, 'dev-disposable.db');
  const devStatePath = path.join(tmpDir, 'dev-disposable-state.json');
  const server = await startTestHttpServer();

  try {
    // 5A.5: Explicitly authorized disposable development installation
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const devBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: devDbPath,
      installationStatePath: devStatePath,
      allowDisposableDevInstall: true,
      skipSecretInit: true,
    });
    assert.equal(devBoot.installationLifecycleState, 'DEV_DISPOSABLE_UNPROVISIONED');
    assert.equal(devBoot.environmentMode, 'DISPOSABLE_DEVELOPMENT');
    assert.equal(devBoot.businessApiReady, false);

    // 5A.8 & 5A.10: Genuinely new installation awaits host-authorized setup
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const newBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      allowDisposableDevInstall: false,
      skipSecretInit: true,
    });
    assert.equal(newBoot.state, 'READY');
    assert.equal(newBoot.installationLifecycleState, 'NEW_UNPROVISIONED');
    assert.equal(newBoot.businessApiReady, false);

    // Business APIs blocked with 503 PROVISIONING_REQUIRED
    const blockedAssets = await httpJson(server.port, 'GET', '/api/assets');
    assert.equal(blockedAssets.status, 503);
    assert.equal(blockedAssets.json?.code, 'PROVISIONING_REQUIRED');

    // Verify all 4 agreed auth providers are surfaced
    const statusRes = await httpJson(server.port, 'GET', '/api/provisioning/status');
    assert.equal(statusRes.status, 200);
    assert.deepEqual(
      statusRes.json?.supportedAuthProviders?.map((p: any) => p.id),
      ENTERPRISE_AUTH_PROVIDERS.map((p) => p.id)
    );

    // 5A.8a: Expired setup credential is rejected (401 CREDENTIAL_EXPIRED)
    const shortCred = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 1, actorLabel: 'ops:expiring' });
    await new Promise((r) => setTimeout(r, 1150));
    const expiredRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: shortCred.token },
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.json?.code, 'CREDENTIAL_EXPIRED');

    // 5A.8b: Recovery credential rejected on setup endpoint (403 CREDENTIAL_SCOPE_MISMATCH)
    const recCred = issueHostBootstrapCredential({ scope: 'recovery', ttlSeconds: 300 });
    const wrongScopeRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: recCred.token },
    });
    assert.equal(wrongScopeRes.status, 403);
    assert.equal(wrongScopeRes.json?.code, 'CREDENTIAL_SCOPE_MISMATCH');

    // 5A.9b: Start setup session, then simulate server crash/restart -> detects INTERRUPTED_INSTALLATION!
    const setupCred1 = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 300, actorLabel: 'ops:setup1' });
    const sess1Res = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred1.token },
    });
    assert.equal(sess1Res.status, 200, sess1Res.text);
    assert.equal(sess1Res.json?.lifecycleState, 'SETUP_IN_PROGRESS');

    // Simulate process restart without completing setup
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const interruptedBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(interruptedBoot.installationLifecycleState, 'INTERRUPTED_INSTALLATION');
    assert.equal(interruptedBoot.businessApiReady, false);

    // Replaying setupCred1 across restart MUST fail with 401 CREDENTIAL_ALREADY_USED!
    const replayAcrossRestart = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred1.token },
    });
    assert.equal(replayAcrossRestart.status, 401);
    assert.equal(replayAcrossRestart.json?.code, 'CREDENTIAL_ALREADY_USED');

    // Issue fresh setup credential to resume & complete setup cleanly
    const setupCred2 = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 300, actorLabel: 'ops:setup2' });
    const sess2Res = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred2.token },
    });
    assert.equal(sess2Res.status, 200, sess2Res.text);
    const setupToken = sess2Res.json.sessionToken as string;
    assert.ok(setupToken.startsWith('prov_setup_'));

    // Concurrent second setup session blocked (409)
    const setupCred3 = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 300 });
    const concurrentSess = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred3.token },
    });
    assert.equal(concurrentSess.status, 409);

    // Setup session CANNOT access recovery diagnostics (403)
    const setupTriesRecov = await httpJson(server.port, 'GET', '/api/provisioning/recovery/diagnostics', {
      headers: { Authorization: `Bearer ${setupToken}` },
    });
    assert.equal(setupTriesRecov.status, 403);
    assert.equal(setupTriesRecov.json?.code, 'PROVISIONING_SESSION_SCOPE_MISMATCH');

    // Setup rejects unsupported auth provider ID (400) and weak <15 char password (400)
    const badProviderRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { Authorization: `Bearer ${setupToken}` },
      body: {
        adminUsername: 'admin',
        adminPassword: 'ValidEnterpriseSetup#2026!',
        enabledAuthProviders: ['GOOGLE_OAUTH_INVALID'],
      },
    });
    assert.equal(badProviderRes.status, 400);
    assert.equal(badProviderRes.json?.code, 'UNSUPPORTED_AUTH_PROVIDER');

    const weakPassRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { Authorization: `Bearer ${setupToken}` },
      body: {
        adminUsername: 'admin',
        adminPassword: 'TooShort#12',
        enabledAuthProviders: ['LOCAL_AUTH'],
      },
    });
    assert.equal(weakPassRes.status, 400);
    assert.equal(weakPassRes.json?.code, 'WEAK_ADMIN_PASSWORD');

    // Complete setup with valid 15+ char password and agreed enterprise auth providers
    const setupPass = 'CompletedEnterpriseSetup#2026!';
    const completeRes = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { Authorization: `Bearer ${setupToken}` },
      body: {
        adminUsername: 'admin',
        adminDisplayName: 'Enterprise System Admin',
        adminPassword: setupPass,
        enabledAuthProviders: ['IIS_WINDOWS_AUTH', 'MICROSOFT_ENTRA_OIDC', 'ADFS_OIDC', 'LOCAL_AUTH'],
        seedStarterOrganization: true,
      },
    });
    assert.equal(completeRes.status, 200, completeRes.text);
    assert.equal(completeRes.json?.lifecycleState, 'PROVISIONED');
    assert.deepEqual(completeRes.json?.enabledAuthProviders, [
      'IIS_WINDOWS_AUTH',
      'MICROSOFT_ENTRA_OIDC',
      'ADFS_OIDC',
      'LOCAL_AUTH',
    ]);

    // Setup session is revoked immediately and cannot access business routes (401)
    const setupTokenOnBusiness = await httpJson(server.port, 'GET', '/api/assets', {
      headers: { Authorization: `Bearer ${setupToken}` },
    });
    assert.equal(setupTokenOnBusiness.status, 401);

    // Further setup attempts are permanently blocked (409)
    const postProvSetup = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred3.token },
    });
    assert.equal(postProvSetup.status, 409);

    // Provisioned admin logs in cleanly
    const loginAfterSetup = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: setupPass },
    });
    assert.equal(loginAfterSetup.status, 200);
    assert.ok(loginAfterSetup.json?.sessionToken);

    // 5A.11: Repeated restart remains PROVISIONED & idempotent
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const reboot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(reboot.installationLifecycleState, 'PROVISIONED');
    assert.equal(reboot.installationMode, 'EXISTING_PROVISIONED');
    assert.equal(reboot.businessApiReady, true);
    assert.equal(
      Number((await getActiveDb().queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c),
      1
    );
  } finally {
    await server.close();
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5A.6 & 5A.7: Locked isolated vault fails closed without modifying vault artifacts; invalid provider config fails closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p5a-vault-'));
  const vaultDataDir = path.join(tmpDir, 'vault-data');
  const dbPath = path.join(tmpDir, 'vault-test.db');
  const cfgPath = path.join(tmpDir, 'runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const server = await startTestHttpServer();

  try {
    // 1. Create an isolated temporary vault under key A, then reopen under mismatched key B -> LOCKED_RECOVERY_REQUIRED
    const keyA = crypto.randomBytes(32).toString('hex');
    const keyB = crypto.randomBytes(32).toString('hex');
    const svcA = new SecretManagementService({
      dataDir: vaultDataDir,
      protector: new EnvInjectedMasterKeyProtector({ masterSecret: keyA }),
    });
    const initA = await svcA.initialize('test:init');
    assert.equal(initA.vaultState, 'HEALTHY');

    const manifestBeforeHash = sha256File(svcA.keyringPath);
    const vaultBeforeHash = sha256File(svcA.vaultPath);

    // Reopen with wrong/lost key -> MUST fail closed and MUST NOT modify manifest or vault files
    const svcLocked = new SecretManagementService({
      dataDir: vaultDataDir,
      protector: new EnvInjectedMasterKeyProtector({ masterSecret: keyB }),
    });
    const lockedStatus = await svcLocked.initialize('test:locked-boot');
    assert.equal(lockedStatus.vaultState, 'LOCKED_RECOVERY_REQUIRED');
    assert.equal(sha256File(svcA.keyringPath), manifestBeforeHash, 'Locked keyring manifest must remain unmodified');
    assert.equal(sha256File(svcA.vaultPath), vaultBeforeHash, 'Locked vault file must remain unmodified');

    // 2. Startup bootstrap with locked vault (requireHealthyVault: true) enters RECOVERY_REQUIRED_VAULT_LOCKED
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const lockedBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
      vaultStatusOverride: {
        vaultState: lockedStatus.vaultState,
        storedSecretsCount: lockedStatus.totalSecrets,
      },
      requireHealthyVault: true,
    });
    assert.equal(lockedBoot.state, 'RECOVERY_REQUIRED');
    assert.equal(lockedBoot.installationLifecycleState, 'RECOVERY_REQUIRED_VAULT_LOCKED');
    assert.equal(lockedBoot.vaultRecoveryRequired, true);
    assert.equal(lockedBoot.businessApiReady, false);

    // Business APIs blocked with 503 RECOVERY_REQUIRED_VAULT_LOCKED
    const blockedRes = await httpJson(server.port, 'GET', '/api/assets');
    assert.equal(blockedRes.status, 503);
    assert.equal(blockedRes.json?.code, 'RECOVERY_REQUIRED_VAULT_LOCKED');

    // Fresh DB reprovisioning CANNOT unlock or override a locked vault (409 VAULT_RECOVERY_SEPARATE)
    const recCred = issueHostBootstrapCredential({ scope: 'recovery', ttlSeconds: 300 });
    const recSess = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: recCred.token },
    });
    assert.equal(recSess.status, 200);
    const blockedVaultReprov = await httpJson(server.port, 'POST', '/api/provisioning/recovery/action', {
      headers: { Authorization: `Bearer ${recSess.json.sessionToken}` },
      body: {
        action: 'AUTHORIZE_FRESH_REPROVISION',
        confirmReprovision: 'AUTHORIZE_FRESH_REPROVISION',
        reason: 'Attempting to bypass locked vault recovery',
      },
    });
    assert.equal(blockedVaultReprov.status, 409);
    assert.equal(blockedVaultReprov.json?.code, 'VAULT_RECOVERY_SEPARATE');
    assert.equal(sha256File(svcA.keyringPath), manifestBeforeHash);
    assert.equal(sha256File(svcA.vaultPath), vaultBeforeHash);

    // 3. Invalid provider configuration fails closed without creating SQLite
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const badCfgPath = path.join(tmpDir, 'bad-provider.json');
    const untouchedSqlite = path.join(tmpDir, 'should-not-create.db');
    fs.writeFileSync(badCfgPath, JSON.stringify({ activeProvider: 'postgres_unsupported' }), 'utf8');
    await assert.rejects(
      () =>
        bootstrapApplicationDatabase({
          configPath: badCfgPath,
          sqliteDbPath: untouchedSqlite,
          installationStatePath: path.join(tmpDir, 'bad-state.json'),
          skipSecretInit: true,
        }),
      /Invalid activeProvider/i
    );
    assert.equal(getStartupState(), 'FAILED');
    assert.equal(isBusinessApiReady(), false);
    assert.equal(fs.existsSync(untouchedSqlite), false);
  } finally {
    await server.close();
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5A.12: Provider lifecycle, business-ready listener, and background scheduler safety', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p5a-sched-'));
  const dbPath = path.join(tmpDir, 'sched.db');
  const cfgPath = path.join(tmpDir, 'runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');

  let listenerFiredCount = 0;
  const unregister = registerBusinessReadyListener(() => {
    listenerFiredCount++;
    if (isBusinessApiReady()) {
      startAlertScheduler();
      startReportScheduler();
    }
  });

  try {
    stopAlertScheduler();
    stopReportScheduler();
    await shutdownDatabaseProviders();
    resetStartupStateForTests();

    // 1. Unprovisioned boot: DB startup READY, but businessApiReady is FALSE -> schedulers MUST NOT start
    const unprovBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(isStartupReady(), true);
    assert.equal(isBusinessApiReady(), false);
    assert.equal(unprovBoot.installationLifecycleState, 'NEW_UNPROVISIONED');
    assert.equal(listenerFiredCount, 0);
    assert.equal(isAlertSchedulerRunning(), false);
    assert.equal(isReportSchedulerRunning(), false);

    // 2. Provisioned boot -> businessReadyListener fires and starts schedulers cleanly
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const provBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      initialAdminPassword: 'SchedulerAdminPass#2026!',
      skipSecretInit: true,
    });
    assert.equal(provBoot.businessApiReady, true);
    assert.equal(getInstallationLifecycleState(), 'PROVISIONED');
    assert.equal(listenerFiredCount, 1);
    assert.equal(isAlertSchedulerRunning(), true);
    assert.equal(isReportSchedulerRunning(), true);

    // 3. Clean scheduler stop + provider shutdown leaves zero active timers or open SQLite handles
    stopAlertScheduler();
    stopReportScheduler();
    await shutdownDatabaseProviders();
    assert.equal(isAlertSchedulerRunning(), false);
    assert.equal(isReportSchedulerRunning(), false);
    assert.equal(getProviderStatus(), 'UNINITIALIZED');
    assert.equal(isSqliteConnectionOpen(), false);

    // Verify durable installation-state.json preserved cleanly on disk
    const persisted = readInstallationState(statePath);
    assert.ok(persisted);
    assert.equal(persisted.state, 'PROVISIONED');
    assert.equal(persisted.hasCompletedProvisioning, true);
  } finally {
    unregister();
    stopAlertScheduler();
    stopReportScheduler();
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    resetProvisioningServiceForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 5A.4b & 5A.9c: Wiped 0-user DB after prior provisioning triggers RECOVERY_REQUIRED_MISSING_DB, and AUTHORIZE_FRESH_REPROVISION requires explicit confirmation + separate setup credential', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p5a-wiped-'));
  const dbPath = path.join(tmpDir, 'wiped.db');
  const cfgPath = path.join(tmpDir, 'runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const server = await startTestHttpServer();

  try {
    // 1. Provision cleanly
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const boot1 = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      initialAdminPassword: 'InitialWipedTestAdmin#2026!',
      skipSecretInit: true,
    });
    assert.equal(boot1.installationLifecycleState, 'PROVISIONED');

    // 2. Simulate external wipe: delete all rows from users table while leaving DB file & installation-state.json present
    await getActiveDb().execute('DELETE FROM rbac_audit_events');
    await getActiveDb().execute('DELETE FROM rbac_user_role_assignments');
    await getActiveDb().execute('DELETE FROM audit_logs');
    await getActiveDb().execute('DELETE FROM users');
    await shutdownDatabaseProviders();
    resetStartupStateForTests();

    // 3. Restart even WITH an initialAdminPassword -> MUST detect wiped DB and block automatic reprovisioning
    const wipedBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      initialAdminPassword: 'BlockedAutoRecreate#2026!',
      skipSecretInit: true,
    });
    assert.equal(wipedBoot.state, 'RECOVERY_REQUIRED');
    assert.equal(wipedBoot.installationLifecycleState, 'RECOVERY_REQUIRED_MISSING_DB');
    assert.equal(wipedBoot.businessApiReady, false);
    assert.equal(
      Number((await getActiveDb().queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c),
      0,
      'Must NOT auto-reprovision an administrator on a wiped DB'
    );

    // 4. Authorize recovery session -> AUTHORIZE_FRESH_REPROVISION requires explicit confirmation & reason
    const recCred = issueHostBootstrapCredential({ scope: 'recovery', ttlSeconds: 300, actorLabel: 'ops:reprov' });
    const recSess = await httpJson(server.port, 'POST', '/api/provisioning/recovery/session', {
      body: { recoveryToken: recCred.token },
    });
    assert.equal(recSess.status, 200);
    const recToken = recSess.json.sessionToken as string;

    const missingConfirm = await httpJson(server.port, 'POST', '/api/provisioning/recovery/action', {
      headers: { Authorization: `Bearer ${recToken}` },
      body: { action: 'AUTHORIZE_FRESH_REPROVISION', reason: 'Verified total DB loss in incident INC-991' },
    });
    assert.equal(missingConfirm.status, 400);
    assert.equal(missingConfirm.json?.code, 'REPROVISION_CONFIRMATION_REQUIRED');

    const okReprov = await httpJson(server.port, 'POST', '/api/provisioning/recovery/action', {
      headers: { Authorization: `Bearer ${recToken}` },
      body: {
        action: 'AUTHORIZE_FRESH_REPROVISION',
        confirmReprovision: 'AUTHORIZE_FRESH_REPROVISION',
        reason: 'Verified total DB loss in incident INC-991; approved fresh installation',
      },
    });
    assert.equal(okReprov.status, 200, okReprov.text);
    assert.equal(okReprov.json?.lifecycleState, 'NEW_UNPROVISIONED');
    assert.equal(okReprov.json?.businessApiReady, false);

    // Recovery NEVER created an admin; a separate setup credential is still required
    assert.equal(
      Number((await getActiveDb().queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c),
      0
    );
    const persistedAfterReprov = readInstallationState(statePath);
    assert.ok(persistedAfterReprov);
    assert.equal(persistedAfterReprov.hasCompletedProvisioning, false);
    assert.ok(
      persistedAfterReprov.recoveryHistory.some((h) => h.action === 'AUTHORIZE_FRESH_REPROVISION')
    );

    // 5. Complete setup using a separate host-authorized setup credential
    const setupCred = issueHostBootstrapCredential({ scope: 'setup', ttlSeconds: 300, actorLabel: 'ops:fresh-setup' });
    const setupSess = await httpJson(server.port, 'POST', '/api/provisioning/setup/session', {
      body: { bootstrapToken: setupCred.token },
    });
    assert.equal(setupSess.status, 200, setupSess.text);

    const newAdminPass = 'PostRecoveryFreshAdmin#2026!';
    const finish = await httpJson(server.port, 'POST', '/api/provisioning/setup/complete', {
      headers: { Authorization: `Bearer ${setupSess.json.sessionToken}` },
      body: {
        adminUsername: 'admin',
        adminPassword: newAdminPass,
        enabledAuthProviders: ['LOCAL_AUTH', 'IIS_WINDOWS_AUTH'],
      },
    });
    assert.equal(finish.status, 200, finish.text);
    assert.equal(finish.json?.lifecycleState, 'PROVISIONED');

    const login = await httpJson(server.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: newAdminPass },
    });
    assert.equal(login.status, 200);
  } finally {
    await server.close();
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    resetProvisioningServiceForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
