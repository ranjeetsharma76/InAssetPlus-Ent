/**
 * AssetPlus Enterprise Edition — Audit A-03 two-step verification regression suite
 *
 * Strictly isolated in os.tmpdir() — never touches data/inasset.db.
 * Run with: npx tsx --test server/a03Mfa.test.ts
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-a03-'));
  const saved = {
    dataDir: process.env.INASSET_DATA_DIR,
    hmac: process.env.INASSET_AUDIT_HMAC_KEY,
    enforce: process.env.ASSETPLUS_MFA_ENFORCE_ADMINS,
    mfaKey: process.env.ASSETPLUS_MFA_KEY,
  };
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ASSETPLUS_MFA_ENFORCE_ADMINS = 'true';
  process.env.ASSETPLUS_MFA_KEY = crypto.randomBytes(32).toString('hex');
  __resetMfaChallengesForTests();

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: path.join(tmpDir, 'a03.sqlite'),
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

test('TOTP primitives match RFC 6238 and reject replays', () => {
  // RFC 6238 Appendix B, SHA-1 seed "12345678901234567890", T = 59 s -> 94287082 (8 digits) -> 287082 (6 digits)
  const seed = Buffer.from('12345678901234567890');
  assert.equal(totpCodeForStep(seed, Math.floor(59 / 30)), '287082');
  assert.equal(totpCodeForStep(seed, Math.floor(1111111109 / 30)), '081804');
  assert.deepEqual(base32Decode(base32Encode(seed)), seed);

  const step = currentTotpStep();
  const code = totpCodeForStep(seed, step);
  assert.equal(verifyTotp(seed, code, 0), step);
  assert.equal(verifyTotp(seed, code, step), null, 'same step cannot be used twice');
  assert.equal(verifyTotp(seed, '000000x', 0), null);
});

test('A-03: two-step verification for local sign-in', async (t) => {
  const env = await createEnv();
  try {
    let adminSecret: Buffer;
    let adminRecovery: string[] = [];
    let adminToken = '';

    await t.test('administrator password alone does not create a session', async () => {
      const res = await env.login('mfa_admin');
      assert.equal(res.status, 200);
      assert.equal(res.json.mfaRequired, true);
      assert.equal(res.json.enrollmentRequired, true);
      assert.equal(res.json.sessionToken, undefined);
      assert.match(res.json.challengeToken, /^mfa_/);
    });

    await t.test('administrator enrols during sign-in and receives recovery codes and a session', async () => {
      const login = await env.login('mfa_admin');
      const start = await env.call('POST', '/api/auth/mfa/challenge/enroll/start', { challengeToken: login.json.challengeToken });
      assert.equal(start.status, 200, JSON.stringify(start.json));
      assert.match(start.json.otpauthUri, /^otpauth:\/\/totp\//);
      assert.match(start.json.qrDataUrl, /^data:image\/png;base64,/);
      adminSecret = base32Decode(start.json.secretBase32);

      const bad = await env.call('POST', '/api/auth/mfa/challenge/enroll/confirm', {
        challengeToken: login.json.challengeToken,
        code: '000000',
      });
      assert.equal(bad.status, 400);

      const ok = await env.call('POST', '/api/auth/mfa/challenge/enroll/confirm', {
        challengeToken: login.json.challengeToken,
        code: totpCodeForStep(adminSecret, currentTotpStep()),
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.recoveryCodes.length, 10);
      assert.ok(ok.json.sessionToken);
      adminRecovery = ok.json.recoveryCodes;
      adminToken = ok.json.sessionToken;
      const me = await env.call('GET', '/api/auth/me', undefined, adminToken);
      assert.equal(me.json.authenticated, true);
    });

    await t.test('the same code cannot be replayed; the next code and a recovery code work once', async () => {
      const replay = await env.login('mfa_admin');
      assert.equal(replay.json.enrollmentRequired, false);
      const r1 = await env.call('POST', '/api/auth/mfa/challenge/verify', {
        challengeToken: replay.json.challengeToken,
        code: totpCodeForStep(adminSecret, currentTotpStep()),
      });
      // The current step was consumed by enrolment, unless the clock just rolled over
      if (r1.status === 200) assert.ok(r1.json.sessionToken);
      else assert.equal(r1.status, 401);

      const next = await env.login('mfa_admin');
      const r2 = await env.call('POST', '/api/auth/mfa/challenge/verify', {
        challengeToken: next.json.challengeToken,
        code: totpCodeForStep(adminSecret, currentTotpStep() + 1),
      });
      assert.equal(r2.status, 200, JSON.stringify(r2.json));
      assert.ok(r2.json.sessionToken);

      const rc = await env.login('mfa_admin');
      const r3 = await env.call('POST', '/api/auth/mfa/challenge/verify', {
        challengeToken: rc.json.challengeToken,
        code: adminRecovery[0].toLowerCase(),
      });
      assert.equal(r3.status, 200, JSON.stringify(r3.json));
      assert.equal(r3.json.usedRecoveryCode, true);
      assert.equal(r3.json.recoveryCodesRemaining, 9);

      const rc2 = await env.login('mfa_admin');
      const r4 = await env.call('POST', '/api/auth/mfa/challenge/verify', {
        challengeToken: rc2.json.challengeToken,
        code: adminRecovery[0],
      });
      assert.equal(r4.status, 401);
    });

    await t.test('a challenge allows at most five wrong codes', async () => {
      await getActiveDb().execute('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE username = ?', ['mfa_admin']);
      const login = await env.login('mfa_admin');
      let last: any;
      for (let i = 0; i < 5; i++) {
        last = await env.call('POST', '/api/auth/mfa/challenge/verify', {
          challengeToken: login.json.challengeToken,
          code: '123456',
        });
      }
      assert.equal(last.status, 401);
      assert.equal(last.json.challengeExpired, true);
      const after = await env.call('POST', '/api/auth/mfa/challenge/verify', {
        challengeToken: login.json.challengeToken,
        code: adminRecovery[1],
      });
      assert.equal(after.status, 401);
      // Unlock for the remaining checks (wrong codes count toward account lockout)
      await getActiveDb().execute('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE username = ?', ['mfa_admin']);
    });

    await t.test('administrators cannot turn MFA off', async () => {
      const res = await env.call('POST', '/api/auth/mfa/disable', { password: PASSWORD, code: adminRecovery[2] }, adminToken);
      assert.equal(res.status, 403);
    });

    let userToken = '';
    let userSecret: Buffer;
    let userRecovery: string[] = [];

    await t.test('ordinary users sign in with a password only until they opt in', async () => {
      const res = await env.login('mfa_user');
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.ok(res.json.sessionToken);
      assert.equal(res.json.mfaRequired, undefined);
      userToken = res.json.sessionToken;
      const status = await env.call('GET', '/api/auth/mfa/status', undefined, userToken);
      assert.equal(status.json.enabled, false);
      assert.equal(status.json.required, false);
    });

    await t.test('a user can turn MFA on from their profile, after which sign-in asks for a code', async () => {
      const start = await env.call('POST', '/api/auth/mfa/setup/start', {}, userToken);
      assert.equal(start.status, 200, JSON.stringify(start.json));
      userSecret = base32Decode(start.json.secretBase32);
      const confirm = await env.call(
        'POST',
        '/api/auth/mfa/setup/confirm',
        { code: totpCodeForStep(userSecret, currentTotpStep()) },
        userToken
      );
      assert.equal(confirm.status, 200, JSON.stringify(confirm.json));
      userRecovery = confirm.json.recoveryCodes;
      const login = await env.login('mfa_user');
      assert.equal(login.json.mfaRequired, true);
      assert.equal(login.json.enrollmentRequired, false);
    });

    await t.test('an administrator can reset a user who lost their phone', async () => {
      const reset = await env.call('POST', `/api/master/users/${env.ids.userId}/mfa/reset`, {}, adminToken);
      assert.equal(reset.status, 200, JSON.stringify(reset.json));
      assert.equal(reset.json.hadMfa, true);
      const login = await env.login('mfa_user');
      assert.ok(login.json.sessionToken, 'password-only sign-in after reset');
      const self = await env.call('POST', `/api/master/users/${env.ids.adminId}/mfa/reset`, {}, adminToken);
      assert.equal(self.status, 400, 'administrators cannot reset their own factor');
    });

    await t.test('an ordinary user cannot reset someone else', async () => {
      const res = await env.call('POST', `/api/master/users/${env.ids.adminId}/mfa/reset`, {}, userToken);
      assert.equal(res.status, 403);
      assert.ok(userRecovery.length === 10);
    });
  } finally {
    await env.close();
  }
});
