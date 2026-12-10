/**
 * AssetPlus Enterprise Edition — Wave 4 Enterprise Authentication & Identity Mapping Test Suite
 *
 * Covers all 7 prioritized Wave 4 security & integration areas strictly inside isolated temporary
 * directories, isolated SQLite databases, isolated Secret Vaults, and simulated OIDC IdPs:
 *  1. Local Authentication preservation, session rotation, legacy AD bypass rejection, & Emergency Admin recovery
 *  2. IIS Windows Authentication anti-spoofing, HMAC-SHA256 trusted proxy channel, & unmapped/disabled controls
 *  3. Microsoft Entra ID OIDC end-to-end (SSRF blocking, discovery, Auth Code + PKCE S256, replay, nonce/aud/exp/tid, JWKS rotation, token discard)
 *  4. AD FS OIDC end-to-end via shared OIDC engine (HTTPS enforcement, discovery, Auth Code + PKCE, immutable subject mapping)
 *  5. External Identity Mapping, conflict/duplicate prevention, unauthorized linking prevention, & immediate session revocation
 *  6. Administrator lockout protection, provider disablement session revocation, & zero Vault secret exposure
 *  7. Centralized Enterprise RBAC enforcement after external authentication (company-scoped access isolation)
 *
 * NEVER modifies operational `data/inasset.db`, operational backups, or operational Secret Vault files.
 *
 * Run with:
 *   npx tsx --test server/wave4EnterpriseAuth.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

process.env.INASSET_SKIP_AUTO_START = 'true';

import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import {
  SQLITE_MIGRATIONS,
  MSSQL_MIGRATIONS,
  runPendingMigrations,
} from './database/versionedMigrations.ts';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import {
  getActiveDb,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import {
  configureDefaultSecretManagementService,
  initializeSecretManagementService,
} from './secrets/secretManagementService.ts';
import { LinuxOsKeystoreProtector } from './secrets/protectors.ts';
import { hashPassword } from './middleware/authMiddleware.ts';
import {
  assignRoleToUserInTx,
  ensureEnterpriseRbacSeeded,
} from './rbac/rbacSeedAndMigration.ts';
import { computeIisProxyHmacSignature } from './auth/iisWindowsAuthService.ts';
import { setOidcTestFetchOverrideForTests } from './auth/oidcService.ts';
import { validateOidcEndpointUrl } from './auth/oidcSecurity.ts';

function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  options?: { body?: any; headers?: Record<string, string> }
): Promise<{ status: number; json: any; text: string; headers: http.IncomingHttpHeaders }> {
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
          resolve({ status: res.statusCode || 0, json, text, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

let cachedCreateApp: (() => any) | null = null;
async function startIsolatedTestEnv() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave4-test-'));
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'wave4-isolated.db');
  const cfgPath = path.join(dataDir, 'runtime-config.json');
  const statePath = path.join(dataDir, 'installation-state.json');
  const vaultKeystoreDir = fs.mkdtempSync(path.join(os.homedir(), '.inasset-w4-ks-'));

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  setOidcTestFetchOverrideForTests(null);

  const rawSqlite = new DatabaseSync(dbPath);
  rawSqlite.exec('PRAGMA foreign_keys = ON;');
  const db = new SqliteDatabaseProvider(rawSqlite, dbPath, true);
  await runPendingMigrations(db);
  await ensureEnterpriseRbacSeeded(db);

  // Seed currency & 2 companies
  const nowIso = new Date().toISOString();
  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('USD', 'US Dollar', 2, 1)`
  );
  const c1 = await db.executeInsert(
    `INSERT INTO companies (code, name, base_currency_code, fiscal_year_start_month, is_active, created_at, updated_at)
     VALUES ('CORP1', 'Alpha Holdings Ltd', 'USD', 4, 1, ?, ?)`,
    [nowIso, nowIso]
  );
  const c2 = await db.executeInsert(
    `INSERT INTO companies (code, name, base_currency_code, fiscal_year_start_month, is_active, created_at, updated_at)
     VALUES ('CORP2', 'Beta Manufacturing Inc', 'USD', 4, 1, ?, ?)`,
    [nowIso, nowIso]
  );

  // Create 4 test users: Global Admin, Company1 Admin, Company1 Viewer, Disabled User
  const adminPw = 'AdminWave4#Pass2026!';
  const userPw = 'UserWave4#Pass2026!';
  const adminId = await db.executeInsert(
    `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, is_emergency_admin, created_at, updated_at)
     VALUES ('admin', 'Global Administrator', 'admin@alpha.corp', ?, 'Administrator', ?, 1, 1, ?, ?)`,
    [hashPassword(adminPw), Number(c1), nowIso, nowIso]
  );
  const compAdminId = await db.executeInsert(
    `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, is_emergency_admin, created_at, updated_at)
     VALUES ('c1admin', 'Company 1 Admin', 'c1admin@alpha.corp', ?, 'AssetManager', ?, 1, 0, ?, ?)`,
    [hashPassword(userPw), Number(c1), nowIso, nowIso]
  );
  const viewerId = await db.executeInsert(
    `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, is_emergency_admin, created_at, updated_at)
     VALUES ('jdoe', 'Jane Doe (CORP1 Viewer)', 'jdoe@alpha.corp', ?, 'Viewer', ?, 1, 0, ?, ?)`,
    [hashPassword(userPw), Number(c1), nowIso, nowIso]
  );
  const disabledId = await db.executeInsert(
    `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, is_emergency_admin, created_at, updated_at)
     VALUES ('disabled_user', 'Disabled User', 'disabled@alpha.corp', ?, 'Viewer', ?, 0, 0, ?, ?)`,
    [hashPassword(userPw), Number(c1), nowIso, nowIso]
  );

  // Assign Enterprise RBAC roles
  await db.withTransaction(async (tx) => {
    await assignRoleToUserInTx(tx, {
      userId: Number(adminId),
      roleCode: 'GLOBAL_ADMIN',
      scopeType: 'GLOBAL',
      companyId: null,
    });
    await assignRoleToUserInTx(tx, {
      userId: Number(compAdminId),
      roleCode: 'COMPANY_ADMIN',
      scopeType: 'COMPANY',
      companyId: Number(c1),
    });
    await assignRoleToUserInTx(tx, {
      userId: Number(viewerId),
      roleCode: 'VIEWER',
      scopeType: 'COMPANY',
      companyId: Number(c1),
    });
    await assignRoleToUserInTx(tx, {
      userId: Number(disabledId),
      roleCode: 'VIEWER',
      scopeType: 'COMPANY',
      companyId: Number(c1),
    });
  });

  await db.close();

  // Bootstrap active runtime registry strictly against isolated test paths
  const boot = await bootstrapApplicationDatabase({
    configPath: cfgPath,
    sqliteDbPath: dbPath,
    installationStatePath: statePath,
    keystoreDir: vaultKeystoreDir,
  });
  assert.equal(
    boot.businessApiReady,
    true,
    `Expected isolated DB ready, got ${boot.installationLifecycleState}`
  );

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
    tempRoot,
    dbPath,
    companies: { c1: Number(c1), c2: Number(c2) },
    users: {
      adminId: Number(adminId),
      compAdminId: Number(compAdminId),
      viewerId: Number(viewerId),
      disabledId: Number(disabledId),
    },
    passwords: { adminPw, userPw },
    async cleanup() {
      setOidcTestFetchOverrideForTests(null);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownDatabaseProviders();
      configureDefaultSecretManagementService(null);
      fs.rmSync(tempRoot, { recursive: true, force: true });
      fs.rmSync(vaultKeystoreDir, { recursive: true, force: true });
    },
  };
}

/**
 * Helper: Creates a simulated OIDC Identity Provider with real RSA signing keys,
 * real PKCE S256 verification, real key rotation (rotateKey), and configurable fault injection.
 */
