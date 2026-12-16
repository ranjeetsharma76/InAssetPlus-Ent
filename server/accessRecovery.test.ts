/**
 * AssetPlus Enterprise Edition — Password reset without email (admin-issued and server-issued one-time codes)
 *
 * Strictly isolated in os.tmpdir() — never touches data/inasset.db.
 * Run with: npx tsx --test server/accessRecovery.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { AddressInfo } from 'node:net';

import {
  getActiveDb,
  initializeDatabaseProviderRegistry,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { ensureEnterpriseRbacSeeded } from './rbac/rbacSeedAndMigration.ts';
import { clearAuthorizationCache } from './rbac/authorizationEngine.ts';
import { apiRbacGuard } from './rbac/routeAuthorizationRegistry.ts';
import { sessionHydrationMiddleware, apiAuthGuard, hashPassword } from './middleware/authMiddleware.ts';
import { registerAuthRoutes } from './routes/authRoutes.ts';
import { registerMfaRoutes } from './routes/mfaRoutes.ts';
import { registerAccessRecoveryRoutes } from './routes/accessRecoveryRoutes.ts';
import { execFileSync } from 'node:child_process';
import {
  __resetMfaChallengesForTests,
  base32Decode,
  base32Encode,
  currentTotpStep,
  totpCodeForStep,
  verifyTotp,
} from './auth/mfaService.ts';

const PASSWORD = 'MfaTest!2026Secure';

async function createEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-recovery-'));
  const saved = {
    dataDir: process.env.INASSET_DATA_DIR,
    hmac: process.env.INASSET_AUDIT_HMAC_KEY,
    enforce: process.env.ASSETPLUS_MFA_ENFORCE_ADMINS,
    mfaKey: process.env.ASSETPLUS_MFA_KEY,
  };
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ASSETPLUS_MFA_ENFORCE_ADMINS = 'false';
  process.env.ASSETPLUS_MFA_KEY = crypto.randomBytes(32).toString('hex');
  __resetMfaChallengesForTests();

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: path.join(tmpDir, 'recovery.sqlite'),
    configPath: path.join(tmpDir, 'db-runtime.enc.json'),
  });
  const db = getActiveDb();
  const now = new Date().toISOString();
  const pwHash = hashPassword(PASSWORD);

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );
  const companyId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('MFA', 'MFA Corp', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const adminId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('mfa_admin', 'MFA Admin', 'Administrator', NULL, 'mfa_admin@assetplus.local', ?, 'LOCAL', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );
  await ensureEnterpriseRbacSeeded(db);
  const userId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('mfa_user', 'MFA User', 'Viewer', ?, 'mfa_user@assetplus.local', ?, 'LOCAL', 1, ?, ?)`,
      [companyId, pwHash, now, now]
    )
  );
  const role = await db.queryOne<{ id: number }>("SELECT id FROM rbac_roles WHERE code = 'EMPLOYEE_CUSTODIAN'");
  await db.execute(
    `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, assigned_by_user_id, assignment_reason, created_at, updated_at)
     VALUES (?, ?, 'COMPANY', ?, NULL, 1, ?, 'MFA fixture', ?, ?)`,
    [userId, role!.id, companyId, adminId, now, now]
  );
  clearAuthorizationCache();

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard);
  app.use('/api', apiRbacGuard);
  registerAuthRoutes(app);
  registerMfaRoutes(app);
  registerAccessRecoveryRoutes(app);
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, url: string, body?: any, token?: string) => {
    const resp = await fetch(`${baseUrl}${url}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: resp.status, json };
  };

  return {
    ids: { adminId, userId },
    tmpDir,
    call,
    login: (username: string) => call('POST', '/api/auth/login', { username, password: PASSWORD }),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownDatabaseProviders().catch(() => {});
      for (const [k, v] of Object.entries({
        INASSET_DATA_DIR: saved.dataDir,
        INASSET_AUDIT_HMAC_KEY: saved.hmac,
        ASSETPLUS_MFA_ENFORCE_ADMINS: saved.enforce,
        ASSETPLUS_MFA_KEY: saved.mfaKey,
      })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}


const NEW_PASSWORD = 'Recovered!2026Strong';

test('password reset with one-time codes', async (t) => {
  const env = await createEnv();
  try {
    const adminLogin = await env.login('mfa_admin');
    const adminToken = adminLogin.json.sessionToken as string;
    assert.ok(adminToken, JSON.stringify(adminLogin.json));
    const userLogin = await env.login('mfa_user');
    const userToken = userLogin.json.sessionToken as string;
    let code = '';

    await t.test('an administrator issues a code; the user sets their own new password', async () => {
      const issued = await env.call('POST', `/api/master/users/${env.ids.userId}/password-reset-code`, {}, adminToken);
      assert.equal(issued.status, 200, JSON.stringify(issued.json));
      assert.match(issued.json.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      code = issued.json.code;

      const weak = await env.call('POST', '/api/auth/password-reset/redeem', { username: 'mfa_user', code, new_password: 'short' });
      assert.equal(weak.status, 400, 'policy is enforced before the code is consumed');

      const ok = await env.call('POST', '/api/auth/password-reset/redeem', {
        username: 'MFA_USER',
        code: code.toLowerCase().replace(/-/g, ' '),
        new_password: NEW_PASSWORD,
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));

      const oldSession = await env.call('GET', '/api/auth/me', undefined, userToken);
      assert.notEqual(oldSession.json?.authenticated, true, 'existing sessions are revoked');
      const oldPw = await env.login('mfa_user');
      assert.notEqual(oldPw.status, 200);
      const newPw = await env.call('POST', '/api/auth/login', { username: 'mfa_user', password: NEW_PASSWORD });
      assert.equal(newPw.status, 200, JSON.stringify(newPw.json));
    });

    await t.test('a code works once', async () => {
      const again = await env.call('POST', '/api/auth/password-reset/redeem', {
        username: 'mfa_user',
        code,
        new_password: 'Another!2026Strong',
      });
      assert.equal(again.status, 400);
    });

    await t.test('five wrong codes invalidate the ticket', async () => {
      const issued = await env.call('POST', `/api/master/users/${env.ids.userId}/password-reset-code`, {}, adminToken);
      for (let i = 0; i < 5; i++) {
        const r = await env.call('POST', '/api/auth/password-reset/redeem', {
          username: 'mfa_user',
          code: 'AAAA-BBBB-CCCC',
          new_password: 'Another!2026Strong',
        });
        assert.equal(r.status, 400);
      }
      const late = await env.call('POST', '/api/auth/password-reset/redeem', {
        username: 'mfa_user',
        code: issued.json.code,
        new_password: 'Another!2026Strong',
      });
      assert.equal(late.status, 400, 'the real code no longer works after 5 wrong attempts');
    });

    await t.test('non-administrators cannot issue codes; nobody can issue one for themselves', async () => {
      const relog = await env.call('POST', '/api/auth/login', { username: 'mfa_user', password: NEW_PASSWORD });
      const r = await env.call('POST', `/api/master/users/${env.ids.adminId}/password-reset-code`, {}, relog.json.sessionToken);
      assert.equal(r.status, 403);
      const self = await env.call('POST', `/api/master/users/${env.ids.adminId}/password-reset-code`, {}, adminToken);
      assert.equal(self.status, 400);
    });

    await t.test('server break-glass code resets the administrator and their two-step verification', async () => {
      // Give the admin an MFA factor first, so the reset is observable
      const { startEnrolment, confirmEnrolment, currentTotpStep, totpCodeForStep, base32Decode, getMfaFactor, isMfaEnabled } =
        await import('./auth/mfaService.ts');
      const setup = await startEnrolment(getActiveDb(), env.ids.adminId, 'mfa_admin');
      await confirmEnrolment(getActiveDb(), env.ids.adminId, totpCodeForStep(base32Decode(setup.secretBase32), currentTotpStep()));
      assert.equal(isMfaEnabled(await getMfaFactor(getActiveDb(), env.ids.adminId)), true);

      const out = execFileSync(process.execPath, ['scripts/issue-access-recovery.mjs', '--user', 'mfa_admin', '--reset-mfa'], {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: { ...process.env, INASSET_DATA_DIR: env.tmpDir },
        encoding: 'utf8',
      });
      const hostCode = /Reset code : (\S+)/.exec(out)?.[1];
      assert.ok(hostCode, out);

      const wrongUser = await env.call('POST', '/api/auth/password-reset/redeem', {
        username: 'mfa_user',
        code: hostCode,
        new_password: 'Another!2026Strong',
      });
      assert.equal(wrongUser.status, 400, 'host code is bound to the named account');

      const ok = await env.call('POST', '/api/auth/password-reset/redeem', {
        username: 'mfa_admin',
        code: hostCode,
        new_password: NEW_PASSWORD,
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.mfaReset, true);
      assert.equal(isMfaEnabled(await getMfaFactor(getActiveDb(), env.ids.adminId)), false);
      assert.equal(fs.existsSync(path.join(env.tmpDir, '.access-recovery.json')), false, 'ticket file is deleted');
    });
  } finally {
    await env.close();
  }
});
