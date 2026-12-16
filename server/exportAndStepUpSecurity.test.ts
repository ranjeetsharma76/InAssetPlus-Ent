/**
 * Verification tests for:
 *  1. Export rate-limiting (`createDataExportRateLimitMiddleware`) skipping template.csv
 *  2. `DATA_EXPORTED` immutable audit log records on CSV/Excel exports
 *  3. Step-up verification (TOTP MFA / Password fallback) on `DELETE /api/master/companies/:id`
 *
 * Strictly isolated in os.tmpdir() — never touches data/inasset.db.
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
import {
  sessionHydrationMiddleware,
  apiAuthGuard,
  hashPassword,
  hashSessionToken,
} from './middleware/authMiddleware.ts';
import {
  createDataExportRateLimitMiddleware,
  resetRateLimitersForTests,
} from './middleware/securityHeadersAndRateLimit.ts';
import { registerAssetRoutes } from './routes/assetRoutes.ts';
import { registerMasterDataRoutes } from './routes/masterDataRoutes.ts';
import {
  startEnrolment,
  confirmEnrolment,
  base32Decode,
  totpCodeForStep,
  currentTotpStep,
} from './auth/mfaService.ts';

async function withSecurityApp<T>(
  fn: (ctx: {
    baseUrl: string;
    token: string;
    userId: number;
    companyA: number;
    companyB: number;
    companyC: number;
  }) => Promise<T>
): Promise<T> {
  resetRateLimitersForTests();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-exp-stepup-'));
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  const prevMfaKey = process.env.ASSETPLUS_MFA_KEY;
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ASSETPLUS_MFA_KEY = crypto.randomBytes(32).toString('hex');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: path.join(tmpDir, 'sec.sqlite'),
    configPath: path.join(tmpDir, 'db-runtime.enc.json'),
  });

  const db = getActiveDb();
  const now = new Date().toISOString();
  const pwHash = hashPassword('StepUpPass!2026');

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );
  const insertCompany = async (code: string, name: string) =>
    Number(
      await db.executeInsert(
        `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
         VALUES (?, ?, 'INR', 1, ?, ?)`,
        [code, name, now, now]
      )
    );

  const companyA = await insertCompany('PRIM', 'Primary Corp');
  const companyB = await insertCompany('SEC2', 'Second Corp');
  const companyC = await insertCompany('TER3', 'Third Corp');

  const siteId = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'HQ', 'HQ Site', 'IND', 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const categoryId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-HW', 'IT Hardware', 1, ?, ?)`,
      [now, now]
    )
  );
  const userId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('secadmin', 'Sec Admin', 'Administrator', NULL, 'secadmin@local.test', ?, 'LOCAL', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );
  await ensureEnterpriseRbacSeeded(db);

  await db.executeInsert(
    `INSERT INTO assets (
       company_id, asset_number, name, category_id, site_id, asset_domain,
       acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
       created_at, created_by_user_id, updated_at, updated_by_user_id
     ) VALUES (?, 'AST-SEC-01', 'Sec Laptop', ?, ?, 'ITAM', '50000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
    [companyA, categoryId, siteId, now, userId, now, userId]
  );

  const rawToken = crypto.randomBytes(32).toString('hex');
  const publicId = `sess_${crypto.randomBytes(8).toString('hex')}`;
  await db.execute(
    `INSERT INTO user_sessions (user_id, session_token, session_token_hash, session_public_id, auth_provider, expires_at, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, 'LOCAL_AUTH', ?, ?, ?)`,
    [userId, publicId, hashSessionToken(rawToken), publicId, new Date(Date.now() + 3600_000).toISOString(), now, now]
  );

  clearAuthorizationCache();

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard, apiRbacGuard);
  app.use('/api', createDataExportRateLimitMiddleware({ maxRequests: 3, windowMs: 60_000 }));
  registerAssetRoutes(app);
  registerMasterDataRoutes(app);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    return await fn({ baseUrl, token: rawToken, userId, companyA, companyB, companyC });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await shutdownDatabaseProviders().catch(() => {});
    if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = prevDataDir;
    if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
    else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
    if (prevMfaKey === undefined) delete process.env.ASSETPLUS_MFA_KEY;
    else process.env.ASSETPLUS_MFA_KEY = prevMfaKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Export rate limiter throttles excess bulk exports (429), skips template.csv, and logs DATA_EXPORTED', async () => {
  await withSecurityApp(async ({ baseUrl, token, userId }) => {
    const headers = { Authorization: `Bearer ${token}` };

    // 3 bulk CSV exports should succeed and record DATA_EXPORTED audit ledger events
    for (let i = 1; i <= 3; i++) {
      const res = await fetch(`${baseUrl}/api/assets/export.csv`, { headers });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-ratelimit-limit'), '3');
      assert.equal(res.headers.get('x-ratelimit-remaining'), String(3 - i));
    }

    // 4th export hits 429 Too Many Requests with Retry-After
    const throttled = await fetch(`${baseUrl}/api/assets/export.csv`, { headers });
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1);

    // Master import template downloads bypass the export rate limit
    const tpl = await fetch(`${baseUrl}/api/master/employees/template.csv`, { headers });
    assert.equal(tpl.status, 200);

    // Verify DATA_EXPORTED entries in audit_logs for the 3 successful exports (and NOT for template)
    const logs = await getActiveDb().queryAll<any>(
      `SELECT event_type, target_type, target_id, after_json FROM audit_logs WHERE event_type = 'DATA_EXPORTED' ORDER BY id ASC`
    );
    assert.equal(logs.length, 3);
    const parsed = JSON.parse(logs[0].after_json);
    assert.equal(parsed.format, 'CSV');
    assert.equal(parsed.actorUsername, 'secadmin');
    assert.equal(Number(logs[0].target_id), userId);
  });
});

test('DELETE /api/master/companies/:id enforces password step-up and TOTP 2FA step-up', async () => {
  await withSecurityApp(async ({ baseUrl, token, userId, companyB, companyC }) => {
    const db = getActiveDb();

    const del = async (compId: number, payload?: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/master/companies/${compId}?mode=force`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload || {}),
      });
      return { status: res.status, json: (await res.json()) as any };
    };

    // Phase 1: User does not have MFA enrolled yet -> requires valid current password
    const missingPw = await del(companyB);
    assert.equal(missingPw.status, 403);
    assert.equal(missingPw.json.code, 'STEP_UP_PASSWORD_REQUIRED');

    const badPw = await del(companyB, { step_up_password: 'WrongPassword!' });
    assert.equal(badPw.status, 403);
    assert.equal(badPw.json.code, 'STEP_UP_PASSWORD_INVALID');

    const okPw = await del(companyB, { step_up_password: 'StepUpPass!2026' });
    assert.equal(okPw.status, 200);
    assert.equal(okPw.json.action, 'DELETED');

    // Phase 2: Enroll TOTP MFA -> requires current 6-digit TOTP code (and rejects replays)
    const { secretBase32 } = await startEnrolment(db, userId, 'secadmin');
    const secret = base32Decode(secretBase32);
    const setupStep = currentTotpStep() - 1;
    await confirmEnrolment(db, userId, totpCodeForStep(secret, setupStep));

    const missingTotp = await del(companyC);
    assert.equal(missingTotp.status, 403);
    assert.equal(missingTotp.json.code, 'STEP_UP_MFA_REQUIRED');

    const wrongTotp = await del(companyC, { step_up_code: '000000' });
    assert.equal(wrongTotp.status, 403);
    assert.equal(wrongTotp.json.code, 'STEP_UP_MFA_INVALID');

    const liveCode = totpCodeForStep(secret, currentTotpStep());
    const okTotp = await del(companyC, { step_up_code: liveCode });
    assert.equal(okTotp.status, 200);
    assert.equal(okTotp.json.action, 'DELETED');

    // Verify immutable COMPANY_DELETED ledger entries exist for both deletions
    const deletedEvents = await db.queryAll<any>(
      `SELECT target_id, after_json FROM audit_logs WHERE event_type = 'COMPANY_DELETED' ORDER BY id ASC`
    );
    assert.equal(deletedEvents.length, 2);
    assert.equal(JSON.parse(deletedEvents[0].after_json).stepUpMethod, 'PASSWORD');
    assert.equal(JSON.parse(deletedEvents[1].after_json).stepUpMethod, 'TOTP');
  });
});