async function createSimulatedOidcIdp(opts: {
  issuer: string;
  baseUrl: string;
  clientId: string;
  expectedClientSecret: string;
}) {
  let keyVersion = 1;
  let currentKeyPair = await generateKeyPair('RS256', { extractable: true });
  let currentJwk = { ...(await exportJWK(currentKeyPair.publicKey)), kid: 'key-v1', use: 'sig', alg: 'RS256' };
  const activeJwks: any[] = [currentJwk];

  const issuedCodes = new Map<
    string,
    {
      nonce: string;
      codeChallenge?: string | null;
      claims: Record<string, any>;
      overrideAud?: string;
      overrideExpSeconds?: number;
      overrideNonce?: string;
    }
  >();

  const discoveryUrl = `${opts.baseUrl}/.well-known/openid-configuration`;
  const tokenEndpoint = `${opts.baseUrl}/oauth2/v2.0/token`;
  const authEndpoint = `${opts.baseUrl}/oauth2/v2.0/authorize`;
  const jwksUri = `${opts.baseUrl}/discovery/v2.0/keys`;
  const endSessionEndpoint = `${opts.baseUrl}/oauth2/v2.0/logout`;

  return {
    discoveryUrl,
    jwksUri,
    endSessionEndpoint,
    async rotateSigningKey() {
      keyVersion += 1;
      currentKeyPair = await generateKeyPair('RS256', { extractable: true });
      currentJwk = {
        ...(await exportJWK(currentKeyPair.publicKey)),
        kid: `key-v${keyVersion}`,
        use: 'sig',
        alg: 'RS256',
      };
      activeJwks.splice(0, activeJwks.length, currentJwk);
      return currentJwk.kid;
    },
    mintAuthorizationCode(params: {
      nonce: string;
      codeChallenge?: string | null;
      claims: Record<string, any>;
      overrideAud?: string;
      overrideExpSeconds?: number;
      overrideNonce?: string;
    }): string {
      const code = `code_${crypto.randomBytes(12).toString('hex')}`;
      issuedCodes.set(code, params);
      return code;
    },
    createFetchHandler(): typeof globalThis.fetch {
      return async (input: any, init?: RequestInit): Promise<globalThis.Response> => {
        const url = typeof input === 'string' ? input : input?.url || String(input);

        if (url === discoveryUrl) {
          return new Response(
            JSON.stringify({
              issuer: opts.issuer,
              authorization_endpoint: authEndpoint,
              token_endpoint: tokenEndpoint,
              jwks_uri: jwksUri,
              end_session_endpoint: endSessionEndpoint,
              code_challenge_methods_supported: ['S256'],
              id_token_signing_alg_values_supported: ['RS256'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (url === jwksUri) {
          return new Response(JSON.stringify({ keys: activeJwks }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url === tokenEndpoint && init?.method === 'POST') {
          const bodyStr = String(init.body || '');
          const params = new URLSearchParams(bodyStr);
          const code = params.get('code') || '';
          const clientId = params.get('client_id') || '';
          const clientSecret = params.get('client_secret') || '';
          const codeVerifier = params.get('code_verifier') || '';

          if (clientId !== opts.clientId || clientSecret !== opts.expectedClientSecret) {
            return new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 });
          }

          const record = issuedCodes.get(code);
          if (!record) {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
          }
          issuedCodes.delete(code);

          // Verify PKCE S256 strictly!
          if (record.codeChallenge) {
            const expectedChallenge = crypto
              .createHash('sha256')
              .update(codeVerifier, 'utf8')
              .digest('base64url');
            if (expectedChallenge !== record.codeChallenge) {
              return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE mismatch' }), {
                status: 400,
              });
            }
          }

          const nowSec = Math.floor(Date.now() / 1000);
          const expSec = record.overrideExpSeconds ?? nowSec + 300;
          const idToken = await new SignJWT({
            ...record.claims,
            nonce: record.overrideNonce !== undefined ? record.overrideNonce : record.nonce,
          })
            .setProtectedHeader({ alg: 'RS256', kid: currentJwk.kid, typ: 'JWT' })
            .setIssuer(opts.issuer)
            .setAudience(record.overrideAud || opts.clientId)
            .setIssuedAt(nowSec)
            .setExpirationTime(expSec)
            .sign(currentKeyPair.privateKey);

          return new Response(
            JSON.stringify({
              token_type: 'Bearer',
              id_token: idToken,
              access_token: 'provider-access-token-must-be-discarded',
              refresh_token: 'provider-refresh-token-must-be-discarded',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(JSON.stringify({ error: `Unexpected mock OIDC URL: ${url}` }), {
          status: 404,
        });
      };
    },
  };
}

// =============================================================================
// TEST 0: Migration Parity & OIDC SSRF Protection
// =============================================================================
test('Wave 4 Migration 2026.11.011 parity & OIDC SSRF endpoint validation', async () => {
  assert.ok(SQLITE_MIGRATIONS.some((m) => m.version === '2026.11.011'));
  assert.ok(MSSQL_MIGRATIONS.some((m) => m.version === '2026.11.011'));
  assert.equal(SQLITE_MIGRATIONS.length, MSSQL_MIGRATIONS.length);

  // SSRF & protocol hardening: reject HTTP, loopback, cloud metadata, and untrusted Entra host
  await assert.rejects(() =>
    validateOidcEndpointUrl('http://login.microsoftonline.com/tenant/v2.0', 'MICROSOFT_ENTRA_OIDC')
  );
  await assert.rejects(() =>
    validateOidcEndpointUrl('https://169.254.169.254/latest/meta-data/', 'ADFS_OIDC')
  );
  await assert.rejects(() =>
    validateOidcEndpointUrl('https://127.0.0.1/adfs/.well-known/openid-configuration', 'ADFS_OIDC')
  );
  await assert.rejects(() =>
    validateOidcEndpointUrl('https://evil.attacker.example/v2.0', 'MICROSOFT_ENTRA_OIDC')
  );
  await assert.rejects(() =>
    validateOidcEndpointUrl('https://localhost/adfs', 'ADFS_OIDC')
  );
});

// =============================================================================
// TEST 1: Local Authentication, Session Rotation, Legacy AD Reject & Emergency Admin
// =============================================================================
test('Wave 4B: Local Auth preservation, session rotation, legacy AD password rejection & Emergency Admin', async () => {
  const env = await startIsolatedTestEnv();
  try {
    // Public discovery returns ONLY LOCAL_AUTH enabled initially
    const disc = await httpRequest(env.port, 'GET', '/api/auth/providers');
    assert.equal(disc.status, 200);
    assert.equal(disc.json.providers.length, 1);
    assert.equal(disc.json.providers[0].providerId, 'LOCAL_AUTH');
    assert.equal(disc.json.providers[0].configStatus, 'LIVE_VERIFIED');

    // Legacy unverified AD password mode must be strictly rejected
    const legacyAd = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw, auth_type: 'ACTIVE_DIRECTORY' },
    });
    assert.equal(legacyAd.status, 400);

    // Local login succeeds
    const login1 = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    assert.equal(login1.status, 200);
    assert.ok(login1.json.sessionToken);

    // Re-login with old bearer token rotates & revokes the old token (blocks session fixation)
    const login2 = await httpRequest(env.port, 'POST', '/api/auth/login', {
      headers: { Authorization: `Bearer ${login1.json.sessionToken}` },
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    assert.equal(login2.status, 200);
    assert.notEqual(login2.json.sessionToken, login1.json.sessionToken);

    const oldTokenCheck = await httpRequest(env.port, 'GET', '/api/admin/auth/providers', {
      headers: { Authorization: `Bearer ${login1.json.sessionToken}` },
    });
    assert.equal(oldTokenCheck.status, 401, 'Prior session token must be invalidated on re-login');

    const newTokenCheck = await httpRequest(env.port, 'GET', '/api/auth/me', {
      headers: { Authorization: `Bearer ${login2.json.sessionToken}` },
    });
    assert.equal(newTokenCheck.status, 200);
    assert.equal(newTokenCheck.json.authenticated, true);

    // Explicit logout immediately invalidates the active administrator session
    const logoutRes = await httpRequest(env.port, 'POST', '/api/auth/logout', {
      headers: { Authorization: `Bearer ${login2.json.sessionToken}` },
    });
    assert.equal(logoutRes.status, 200);
    const postLogoutCheck = await httpRequest(env.port, 'GET', '/api/admin/auth/providers', {
      headers: { Authorization: `Bearer ${login2.json.sessionToken}` },
    });
    assert.equal(postLogoutCheck.status, 401, 'Logged-out session token must be immediately rejected');

    // Emergency Admin login rejects non-emergency user (c1admin) and wrong password
    const badEmergUser = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
      body: { username: 'c1admin', password: env.passwords.userPw },
    });
    assert.equal(badEmergUser.status, 401);

    const badEmergPw = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
      body: { username: 'admin', password: 'WrongPassword#999' },
    });
    assert.equal(badEmergPw.status, 401);

    // Emergency Admin login succeeds for designated Global Admin with valid scrypt password
    const goodEmerg = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    assert.equal(goodEmerg.status, 200);
    assert.equal(goodEmerg.json.emergencySession, true);
    assert.ok(goodEmerg.json.sessionToken);
  } finally {
    await env.cleanup();
  }
});

// =============================================================================
// TEST 2: IIS Windows Authentication Anti-Spoofing & Trusted Channel Verification
// =============================================================================
test('Wave 4C: IIS Windows Auth rejects spoofed headers, enforces HMAC Vault proof & RBAC mapping', async () => {
  const env = await startIsolatedTestEnv();
  try {
    const adminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    const adminAuth = { Authorization: `Bearer ${adminLogin.json.sessionToken}` };

    // 1. Even with forged headers, IIS login MUST fail when provider is disabled
    const spoofWhenDisabled = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-remote-user': 'CORP\\admin',
        'x-windows-user': 'CORP\\admin',
      },
    });
    assert.equal(spoofWhenDisabled.status, 403);

    // 2. Configure IIS Windows Auth with Vault secret & enable it
    const proxySecret = 'iis-super-secret-proxy-hmac-key-2026';
    const saveIis = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/IIS_WINDOWS_AUTH', {
      headers: adminAuth,
      body: {
        enabled: true,
        secretValue: proxySecret,
        config: {
          identityHeaderName: 'x-iis-logon-user',
          proxyTokenHeaderName: 'x-assetplus-iis-proxy-token',
          proxyTimestampHeaderName: 'x-assetplus-iis-proxy-ts',
          proxyAuthMode: 'hmac_sha256',
          trustedProxyIps: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
          allowedDomains: ['CORP'],
          requireDomainQualification: true,
          recordUnmappedAsPending: true,
        },
      },
    });
    assert.equal(saveIis.status, 200);

    // Verify Vault secret is NEVER returned by GET /api/admin/auth/providers
    const listProviders = await httpRequest(env.port, 'GET', '/api/admin/auth/providers', {
      headers: adminAuth,
    });
    assert.equal(listProviders.status, 200);
    assert.equal(JSON.stringify(listProviders.json).includes(proxySecret), false);

    // Readiness test on Linux must honestly report INFRASTRUCTURE_BLOCKED (never LIVE_VERIFIED)
    const testIis = await httpRequest(env.port, 'POST', '/api/admin/auth/providers/IIS_WINDOWS_AUTH/test', {
      headers: adminAuth,
    });
    assert.equal(testIis.status, 200);
    if (process.platform !== 'win32') {
      assert.equal(testIis.json.configStatus, 'INFRASTRUCTURE_BLOCKED');
    }

    // 3. Direct spoofed identity header without HMAC proof -> 403
    const missingProof = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: { 'x-iis-logon-user': 'CORP\\jdoe' },
    });
    assert.equal(missingProof.status, 403);

    // 4. Forged HMAC signature -> 403
    const nowSec = String(Math.floor(Date.now() / 1000));
    const badHmac = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': 'deadbeef00000000',
      },
    });
    assert.equal(badHmac.status, 403);

    // 5. Expired HMAC timestamp (>120s replay window) -> 403
    const staleSec = String(Math.floor(Date.now() / 1000) - 500);
    const staleHmac = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-assetplus-iis-proxy-ts': staleSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(proxySecret, staleSec, 'CORP\\jdoe'),
      },
    });
    assert.equal(staleHmac.status, 403);

    // 6. Valid HMAC but UNMAPPED Windows identity -> 403 + recorded in pending_external_identities
    const unmappedIdentity = 'CORP\\unmapped_user';
    const unmappedRes = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': unmappedIdentity,
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(proxySecret, nowSec, unmappedIdentity),
      },
    });
    assert.equal(unmappedRes.status, 403);

    const pendingRes = await httpRequest(env.port, 'GET', '/api/admin/auth/pending-identities', {
      headers: adminAuth,
    });
    assert.equal(pendingRes.status, 200);
    assert.ok(
      pendingRes.json.pending.some((p: any) => p.externalSubject === 'CORP\\unmapped_user'),
      'Unmapped external login must be queued for explicit admin review'
    );

    // 7. Link CORP\jdoe -> viewerId and verify successful login + scoped RBAC
    const linkRes = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.viewerId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\jdoe',
        externalUsername: 'CORP\\jdoe',
      },
    });
    assert.equal(linkRes.status, 201);

    const validIisLogin = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(proxySecret, nowSec, 'CORP\\jdoe'),
      },
    });
    assert.equal(validIisLogin.status, 200);
    assert.equal(validIisLogin.json.user.username, 'jdoe');
    assert.ok(validIisLogin.json.sessionToken);

    // Verify RBAC enforcement after IIS login: jdoe (VIEWER on CORP1) cannot access admin auth settings
    const forbiddenAdmin = await httpRequest(env.port, 'GET', '/api/admin/auth/providers', {
      headers: { Authorization: `Bearer ${validIisLogin.json.sessionToken}` },
    });
    assert.equal(forbiddenAdmin.status, 403);

    // 8. Disallowed domain (EVIL\jdoe) -> 403
    const evilDomain = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'EVIL\\jdoe',
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(proxySecret, nowSec, 'EVIL\\jdoe'),
      },
    });
    assert.equal(evilDomain.status, 403);

    // 9. Disabled internal account cannot sign in even if manually linked in DB
    const db = getActiveDb();
    await db.execute(
      `INSERT INTO user_external_identities (user_id, provider_id, issuer_or_tenant, external_subject, status, linked_at)
       VALUES (?, 'IIS_WINDOWS_AUTH', 'CORP', 'CORP\\disabled_user', 'ACTIVE', ?)`,
      [env.users.disabledId, new Date().toISOString()]
    );
    const disabledLogin = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\disabled_user',
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(
          proxySecret,
          nowSec,
          'CORP\\disabled_user'
        ),
      },
    });
    assert.equal(disabledLogin.status, 403);
  } finally {
    await env.cleanup();
  }
});

