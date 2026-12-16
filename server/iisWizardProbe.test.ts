/**
 * Isolated Verification — Wave 6+ IIS Setup Wizard Live Header Probe Endpoint
 *
 * Verifies:
 *  1. Direct Node loopback requests without IIS headers return directNodeDetected:true & ok:false cleanly.
 *  2. Verified IIS headers (x-iis-logon-user + Vault proxy token from trusted loopback) return ok:true and parsed DOMAIN\user.
 *  3. Invalid/spoofed proxy channel secret fails the probe without leaking the Vault secret.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.INASSET_SKIP_AUTO_START = 'true';
process.env.INASSET_DISABLE_VITE = 'true';
process.env.ASSETPLUS_LOGIN_RATE_LIMIT_IP_MAX = '100';
process.env.ASSETPLUS_LOGIN_RATE_LIMIT_ACCOUNT_MAX = '100';

import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { getActiveDb, shutdownDatabaseProviders } from './database/providerRegistry.ts';
import { resetRateLimitersForTests } from './middleware/securityHeadersAndRateLimit.ts';

function httpRequest(
  port: number,
  method: string,
  urlPath: string,
  options?: { body?: any; headers?: Record<string, string> }
): Promise<{ status: number; json: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
          ...(options?.headers || {}),
        },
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
          resolve({ status: res.statusCode || 0, json, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('IIS Setup Wizard live header probe verifies IIS headers safely and flags direct Node requests', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-iis-probe-'));
  const dbPath = path.join(tmpDir, 'probe.db');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const adminPassword = `ProbeTest!${crypto.randomBytes(6).toString('hex')}`;
  const iisProxySecret = crypto.randomBytes(32).toString('hex');

  process.env.INDOZUKI_DB_CONFIG_KEY = crypto.randomBytes(32).toString('hex');
  process.env.INDOZUKI_INITIAL_ADMIN_USER = 'admin';
  process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = adminPassword;
  process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = 'true';
  process.env.INASSET_DATA_DIR = tmpDir;

  // Key custody must live outside the data directory (protectors.resolvePersistentKeystoreDir)
  const vaultKeystoreDir = `${tmpDir}-ks`;
  fs.mkdirSync(vaultKeystoreDir, { recursive: true });

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetRateLimitersForTests();

  let server: http.Server | null = null;
  try {
    const boot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      keystoreDir: vaultKeystoreDir,
    });
    assert.equal(boot.businessApiReady, true);

    const db = getActiveDb();
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES (1, 'TEST-IN', 'Test Entity India', 'Test Entity Automotive Pvt Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    );

    const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
    const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
    await ensureEnterpriseRbacSeeded(db);
    clearAuthorizationCache();

    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    const port = addr.port;

    // 1. Unauthenticated access must return 401
    const unauth = await httpRequest(
      port,
      'POST',
      '/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers'
    );
    assert.equal(unauth.status, 401);

    // 2. Sign in as Global Admin
    const login = await httpRequest(port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPassword, auth_type: 'LOCAL' },
    });
    assert.equal(login.status, 200);
    const authHdr = { Authorization: `Bearer ${login.json.sessionToken}` };

    // 3. Configure IIS_WINDOWS_AUTH in shared_secret mode
    const saveRes = await httpRequest(port, 'PUT', '/api/admin/auth/providers/IIS_WINDOWS_AUTH', {
      headers: authHdr,
      body: {
        enabled: true,
        config: {
          identityHeaderName: 'x-iis-logon-user',
          proxyAuthMode: 'shared_secret',
          proxyTokenHeaderName: 'x-assetplus-iis-proxy-token',
          trustedProxyIps: ['127.0.0.1', '::1'],
          allowedDomains: ['INTEVA'],
          requireDomainQualification: true,
          recordUnmappedAsPending: true,
        },
        secretValue: iisProxySecret,
      },
    });
    assert.equal(saveRes.status, 200);

    // 4. Direct Node connection (no IIS headers) -> flags directNodeDetected:true cleanly
    const directProbe = await httpRequest(
      port,
      'POST',
      '/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers',
      { headers: authHdr }
    );
    assert.equal(directProbe.status, 200);
    assert.equal(directProbe.json.ok, false);
    assert.equal(directProbe.json.directNodeDetected, true);

    // 5. Wrong/spoofed proxy secret -> rejected cleanly & does not echo Vault secret
    const badProbe = await httpRequest(
      port,
      'POST',
      '/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers',
      {
        headers: {
          ...authHdr,
          'x-iis-logon-user': 'INTEVA\\rverma',
          'x-assetplus-iis-proxy-token': 'wrong-secret-token',
        },
      }
    );
    assert.equal(badProbe.status, 200);
    assert.equal(badProbe.json.ok, false);
    assert.equal(badProbe.raw.includes(iisProxySecret), false);

    // 6. Valid IIS ARR headers from trusted loopback -> passes all checks
    const okProbe = await httpRequest(
      port,
      'POST',
      '/api/admin/auth/providers/IIS_WINDOWS_AUTH/probe-headers',
      {
        headers: {
          ...authHdr,
          'x-iis-logon-user': 'INTEVA\\rverma',
          'x-assetplus-iis-proxy-token': iisProxySecret,
        },
      }
    );
    assert.equal(okProbe.status, 200);
    assert.equal(okProbe.json.ok, true);
    assert.equal(okProbe.json.detectedIdentity?.canonicalSubject, 'INTEVA\\rverma');
    assert.equal(okProbe.raw.includes(iisProxySecret), false);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await shutdownDatabaseProviders();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
