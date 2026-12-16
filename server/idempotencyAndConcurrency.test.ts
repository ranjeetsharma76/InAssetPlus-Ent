/**
 * Regression tests for durable Idempotency-Key replay protection,
 * PUT /api/assets/:id optimistic concurrency (expected_updated_at -> 409 Conflict),
 * and document download Cache-Control: private, no-store headers.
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
import { withIdempotency } from './utils/idempotency.ts';
import { registerAssetRoutes } from './routes/assetRoutes.ts';
import { registerDocumentRoutes } from './routes/documentRoutes.ts';

async function withTestApp<T>(
  fn: (ctx: {
    baseUrl: string;
    token: string;
    assetId: number;
    assetUpdatedAt: string;
    docId: number;
  }) => Promise<T>
): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-b4b5-'));
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: path.join(tmpDir, 'b4b5.sqlite'),
    configPath: path.join(tmpDir, 'db-runtime.enc.json'),
  });

  const db = getActiveDb();
  const now = new Date().toISOString();
  const pwHash = hashPassword('B4Test!2026');

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );
  const companyId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('IDEMP', 'Idempotency Corp', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const siteId = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'HQ', 'HQ Site', 'IND', 1, ?, ?)`,
      [companyId, now, now]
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
       VALUES ('admin_test', 'Admin Test', 'Administrator', NULL, 'admin@idemp.local', ?, 'LOCAL', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );
  await ensureEnterpriseRbacSeeded(db);

  const assetId = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, asset_domain,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-IDM-01', 'Initial Laptop', ?, ?, 'ITAM', '85000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
      [companyId, categoryId, siteId, now, userId, now, userId]
    )
  );

  // Seed one PDF BLOB document to test Cache-Control download headers
  const docId = Number(
    await db.executeInsert(
      `INSERT INTO asset_documents (
         company_id, asset_id, document_category, original_filename, storage_key,
         content_type, file_size_bytes, sha256_hash, document_date, uploaded_by_user_id, uploaded_at
       ) VALUES (?, ?, 'INVOICE', 'invoice.pdf', 'doc-test.pdf', 'application/pdf', 13, 'deadbeef', '2026-12-16', ?, ?)`,
      [companyId, assetId, userId, now]
    )
  );
  await db.execute(
    `INSERT INTO asset_document_blobs (
       document_id, storage_key, content_type, file_size_bytes, sha256_hash, blob_content, migrated_at
     ) VALUES (?, 'doc-test.pdf', 'application/pdf', 13, 'deadbeef', ?, ?)`,
    [docId, Buffer.from('%PDF-1.4\ntest'), now]
  );

  const rawToken = crypto.randomBytes(32).toString('hex');
  const publicId = `sess_${crypto.randomBytes(8).toString('hex')}`;
  await db.execute(
    `INSERT INTO user_sessions (user_id, session_token, session_token_hash, session_public_id, auth_provider, expires_at, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, 'LOCAL_AUTH', ?, ?, ?)`,
    [userId, publicId, hashSessionToken(rawToken), publicId, new Date(Date.now() + 3600_000).toISOString(), now, now]
  );

  clearAuthorizationCache();

  let execCount = 0;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(sessionHydrationMiddleware);

  // Direct handler probe for withIdempotency behavior (key-order canonicalization, 4xx non-caching, 409 mismatch)
  app.post('/test/idempotent', apiAuthGuard, async (req, res) => {
    return await withIdempotency(req, res, 'test:op', req.user!.id, async () => {
      if (req.body?.fail === true) {
        return { status: 400, body: { error: 'Bad input' } };
      }
      execCount += 1;
      return { status: 200, body: { ok: true, count: execCount, echo: req.body?.amount ?? null } };
    });
  });

  app.use('/api', apiAuthGuard, apiRbacGuard);
  registerAssetRoutes(app);
  registerDocumentRoutes(app);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    return await fn({ baseUrl, token: rawToken, assetId, assetUpdatedAt: now, docId });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await shutdownDatabaseProviders().catch(() => {});
    if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = prevDataDir;
    if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
    else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Idempotency-Key replays cached 2xx responses and rejects payload mismatches with 409', async () => {
  await withTestApp(async ({ baseUrl, token }) => {
    const headersBase = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // 1. Failed 4xx response is not cached and can be retried under the same key once fixed
    const badRes = await fetch(`${baseUrl}/test/idempotent`, {
      method: 'POST',
      headers: { ...headersBase, 'Idempotency-Key': 'key-alpha' },
      body: JSON.stringify({ fail: true, amount: 100 }),
    });
    assert.equal(badRes.status, 400);

    // 2. Successful execution caches outcome
    const firstOk = await fetch(`${baseUrl}/test/idempotent`, {
      method: 'POST',
      headers: { ...headersBase, 'Idempotency-Key': 'key-alpha' },
      body: JSON.stringify({ amount: 100, note: 'hi' }),
    });
    assert.equal(firstOk.status, 200);
    assert.equal(firstOk.headers.get('x-idempotent-replay'), null);
    assert.deepEqual(await firstOk.json(), { ok: true, count: 1, echo: 100 });

    // 3. Replaying same key with reordered JSON keys replays cached result without incrementing count
    const replayOk = await fetch(`${baseUrl}/test/idempotent`, {
      method: 'POST',
      headers: { ...headersBase, 'Idempotency-Key': 'key-alpha' },
      body: JSON.stringify({ note: 'hi', amount: 100 }),
    });
    assert.equal(replayOk.status, 200);
    assert.equal(replayOk.headers.get('x-idempotent-replay'), 'true');
    assert.deepEqual(await replayOk.json(), { ok: true, count: 1, echo: 100 });

    // 4. Reusing same key with different payload returns 409 Conflict
    const conflictRes = await fetch(`${baseUrl}/test/idempotent`, {
      method: 'POST',
      headers: { ...headersBase, 'Idempotency-Key': 'key-alpha' },
      body: JSON.stringify({ amount: 250, note: 'hi' }),
    });
    assert.equal(conflictRes.status, 409);
  });
});

test('PUT /api/assets/:id rejects stale expected_updated_at with 409 Conflict', async () => {
  await withTestApp(async ({ baseUrl, token, assetId, assetUpdatedAt }) => {
    const put = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/assets/${assetId}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      return { status: res.status, json: await res.json() };
    };

    const first = await put({
      name: 'Updated Once',
      expected_updated_at: assetUpdatedAt,
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.asset.name, 'Updated Once');
    assert.notEqual(first.json.asset.updated_at, assetUpdatedAt);

    // Second save using original stale expected_updated_at must fail 409 and preserve 'Updated Once'
    const stale = await put({
      name: 'Stale Overwrite Attempt',
      expected_updated_at: assetUpdatedAt,
    });
    assert.equal(stale.status, 409);

    const freshGet = await fetch(`${baseUrl}/api/assets/${assetId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const freshBody: any = await freshGet.json();
    assert.equal(freshBody.asset.name, 'Updated Once');
  });
});

test('GET /api/documents/:id/download returns Cache-Control: private, no-store and nosniff', async () => {
  await withTestApp(async ({ baseUrl, token, docId }) => {
    const res = await fetch(`${baseUrl}/api/documents/${docId}/download`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });
});