// =============================================================================
// TEST 3: Microsoft Entra ID OIDC End-to-End (Simulated IdP + Key Rotation + Security Controls)
// =============================================================================
test('Wave 4D: Microsoft Entra ID OIDC discovery, PKCE, replay, tid/nonce/aud/exp, key rotation & token discard', async () => {
  const env = await startIsolatedTestEnv();
  try {
    const tenantId = '11111111-2222-3333-4444-555555555555';
    const clientId = 'entra-app-client-id-001';
    const clientSecret = 'entra-vault-client-secret-2026!';
    const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;

    const mockEntra = await createSimulatedOidcIdp({
      issuer,
      baseUrl: issuer,
      clientId,
      expectedClientSecret: clientSecret,
    });
    setOidcTestFetchOverrideForTests(mockEntra.createFetchHandler());

    const adminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    const adminAuth = { Authorization: `Bearer ${adminLogin.json.sessionToken}` };

    // Reject multi-tenant 'common' endpoint by default
    const rejectCommon = await httpRequest(
      env.port,
      'PUT',
      '/api/admin/auth/providers/MICROSOFT_ENTRA_OIDC',
      {
        headers: adminAuth,
        body: {
          enabled: true,
          secretValue: clientSecret,
          config: {
            tenantId: 'common',
            clientId,
            redirectUri: `http://127.0.0.1:${env.port}/api/auth/oidc/MICROSOFT_ENTRA_OIDC/callback`,
          },
        },
      }
    );
    assert.equal(rejectCommon.status, 400);

    // Save valid Entra organizational tenant config (status must stay VALIDATED, never LIVE_VERIFIED)
    const saveEntra = await httpRequest(
      env.port,
      'PUT',
      '/api/admin/auth/providers/MICROSOFT_ENTRA_OIDC',
      {
        headers: adminAuth,
        body: {
          enabled: true,
          secretValue: clientSecret,
          config: {
            tenantId,
            clientId,
            redirectUri: `http://127.0.0.1:${env.port}/api/auth/oidc/MICROSOFT_ENTRA_OIDC/callback`,
            pkceEnabled: true,
            clientAuthMethod: 'client_secret_post',
            recordUnmappedAsPending: true,
          },
        },
      }
    );
    assert.equal(saveEntra.status, 200);
    assert.equal(saveEntra.json.provider.configStatus, 'VALIDATED');

    // Run OIDC discovery test -> promotes ONLY to CONNECTION_TESTED
    const testDisc = await httpRequest(
      env.port,
      'POST',
      '/api/admin/auth/providers/MICROSOFT_ENTRA_OIDC/test',
      { headers: adminAuth }
    );
    assert.equal(testDisc.status, 200);
    assert.equal(testDisc.json.ok, true);
    assert.equal(testDisc.json.configStatus, 'CONNECTION_TESTED');

    // Link viewerId (jdoe) to Entra immutable oid
    const entraOid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const linkEntra = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.viewerId,
        providerId: 'MICROSOFT_ENTRA_OIDC',
        issuerOrTenant: tenantId,
        externalSubject: entraOid,
        externalUsername: 'jdoe@alpha.corp',
        externalEmail: 'jdoe@alpha.corp',
      },
    });
    assert.equal(linkEntra.status, 201);

    // Helper to execute start -> callback
    const runEntraFlow = async (overrides: {
      tid?: string;
      oid?: string;
      overrideNonce?: string;
      overrideAud?: string;
      overrideExpSeconds?: number;
    }) => {
      const start = await httpRequest(env.port, 'POST', '/api/auth/oidc/MICROSOFT_ENTRA_OIDC/start', {
        body: { flowMode: 'redirect', returnTo: '/' },
      });
      assert.equal(start.status, 200);
      const startCookies = (Array.isArray(start.headers['set-cookie'])
        ? start.headers['set-cookie']
        : start.headers['set-cookie']
        ? [start.headers['set-cookie']]
        : []
      )
        .map((c: string) => String(c).split(';')[0])
        .join('; ');
      const authUrl = new URL(start.json.authorizationUrl);
      const state = authUrl.searchParams.get('state')!;
      const nonce = authUrl.searchParams.get('nonce')!;
      const challenge = authUrl.searchParams.get('code_challenge');
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(state && nonce && challenge);

      const code = mockEntra.mintAuthorizationCode({
        nonce,
        codeChallenge: challenge,
        claims: {
          sub: `sub_${overrides.oid || entraOid}`,
          oid: overrides.oid || entraOid,
          tid: overrides.tid || tenantId,
          preferred_username: 'jdoe@alpha.corp',
          email: 'jdoe@alpha.corp',
          name: 'Jane Doe',
        },
        overrideNonce: overrides.overrideNonce,
        overrideAud: overrides.overrideAud,
        overrideExpSeconds: overrides.overrideExpSeconds,
      });

      const cb = await httpRequest(
        env.port,
        'GET',
        `/api/auth/oidc/MICROSOFT_ENTRA_OIDC/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { Accept: 'application/json', Cookie: startCookies } }
      );
      return { cb, code, state, startCookies };
    };

    // Negative 1: Wrong tenant (tid) -> 403
    const wrongTenant = await runEntraFlow({ tid: '99999999-9999-9999-9999-999999999999' });
    assert.equal(wrongTenant.cb.status, 403);

    // Negative 2: Wrong nonce -> 401
    const wrongNonce = await runEntraFlow({ overrideNonce: 'tampered-nonce' });
    assert.equal(wrongNonce.cb.status, 401);

    // Negative 3: Wrong audience -> 401
    const wrongAud = await runEntraFlow({ overrideAud: 'different-client-id' });
    assert.equal(wrongAud.cb.status, 401);

    // Negative 4: Expired ID token -> 401
    const expiredToken = await runEntraFlow({
      overrideExpSeconds: Math.floor(Date.now() / 1000) - 600,
    });
    assert.equal(expiredToken.cb.status, 401);

    // Positive 1: Valid sign-in succeeds (redirect 302 with HttpOnly cookie exchange; NO oidc_ticket in URL)
    const okRun = await runEntraFlow({});
    assert.equal(okRun.cb.status, 302);
    const location = String(okRun.cb.headers.location || '');
    const parsedRedirect = new URL(`http://localhost${location}`);
    assert.equal(parsedRedirect.searchParams.get('oidc_ticket'), null, 'Exchange ticket must never appear in redirect URL');
    assert.equal(parsedRedirect.searchParams.get('oidc_complete'), '1');
    const cbCookies = (Array.isArray(okRun.cb.headers['set-cookie'])
      ? okRun.cb.headers['set-cookie']
      : okRun.cb.headers['set-cookie']
      ? [okRun.cb.headers['set-cookie']]
      : []
    )
      .map((c: string) => String(c).split(';')[0])
      .filter((kv: string) => kv.startsWith('InAsset.Auth.OidcExchange='))
      .join('; ');
    const exchangeCookieHeader = [okRun.startCookies, cbCookies].filter(Boolean).join('; ');

    // Callback replay on SAME state must be rejected -> 401
    const replayCb = await httpRequest(
      env.port,
      'GET',
      `/api/auth/oidc/MICROSOFT_ENTRA_OIDC/callback?code=${encodeURIComponent(okRun.code)}&state=${encodeURIComponent(okRun.state)}`,
      { headers: { Accept: 'application/json', Cookie: okRun.startCookies } }
    );
    assert.equal(replayCb.status, 401);

    // Exchange ticket ONCE via HttpOnly browser-bound cookies succeeds; 2nd use fails -> 401
    const exchange1 = await httpRequest(env.port, 'POST', '/api/auth/oidc/exchange', {
      headers: { Cookie: exchangeCookieHeader },
      body: {},
    });
    assert.equal(exchange1.status, 200);
    assert.equal(exchange1.json.user.username, 'jdoe');
    assert.ok(exchange1.json.sessionToken);

    const exchange2 = await httpRequest(env.port, 'POST', '/api/auth/oidc/exchange', {
      headers: { Cookie: exchangeCookieHeader },
      body: {},
    });
    assert.equal(exchange2.status, 401);

    // Verify provider access_token & refresh_token were NEVER persisted anywhere in DB
    const db = getActiveDb();
    const sessionsDump = JSON.stringify(await db.queryAll('SELECT * FROM user_sessions'));
    assert.equal(sessionsDump.includes('provider-access-token'), false);
    assert.equal(sessionsDump.includes('provider-refresh-token'), false);

    // Positive 2: Signing-key rotation (IdP rotates to key-v2; AssetPlus verifies cleanly!)
    const rotatedKid = await mockEntra.rotateSigningKey();
    assert.equal(rotatedKid, 'key-v2');
    const postRotateRun = await runEntraFlow({});
    assert.equal(postRotateRun.cb.status, 302, 'OIDC JWKS signing-key rotation must succeed seamlessly');
  } finally {
    await env.cleanup();
  }
});

