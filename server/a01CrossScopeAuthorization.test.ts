/**
 * AssetPlus Enterprise Edition — Audit A-01 / A-05 regression suite
 *
 * A-01: a permission held in company A must never authorize writes to records of company B,
 *       even when the user holds some other role (e.g. self-service custodian) in company B;
 *       and a site-scoped role must not authorize writes to records of another site.
 * A-05: foreign references in a request body (stockroom, contract) must belong to the
 *       record's own legal entity.
 *
 * Strictly isolated in os.tmpdir() — never touches data/inasset.db.
 * Run with: npx tsx --test server/a01CrossScopeAuthorization.test.ts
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
import { registerItamRoutes } from './itamRoutes.ts';
import { assertReferenceInCompany, assertVendorInScope } from './security/referenceIntegrity.ts';

interface Env {
  baseUrl: string;
  ids: Record<string, number>;
  tokens: Record<string, string>;
  put: (url: string, token: string, body: any) => Promise<{ status: number; json: any }>;
  get: (url: string, token: string) => Promise<{ status: number; json: any }>;
  close: () => Promise<void>;
}

async function createEnv(): Promise<Env> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-a01-'));
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: path.join(tmpDir, 'a01.sqlite'),
    configPath: path.join(tmpDir, 'db-runtime.enc.json'),
  });

  const db = getActiveDb();
  const now = new Date().toISOString();
  const pwHash = hashPassword('A01Scope!2026');

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );
  const company = async (code: string) =>
    Number(
      await db.executeInsert(
        `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
         VALUES (?, ?, 'INR', 1, ?, ?)`,
        [code, `${code} Corp`, now, now]
      )
    );
  const site = async (companyId: number, code: string) =>
    Number(
      await db.executeInsert(
        `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 'IND', 1, ?, ?)`,
        [companyId, code, code, now, now]
      )
    );

  const companyA = await company('ALPHA');
  const companyB = await company('BETA');
  const siteA1 = await site(companyA, 'A-1');
  const siteA2 = await site(companyA, 'A-2');
  const siteB1 = await site(companyB, 'B-1');
  const categoryId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at) VALUES ('IT-HW', 'IT Hardware', 1, ?, ?)`,
      [now, now]
    )
  );
  const adminId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('sysadmin', 'Global Admin', 'Administrator', NULL, 'sysadmin@assetplus.local', ?, 'LOCAL', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );
  await ensureEnterpriseRbacSeeded(db);

  const asset = async (companyId: number, siteId: number, num: string) =>
    Number(
      await db.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, name, category_id, site_id, asset_domain,
           acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
           created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, ?, ?, ?, ?, 'ITAM', '100000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
        [companyId, num, `Laptop ${num}`, categoryId, siteId, now, adminId, now, adminId]
      )
    );
  const assetA1 = await asset(companyA, siteA1, 'AST-A1');
  const assetA2 = await asset(companyA, siteA2, 'AST-A2');
  const assetB1 = await asset(companyB, siteB1, 'AST-B1');

  const stockroomB = Number(
    await db.executeInsert(
      `INSERT INTO stockrooms (company_id, site_id, code, name, stockroom_type, capacity, is_active, created_at, updated_at)
       VALUES (?, ?, 'SR-B', 'Beta store', 'IT_STOCKROOM', 100, 1, ?, ?)`,
      [companyB, siteB1, now, now]
    )
  );
  const stockroomA = Number(
    await db.executeInsert(
      `INSERT INTO stockrooms (company_id, site_id, code, name, stockroom_type, capacity, is_active, created_at, updated_at)
       VALUES (?, ?, 'SR-A', 'Alpha store', 'IT_STOCKROOM', 100, 1, ?, ?)`,
      [companyA, siteA1, now, now]
    )
  );

  const token = async (userId: number) => {
    const raw = crypto.randomBytes(32).toString('hex');
    const publicId = `sess_${crypto.randomBytes(8).toString('hex')}`;
    await db.execute(
      `INSERT INTO user_sessions (user_id, session_token, session_token_hash, session_public_id, auth_provider, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, 'LOCAL_AUTH', ?, ?, ?)`,
      [userId, publicId, hashSessionToken(raw), publicId, new Date(Date.now() + 3600_000).toISOString(), now, now]
    );
    return raw;
  };
  const user = async (
    username: string,
    homeCompany: number,
    assignments: Array<{ role: string; scope: 'COMPANY' | 'SITE'; companyId: number; siteId?: number }>
  ) => {
    const id = Number(
      await db.executeInsert(
        `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
         VALUES (?, ?, 'AssetManager', ?, ?, ?, 'LOCAL', 1, ?, ?)`,
        [username, username, homeCompany, `${username}@assetplus.local`, pwHash, now, now]
      )
    );
    for (const a of assignments) {
      const role = await db.queryOne<{ id: number }>('SELECT id FROM rbac_roles WHERE code = ?', [a.role]);
      assert.ok(role, `role ${a.role} seeded`);
      await db.execute(
        `INSERT INTO rbac_user_role_assignments (
           user_id, role_id, scope_type, company_id, site_id, is_active, assigned_by_user_id, assignment_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, 'A-01 fixture', ?, ?)`,
        [id, role!.id, a.scope, a.companyId, a.siteId ?? null, adminId, now, now]
      );
    }
    clearAuthorizationCache();
    return token(id);
  };

  const tokens = {
    // IT asset manager in Alpha, but only a self-service custodian in Beta (home company = Beta)
    mixed: await user('mixed_user', companyB, [
      { role: 'IT_ASSET_MANAGER', scope: 'COMPANY', companyId: companyA },
      { role: 'EMPLOYEE_CUSTODIAN', scope: 'COMPANY', companyId: companyB },
    ]),
    // IT asset manager for Alpha site A-1 only
    siteOnly: await user('site_a1_itam', companyA, [
      { role: 'IT_ASSET_MANAGER', scope: 'SITE', companyId: companyA, siteId: siteA1 },
    ]),
    // IT asset manager for the whole of Beta
    betaItam: await user('beta_itam', companyB, [
      { role: 'IT_ASSET_MANAGER', scope: 'COMPANY', companyId: companyB },
    ]),
  };

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard);
  app.use('/api', apiRbacGuard);
  registerItamRoutes(app);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, url: string, tok: string, body?: any) => {
    const resp = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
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
    baseUrl,
    ids: { companyA, companyB, siteA1, siteA2, siteB1, assetA1, assetA2, assetB1, stockroomA, stockroomB },
    tokens,
    put: (url, tok, body) => call('PUT', url, tok, body),
    get: (url, tok) => call('GET', url, tok),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await shutdownDatabaseProviders().catch(() => {});
      if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
      else process.env.INASSET_DATA_DIR = prevDataDir;
      if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
      else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('A-01 / A-05: record-level writes are bound to the permission scope of the record', async (t) => {
  const env = await createEnv();
  try {
    const { ids, tokens } = env;

    await t.test('legitimate update inside the permitted company still succeeds', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetA1}`, tokens.mixed, { hostname: 'alpha-a1' });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    });

    await t.test('permission in company A does not authorize writes to company B', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetB1}`, tokens.mixed, { hostname: 'hijacked' });
      assert.equal(res.status, 403, JSON.stringify(res.json));
    });

    await t.test('a company-wide holder in B can still update B', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetB1}`, tokens.betaItam, { hostname: 'beta-b1' });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    });

    await t.test('site-scoped role can update its own site', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetA1}`, tokens.siteOnly, { hostname: 'a1-site' });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    });

    await t.test('site-scoped role cannot update another site of the same company', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetA2}`, tokens.siteOnly, { hostname: 'a2-site' });
      assert.equal(res.status, 403, JSON.stringify(res.json));
    });

    await t.test('A-05: stockroom from another company is rejected', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetA1}`, tokens.mixed, { stockroom_id: ids.stockroomB });
      assert.equal(res.status, 400, JSON.stringify(res.json));
    });

    await t.test('A-05: stockroom from the same company is accepted', async () => {
      const res = await env.put(`/api/itam/hardware/${ids.assetA1}`, tokens.mixed, { stockroom_id: ids.stockroomA });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    });

    await t.test('A-05: helper accepts same-company and global vendors, rejects other companies', async () => {
      const db = getActiveDb();
      const now = new Date().toISOString();
      const mkVendor = async (code: string, scope: number | null) =>
        Number(
          await db.executeInsert(
            `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`,
            [scope, code, code, now, now]
          )
        );
      const globalVendor = await mkVendor('V-GLOBAL', null);
      const alphaVendor = await mkVendor('V-ALPHA', ids.companyA);
      const betaVendor = await mkVendor('V-BETA', ids.companyB);
      assert.equal(await assertVendorInScope(db, globalVendor, ids.companyA), globalVendor);
      assert.equal(await assertVendorInScope(db, alphaVendor, ids.companyA), alphaVendor);
      await assert.rejects(assertVendorInScope(db, betaVendor, ids.companyA), /does not belong/);
      assert.equal(await assertVendorInScope(db, null, ids.companyA), null);
      await assert.rejects(assertReferenceInCompany(db, 'sites', ids.siteB1, ids.companyA, 'site'), /does not belong/);
      assert.equal(await assertReferenceInCompany(db, 'sites', ids.siteA2, ids.companyA, 'site'), ids.siteA2);
      await assert.rejects(assertReferenceInCompany(db, 'sites', 'abc', ids.companyA, 'site'), /Invalid site/);
    });

    await t.test('default company resolves to where the route permission holds, not the home company', async () => {
      const res = await env.get('/api/itam/hardware', tokens.mixed);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const companies = new Set((res.json as any[]).map((r) => Number(r.company_id)));
      assert.deepEqual(Array.from(companies), [ids.companyA]);
    });

    await t.test('explicitly requesting company B for a company-A permission is refused', async () => {
      const res = await env.get(`/api/itam/hardware?company_id=${ids.companyB}`, tokens.mixed);
      assert.equal(res.status, 403, JSON.stringify(res.json));
    });
  } finally {
    await env.close();
  }
});