// =============================================================================
// TEST 4: AD FS OIDC End-to-End (Reuses Shared OIDC Engine)
// =============================================================================
test('Wave 4E: AD FS OIDC end-to-end via shared engine with immutable subject mapping & RBAC', async () => {
  const env = await startIsolatedTestEnv();
  try {
    const adfsIssuer = 'https://adfs.enterprise.example/adfs';
    const clientId = 'adfs-assetplus-client-01';
    const clientSecret = 'adfs-vault-secret-enterprise-2026!';

    const mockAdfs = await createSimulatedOidcIdp({
      issuer: adfsIssuer,
      baseUrl: adfsIssuer,
      clientId,
      expectedClientSecret: clientSecret,
    });
    setOidcTestFetchOverrideForTests(mockAdfs.createFetchHandler(), { allowLoopback: true });

    const adminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    const adminAuth = { Authorization: `Bearer ${adminLogin.json.sessionToken}` };

    // Reject non-HTTPS federation server URL
    const httpReject = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/ADFS_OIDC', {
      headers: adminAuth,
      body: {
        enabled: true,
        secretValue: clientSecret,
        config: {
          federationServerUrl: 'http://adfs.enterprise.example/adfs',
          clientId,
          redirectUri: `http://127.0.0.1:${env.port}/api/auth/oidc/ADFS_OIDC/callback`,
        },
      },
    });
    assert.equal(httpReject.status, 400);

    // Save valid AD FS HTTPS configuration
    const saveAdfs = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/ADFS_OIDC', {
      headers: adminAuth,
      body: {
        enabled: true,
        secretValue: clientSecret,
        config: {
          federationServerUrl: adfsIssuer,
          clientId,
          redirectUri: `http://127.0.0.1:${env.port}/api/auth/oidc/ADFS_OIDC/callback`,
          pkceEnabled: true,
          subjectClaim: 'sub',
          clientAuthMethod: 'client_secret_post',
        },
      },
    });
    assert.equal(saveAdfs.status, 200);

    // Discovery test -> CONNECTION_TESTED
    const disc = await httpRequest(env.port, 'POST', '/api/admin/auth/providers/ADFS_OIDC/test', {
      headers: adminAuth,
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.configStatus, 'CONNECTION_TESTED');

    // Link AD FS immutable subject to Company 1 Admin (c1admin)
    const adfsSubject = 'adfs-immutable-sub-c1admin-001';
    const link = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.compAdminId,
        providerId: 'ADFS_OIDC',
        issuerOrTenant: adfsIssuer,
        externalSubject: adfsSubject,
        externalUsername: 'CORP\\c1admin',
      },
    });
    assert.equal(link.status, 201);

    // Execute AD FS Authorization Code + PKCE Flow
    const start = await httpRequest(env.port, 'POST', '/api/auth/oidc/ADFS_OIDC/start', {
      body: { flowMode: 'redirect', returnTo: '/' },
    });
    assert.equal(start.status, 200);
    const adfsStartCookies = (Array.isArray(start.headers['set-cookie'])
      ? start.headers['set-cookie']
      : start.headers['set-cookie']
      ? [start.headers['set-cookie']]
      : []
    )
      .map((c: string) => String(c).split(';')[0])
      .join('; ');
    const authUrl = new URL(start.json.authorizationUrl);
    const code = mockAdfs.mintAuthorizationCode({
      nonce: authUrl.searchParams.get('nonce')!,
      codeChallenge: authUrl.searchParams.get('code_challenge'),
      claims: {
        sub: adfsSubject,
        upn: 'c1admin@alpha.corp',
        name: 'Company 1 Admin',
      },
    });

    const cb = await httpRequest(
      env.port,
      'GET',
      `/api/auth/oidc/ADFS_OIDC/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(
        authUrl.searchParams.get('state')!
      )}`,
      { headers: { Accept: 'application/json', Cookie: adfsStartCookies } }
    );
    assert.equal(cb.status, 302);
    const adfsRedirect = new URL(`http://localhost${cb.headers.location}`);
    assert.equal(adfsRedirect.searchParams.get('oidc_ticket'), null);
    assert.equal(adfsRedirect.searchParams.get('oidc_complete'), '1');
    const adfsExCookies = (Array.isArray(cb.headers['set-cookie'])
      ? cb.headers['set-cookie']
      : cb.headers['set-cookie']
      ? [cb.headers['set-cookie']]
      : []
    )
      .map((c: string) => String(c).split(';')[0])
      .filter((kv: string) => kv.startsWith('InAsset.Auth.OidcExchange='))
      .join('; ');
    const ex = await httpRequest(env.port, 'POST', '/api/auth/oidc/exchange', {
      headers: { Cookie: [adfsStartCookies, adfsExCookies].filter(Boolean).join('; ') },
      body: {},
    });
    assert.equal(ex.status, 200);
    assert.equal(ex.json.user.username, 'c1admin');

    // Verify RBAC company scoping after AD FS sign-in:
    // Allowed to read authorized company c1, denied cross-company c2 & global auth provider config!
    const c1Header = {
      Authorization: `Bearer ${ex.json.sessionToken}`,
      'X-InAsset-Company-Id': String(env.companies.c1),
    };
    const c2Header = {
      Authorization: `Bearer ${ex.json.sessionToken}`,
      'X-InAsset-Company-Id': String(env.companies.c2),
    };
    const allowedC1 = await httpRequest(env.port, 'GET', `/api/assets?company_id=${env.companies.c1}`, {
      headers: c1Header,
    });
    assert.equal(allowedC1.status, 200);

    const deniedC2 = await httpRequest(env.port, 'GET', `/api/assets?company_id=${env.companies.c2}`, {
      headers: c2Header,
    });
    assert.equal(deniedC2.status, 403, 'AD FS-authenticated user must respect Enterprise RBAC company boundary');

    const deniedGlobalConfig = await httpRequest(env.port, 'GET', '/api/admin/auth/providers', {
      headers: c1Header,
    });
    assert.equal(deniedGlobalConfig.status, 403);
  } finally {
    await env.cleanup();
  }
});

// =============================================================================
// TEST 5 & 6: Identity Mapping Conflicts, Unauthorized Linking, Immediate Session Revocation & Admin Lockout Protection
// =============================================================================
test('Wave 4F & 4A: Conflict prevention, unauthorized linking block, immediate revocation & admin lockout protection', async () => {
  const env = await startIsolatedTestEnv();
  try {
    const adminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    const adminAuth = { Authorization: `Bearer ${adminLogin.json.sessionToken}` };

    const c1AdminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'c1admin', password: env.passwords.userPw },
    });
    const c1AdminAuth = {
      Authorization: `Bearer ${c1AdminLogin.json.sessionToken}`,
      'X-InAsset-Company-Id': String(env.companies.c1),
    };

    // 1. Unauthorized linking: Company Admin CANNOT link an external identity to Global Admin (or bypass auth.providers.manage)
    const unauthLink = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: c1AdminAuth,
      body: {
        userId: env.users.adminId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\hijack_admin',
      },
    });
    assert.equal(unauthLink.status, 403);

    // 2. Duplicate / Conflicting active identity assignment must fail with 409
    const link1 = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.viewerId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\shared_subject',
      },
    });
    assert.equal(link1.status, 201);

    const conflictLink = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.compAdminId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\shared_subject',
      },
    });
    assert.equal(conflictLink.status, 409);

    // 3. Configure & enable IIS Windows Auth and issue a real session for CORP\shared_subject
    const iisSecret = 'iis-revocation-test-secret-2026!';
    await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/IIS_WINDOWS_AUTH', {
      headers: adminAuth,
      body: {
        enabled: true,
        secretValue: iisSecret,
        config: {
          identityHeaderName: 'x-iis-logon-user',
          proxyTokenHeaderName: 'x-assetplus-iis-proxy-token',
          proxyTimestampHeaderName: 'x-assetplus-iis-proxy-ts',
          proxyAuthMode: 'hmac_sha256',
          trustedProxyIps: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
          requireDomainQualification: true,
        },
      },
    });

    const nowSec = String(Math.floor(Date.now() / 1000));
    const iisSession = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\shared_subject',
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(
          iisSecret,
          nowSec,
          'CORP\\shared_subject'
        ),
      },
    });
    assert.equal(iisSession.status, 200);
    const iisToken = iisSession.json.sessionToken;

    // Session is currently valid
    assert.equal(
      (
        await httpRequest(env.port, 'GET', `/api/assets?company_id=${env.companies.c1}`, {
          headers: { Authorization: `Bearer ${iisToken}`, 'X-InAsset-Company-Id': String(env.companies.c1) },
        })
      ).status,
      200
    );

    // 4. Revoking the external identity link MUST immediately revoke active sessions tied to it!
    const revokeRes = await httpRequest(
      env.port,
      'POST',
      `/api/admin/auth/identities/${link1.json.identity.id}/revoke`,
      { headers: adminAuth, body: { reason: 'User departed team' } }
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.revokedSessionsCount, 1);

    assert.equal(
      (
        await httpRequest(env.port, 'GET', `/api/assets?company_id=${env.companies.c1}`, {
          headers: { Authorization: `Bearer ${iisToken}`, 'X-InAsset-Company-Id': String(env.companies.c1) },
        })
      ).status,
      401,
      'Active session must be immediately revoked when its external identity link is revoked'
    );

    // 5. Administrator Lockout Protection:
    // Cannot disable LOCAL_AUTH when no Global Admin is linked to a LIVE_VERIFIED external provider!
    const blockDisableLocal = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/LOCAL_AUTH', {
      headers: adminAuth,
      body: { enabled: false },
    });
    assert.equal(blockDisableLocal.status, 400);

    // Link Global Admin (adminId) to LIVE_VERIFIED IIS_WINDOWS_AUTH -> now disabling LOCAL_AUTH succeeds
    // because admin is linked to a LIVE_VERIFIED provider AND designated as Emergency Admin!
    const linkAdmin = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.adminId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\global_admin',
      },
    });
    assert.equal(linkAdmin.status, 201);

    const disableLocalOk = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/LOCAL_AUTH', {
      headers: adminAuth,
      body: { enabled: false },
    });
    assert.equal(disableLocalOk.status, 200);

    // Standard local login MUST now be rejected (no automatic fallback), while Emergency Admin path remains available!
    const blockedStandardLocal = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'jdoe', password: env.passwords.userPw },
    });
    assert.equal(blockedStandardLocal.status, 403);

    const publicProviders = await httpRequest(env.port, 'GET', '/api/auth/providers');
    assert.equal(publicProviders.json.emergencyLocalAdminAvailable, true);
    assert.equal(
      publicProviders.json.providers.some((p: any) => p.providerId === 'LOCAL_AUTH'),
      false
    );

    // Protected Emergency Admin can still sign in and re-enable LOCAL_AUTH
    const emergRecovery = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    assert.equal(emergRecovery.status, 200);
    const emergAuth = { Authorization: `Bearer ${emergRecovery.json.sessionToken}` };

    const reenableLocal = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/LOCAL_AUTH', {
      headers: emergAuth,
      body: { enabled: true },
    });
    assert.equal(reenableLocal.status, 200);

    // 6. Disabling IIS_WINDOWS_AUTH immediately revokes active IIS sessions!
    const iisAdminLogin = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\global_admin',
        'x-assetplus-iis-proxy-ts': nowSec,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(
          iisSecret,
          nowSec,
          'CORP\\global_admin'
        ),
      },
    });
    assert.equal(iisAdminLogin.status, 200);
    const iisAdminToken = iisAdminLogin.json.sessionToken;

    const disableIis = await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/IIS_WINDOWS_AUTH', {
      headers: emergAuth,
      body: { enabled: false },
    });
    assert.equal(disableIis.status, 200);
    assert.ok(disableIis.json.revokedSessionsCount >= 1);

    const revokedProtected = await httpRequest(env.port, 'GET', '/api/admin/auth/providers', {
      headers: { Authorization: `Bearer ${iisAdminToken}` },
    });
    assert.equal(
      revokedProtected.status,
      401,
      'Disabling an external provider must immediately revoke active sessions issued by that provider'
    );
    const revokedMe = await httpRequest(env.port, 'GET', '/api/auth/me', {
      headers: { Authorization: `Bearer ${iisAdminToken}` },
    });
    assert.equal(revokedMe.json.authenticated, false);
    assert.equal(revokedMe.json.sessionRevoked, true);
  } finally {
    await env.cleanup();
  }
});

// =============================================================================
// TEST 7: Wave 4 Closure Security Hardening (Replay, Transport Isolation, SSRF/Issuer, Takeover & Recovery Isolation)
// =============================================================================
test('Wave 4 Closure Security: IIS replay/reuse, shared_secret loopback guard, OIDC issuer/JWKS SSRF, takeover block & Emergency Admin isolation', async () => {
  const env = await startIsolatedTestEnv();
  try {
    const adminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    const adminAuth = { Authorization: `Bearer ${adminLogin.json.sessionToken}` };

    // 1. Emergency Admin CANNOT bypass Recovery Console authorization
    const emergLogin = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    assert.equal(emergLogin.status, 200);
    const emergRecoveryTry = await httpRequest(env.port, 'GET', '/api/provisioning/recovery/diagnostics', {
      headers: {
        Authorization: `Bearer ${emergLogin.json.sessionToken}`,
        'X-InAsset-Provisioning-Token': emergLogin.json.sessionToken,
      },
    });
    assert.equal(
      emergRecoveryTry.status,
      401,
      'Emergency Admin application session must NEVER grant Recovery Console authorization'
    );

    // 2. IIS shared_secret mode MUST reject non-loopback trusted proxy IPs
    const iisSecret = 'iis-closure-hardening-secret-2026!';
    const rejectRemoteSharedSecret = await httpRequest(
      env.port,
      'PUT',
      '/api/admin/auth/providers/IIS_WINDOWS_AUTH',
      {
        headers: adminAuth,
        body: {
          enabled: true,
          secretValue: iisSecret,
          config: {
            identityHeaderName: 'x-iis-logon-user',
            proxyTokenHeaderName: 'x-assetplus-iis-proxy-token',
            proxyTimestampHeaderName: 'x-assetplus-iis-proxy-ts',
            proxyAuthMode: 'shared_secret',
            trustedProxyIps: ['10.20.30.40'],
            allowNamedPipeChannel: false,
            requireDomainQualification: true,
          },
        },
      }
    );
    assert.equal(
      rejectRemoteSharedSecret.status,
      400,
      'shared_secret IIS mode must reject non-loopback proxy IPs'
    );

    // 3. IIS HMAC proof CANNOT be replayed or reused for a different identity
    const enableIisHmac = await httpRequest(
      env.port,
      'PUT',
      '/api/admin/auth/providers/IIS_WINDOWS_AUTH',
      {
        headers: adminAuth,
        body: {
          enabled: true,
          secretValue: iisSecret,
          config: {
            identityHeaderName: 'x-iis-logon-user',
            proxyTokenHeaderName: 'x-assetplus-iis-proxy-token',
            proxyTimestampHeaderName: 'x-assetplus-iis-proxy-ts',
            proxyAuthMode: 'hmac_sha256',
            trustedProxyIps: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
            requireDomainQualification: true,
          },
        },
      }
    );
    assert.equal(enableIisHmac.status, 200);

    await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.viewerId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\jdoe',
      },
    });
    await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: adminAuth,
      body: {
        userId: env.users.adminId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\admin',
      },
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const nonce1 = 'nonce-closure-001';
    const sig1 = computeIisProxyHmacSignature(iisSecret, ts, 'CORP\\jdoe', nonce1);

    // 3a. First valid HMAC login succeeds
    const firstIis = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-assetplus-iis-proxy-ts': ts,
        'x-assetplus-iis-proxy-nonce': nonce1,
        'x-assetplus-iis-proxy-token': sig1,
      },
    });
    assert.equal(firstIis.status, 200);

    // 3b. Exact replay of the same HMAC proof MUST be rejected (403)
    const replayIis = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-assetplus-iis-proxy-ts': ts,
        'x-assetplus-iis-proxy-nonce': nonce1,
        'x-assetplus-iis-proxy-token': sig1,
      },
    });
    assert.equal(replayIis.status, 403, 'Replayed IIS HMAC proof must be rejected');

    // 3c. Reusing the HMAC proof for a different identity (CORP\admin) MUST be rejected (403)
    const substitutedIis = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\admin',
        'x-assetplus-iis-proxy-ts': ts,
        'x-assetplus-iis-proxy-nonce': nonce1,
        'x-assetplus-iis-proxy-token': sig1,
      },
    });
    assert.equal(substitutedIis.status, 403, 'IIS HMAC proof must not be reusable for another identity');

    // 3d. Fresh nonce succeeds cleanly
    const nonce2 = 'nonce-closure-002';
    const secondIis = await httpRequest(env.port, 'POST', '/api/auth/iis/login', {
      headers: {
        'x-iis-logon-user': 'CORP\\jdoe',
        'x-assetplus-iis-proxy-ts': ts,
        'x-assetplus-iis-proxy-nonce': nonce2,
        'x-assetplus-iis-proxy-token': computeIisProxyHmacSignature(iisSecret, ts, 'CORP\\jdoe', nonce2),
      },
    });
    assert.equal(secondIis.status, 200);

    // 4. OIDC discovery returning internal/SSRF jwks_uri or mismatched issuer MUST fail
    const tenantId = '22222222-3333-4444-5555-666666666666';
    const expectedIssuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
    await httpRequest(env.port, 'PUT', '/api/admin/auth/providers/MICROSOFT_ENTRA_OIDC', {
      headers: adminAuth,
      body: {
        enabled: true,
        secretValue: 'entra-ssrf-test-secret-2026!',
        config: {
          tenantId,
          clientId: 'entra-ssrf-client-01',
          redirectUri: `http://127.0.0.1:${env.port}/api/auth/oidc/MICROSOFT_ENTRA_OIDC/callback`,
          pkceEnabled: true,
        },
      },
    });

    // Inject malicious discovery doc pointing jwks_uri to AWS/GCP metadata IP
    setOidcTestFetchOverrideForTests(async () => {
      return new Response(
        JSON.stringify({
          issuer: expectedIssuer,
          authorization_endpoint: `${expectedIssuer}/authorize`,
          token_endpoint: `${expectedIssuer}/token`,
          jwks_uri: 'https://169.254.169.254/latest/meta-data/',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const ssrfDisc = await httpRequest(
      env.port,
      'POST',
      '/api/admin/auth/providers/MICROSOFT_ENTRA_OIDC/test',
      { headers: adminAuth }
    );
    assert.equal(ssrfDisc.status, 200);
    assert.equal(ssrfDisc.json.ok, false, 'Discovery returning cloud metadata jwks_uri must be blocked');

    // Inject discovery doc with mismatched issuer
    setOidcTestFetchOverrideForTests(async () => {
      return new Response(
        JSON.stringify({
          issuer: 'https://login.microsoftonline.com/99999999-9999-9999-9999-999999999999/v2.0',
          authorization_endpoint: `${expectedIssuer}/authorize`,
          token_endpoint: `${expectedIssuer}/token`,
          jwks_uri: `${expectedIssuer}/keys`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const badIssDisc = await httpRequest(
      env.port,
      'POST',
      '/api/admin/auth/providers/MICROSOFT_ENTRA_OIDC/test',
      { headers: adminAuth }
    );
    assert.equal(badIssDisc.status, 200);
    assert.equal(badIssDisc.json.ok, false, 'Discovery returning unexpected issuer must be rejected');
    setOidcTestFetchOverrideForTests(null);

    // 5. External identity linking anti-takeover & listing isolation:
    // Give viewer (jdoe) an additional role in CORP2; Company 1 Admin MUST NOT be able to link an identity onto jdoe (cross-company takeover)!
    const db = getActiveDb();
    await db.withTransaction(async (tx) => {
      await assignRoleToUserInTx(tx, {
        userId: env.users.viewerId,
        roleCode: 'VIEWER',
        scopeType: 'COMPANY',
        companyId: env.companies.c2,
      });
    });

    const c1AdminLogin = await httpRequest(env.port, 'POST', '/api/auth/login', {
      body: { username: 'c1admin', password: env.passwords.userPw },
    });
    const c1AdminAuth = {
      Authorization: `Bearer ${c1AdminLogin.json.sessionToken}`,
      'X-InAsset-Company-Id': String(env.companies.c1),
    };

    const crossCompanyTakeover = await httpRequest(env.port, 'POST', '/api/admin/auth/identities', {
      headers: c1AdminAuth,
      body: {
        userId: env.users.viewerId,
        providerId: 'IIS_WINDOWS_AUTH',
        issuerOrTenant: 'CORP',
        externalSubject: 'CORP\\attacker_alias',
      },
    });
    assert.equal(
      crossCompanyTakeover.status,
      403,
      'Company 1 Admin must be blocked from linking external identities onto a user with Company 2 access'
    );

    // Company 1 Admin MUST NOT see Global Admin's identity links or tenant-wide pending identities
    const c1Identities = await httpRequest(env.port, 'GET', '/api/admin/auth/identities', {
      headers: c1AdminAuth,
    });
    assert.equal(c1Identities.status, 200);
    assert.equal(
      c1Identities.json.identities.some((i: any) => i.userId === env.users.adminId),
      false,
      'Non-Global Admin must not see Global Admin external identities'
    );

    const c1Pending = await httpRequest(env.port, 'GET', '/api/admin/auth/pending-identities', {
      headers: c1AdminAuth,
    });
    assert.equal(c1Pending.status, 403, 'Company Admin must not read tenant-wide pending identities');

    // 6. Emergency Admin account still enforces lockout policy on repeated wrong passwords
    for (let i = 0; i < 6; i++) {
      const failRes = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
        body: { username: 'admin', password: `WrongEmergencyPass#${i}` },
      });
      assert.equal(failRes.status, 401);
    }
    const lockedEmerg = await httpRequest(env.port, 'POST', '/api/auth/local/emergency-login', {
      body: { username: 'admin', password: env.passwords.adminPw },
    });
    assert.equal(
      lockedEmerg.status,
      401,
      'Locked Emergency Admin account must remain locked even with correct password'
    );
  } finally {
    await env.cleanup();
  }
});
