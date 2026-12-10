/**
 * AssetPlus Enterprise Edition — Wave 2 Enterprise RBAC Verification Suite
 * (Wave 2A Foundation, Wave 2B Engine & Route Registry, Wave 2D Maker-Checker & Delegations,
 *  Wave 2E Multi-Company, Site-Level, Custodian & Scoped Administration)
 *
 * Strictly isolated in os.tmpdir() — NEVER touches data/inasset.db.
 * Run with: npx tsx --test server/wave2EnterpriseRbac.test.ts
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
import {
  MSSQL_MIGRATIONS,
  SQLITE_MIGRATIONS,
} from './database/versionedMigrations.ts';
import {
  PERMISSION_CATALOGUE,
} from './rbac/permissionCatalogue.ts';
import {
  ENTERPRISE_ROLE_TEMPLATES,
} from './rbac/roleTemplates.ts';
import {
  ensureEnterpriseRbacSeeded,
  mapLegacyRoleConservatively,
} from './rbac/rbacSeedAndMigration.ts';
import {
  clearAuthorizationCache,
  resolveUserAuthorizationContext,
} from './rbac/authorizationEngine.ts';
import { apiRbacGuard } from './rbac/routeAuthorizationRegistry.ts';
import {
  sessionHydrationMiddleware,
  apiAppEntitlementGuard,
  hashPassword,
  hashSessionToken,
} from './middleware/authMiddleware.ts';
import { registerAuthRoutes } from './routes/authRoutes.ts';
import { registerRbacRoutes } from './routes/rbacRoutes.ts';
import { registerMasterDataRoutes } from './routes/masterDataRoutes.ts';
import { registerAssetRoutes } from './routes/assetRoutes.ts';
import { registerFinancialRoutes } from './routes/financialRoutes.ts';
import { registerYearCloseRoutes } from './routes/yearCloseRoutes.ts';
import { registerPlatformRoutes } from './platformRoutes.ts';
import { registerEamRoutes } from './eamRoutes.ts';
import { registerAdminBackupRoutes } from './routes/adminBackupRoutes.ts';
import { registerProvisioningRoutes } from './routes/provisioningRoutes.ts';
import { executeScheduledReport } from './services/reportGovernanceService.ts';

interface IsolatedRbacTestEnv {
  tmpDir: string;
  baseUrl: string;
  server: http.Server;
  companyAId: number;
  companyBId: number;
  siteA1Id: number;
  siteA2Id: number;
  siteB1Id: number;
  categoryId: number;
  emp1Id: number;
  emp2Id: number;
  assetA1Emp1Id: number;
  assetA2Emp2Id: number;
  assetANoSiteId: number;
  assetB1Id: number;
  woA1Id: number;
  woA2Id: number;
  globalAdminId: number;
  createSessionToken: (userId: number) => Promise<string>;
  createUserWithRole: (opts: {
    username: string;
    displayName: string;
    legacyRole?: string;
    companyId?: number | null;
    employeeId?: number | null;
    assignments?: Array<{
      roleCode: string;
      scopeType: 'GLOBAL' | 'COMPANY' | 'SITE';
      companyId?: number | null;
      siteId?: number | null;
    }>;
  }) => Promise<{ userId: number; token: string }>;
  apiFetch: (
    urlPath: string,
    opts?: {
      method?: string;
      token?: string;
      companyHeader?: number | null;
      body?: any;
    }
  ) => Promise<{ status: number; json: any }>;
  close: () => Promise<void>;
}

async function createIsolatedRbacEnv(): Promise<IsolatedRbacTestEnv> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave2-rbac-'));
  const dbPath = path.join(tmpDir, 'wave2-test.sqlite');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: dbPath,
    configPath: cfgPath,
  });

  const db = getActiveDb();
  const now = new Date().toISOString();
  const pwHash = hashPassword('TestPass!2026');

  // Seed core reference data (2 companies, 3 sites, 2 employees, 4 assets, 2 EAM work orders)
  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );
  const companyAId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('COMP_A', 'Alpha Legal Entity', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const companyBId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('COMP_B', 'Beta Legal Entity', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );

  await db.executeInsert(
    `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
     VALUES (?, 'STAT_A', 'Alpha Statutory Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
    [companyAId, now, now]
  );
  await db.executeInsert(
    `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
     VALUES (?, 'STAT_B', 'Beta Statutory Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
    [companyBId, now, now]
  );

  const siteA1Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'A-S1', 'Alpha Plant 1', 1, ?, ?)`,
      [companyAId, now, now]
    )
  );
  const siteA2Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'A-S2', 'Alpha Plant 2', 1, ?, ?)`,
      [companyAId, now, now]
    )
  );
  const siteB1Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'B-S1', 'Beta Plant 1', 1, ?, ?)`,
      [companyBId, now, now]
    )
  );

  const categoryId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-LAP', 'Laptops & Workstations', 1, ?, ?)`,
      [now, now]
    )
  );

  const emp1Id = Number(
    await db.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, employment_status, site_id, created_at, updated_at)
       VALUES (?, 'EMP-001', 'Asha', 'Rao', 'Asha Rao', 'ACTIVE', ?, ?, ?)`,
      [companyAId, siteA1Id, now, now]
    )
  );
  const emp2Id = Number(
    await db.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, employment_status, site_id, created_at, updated_at)
       VALUES (?, 'EMP-002', 'Vikram', 'Sen', 'Vikram Sen', 'ACTIVE', ?, ?, ?)`,
      [companyAId, siteA2Id, now, now]
    )
  );

  // Create initial Global Admin user BEFORE seeding RBAC (tests legacy Administrator -> GLOBAL_ADMIN migration too)
  const globalAdminId = Number(
    await db.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (NULL, 'global_admin', 'Global Administrator', ?, 'Administrator', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );

  await ensureEnterpriseRbacSeeded(db);
  clearAuthorizationCache();

  // Seed assets across Company A (Site 1 / Emp 1, Site 2 / Emp 2, Site 2 unassigned) and Company B (Site B1)
  const assetA1Emp1Id = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-A1-01', 'Alpha Site 1 Laptop', ?, ?, ?, '85000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
      [companyAId, categoryId, siteA1Id, emp1Id, now, globalAdminId, now, globalAdminId]
    )
  );
  const assetA2Emp2Id = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-A2-01', 'Alpha Site 2 Server', ?, ?, ?, '150000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
      [companyAId, categoryId, siteA2Id, emp2Id, now, globalAdminId, now, globalAdminId]
    )
  );
  const assetANoSiteId = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-A2-02', 'Alpha Site 2 Stock Asset', ?, ?, NULL, '60000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_STOCK', 'GOOD', ?, ?, ?, ?)`,
      [companyAId, categoryId, siteA2Id, now, globalAdminId, now, globalAdminId]
    )
  );
  const assetB1Id = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-B1-01', 'Beta Plant 1 Machine', ?, ?, NULL, '220000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
      [companyBId, categoryId, siteB1Id, now, globalAdminId, now, globalAdminId]
    )
  );

  // Seed EAM work orders at Site A1 and Site A2 (site inherited from joined asset a.site_id)
  const woA1Id = Number(
    await db.executeInsert(
      `INSERT INTO eam_work_orders (
         company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, summary,
         created_by_user_id, created_at, updated_at
       ) VALUES (?, 'WO-A1-001', ?, 'PREVENTIVE', 'MEDIUM', 'OPEN', '2026-11-28', 'Calibrate Line 1', ?, ?, ?)`,
      [companyAId, assetA1Emp1Id, globalAdminId, now, now]
    )
  );
  const woA2Id = Number(
    await db.executeInsert(
      `INSERT INTO eam_work_orders (
         company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, summary,
         created_by_user_id, created_at, updated_at
       ) VALUES (?, 'WO-A2-001', ?, 'CORRECTIVE', 'HIGH', 'OPEN', '2026-11-28', 'Inspect Chiller 2', ?, ?, ?)`,
      [companyAId, assetA2Emp2Id, globalAdminId, now, now]
    )
  );

  // Create Express test app mirroring production middleware ordering
  const app = express();
  app.use(cookieParser());
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', sessionHydrationMiddleware);
  app.use('/api', apiRbacGuard);
  app.use('/api', apiAppEntitlementGuard);

  registerProvisioningRoutes(app);
  registerAuthRoutes(app);
  registerRbacRoutes(app);
  registerMasterDataRoutes(app);
  registerAssetRoutes(app);
  registerFinancialRoutes(app);
  registerYearCloseRoutes(app);
  registerPlatformRoutes(app);
  registerEamRoutes(app);
  registerAdminBackupRoutes(app);

  // Deliberately unregistered route to verify deny-by-default apiRbacGuard
  app.get('/api/unregistered-probe-endpoint', (_req, res) => {
    res.json({ leaked: true });
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const createSessionToken = async (userId: number): Promise<string> => {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(token);
    const publicId = crypto.randomBytes(12).toString('hex');
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    await db.execute(
      `INSERT INTO user_sessions (
         user_id, session_token, session_token_hash, session_public_id,
         ip_address, user_agent, created_at, last_seen_at, expires_at, absolute_expires_at
       ) VALUES (?, ?, ?, ?, '127.0.0.1', 'wave2-test', ?, ?, ?, ?)`,
      [userId, tokenHash, tokenHash, publicId, createdAt, createdAt, expiresAt, expiresAt]
    );
    return token;
  };

  const createUserWithRole: IsolatedRbacTestEnv['createUserWithRole'] = async (opts) => {
    const ts = new Date().toISOString();
    const userId = Number(
      await db.executeInsert(
        `INSERT INTO users (company_id, username, display_name, password_hash, role_code, employee_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          opts.companyId ?? null,
          opts.username,
          opts.displayName,
          pwHash,
          opts.legacyRole || 'Viewer',
          opts.employeeId ?? null,
          ts,
          ts,
        ]
      )
    );

    for (const a of opts.assignments || []) {
      const roleRow = await db.queryOne<{ id: number }>(
        'SELECT id FROM rbac_roles WHERE code = ?',
        [a.roleCode]
      );
      assert.ok(roleRow, `RBAC role '${a.roleCode}' must exist`);
      await db.execute(
        `INSERT INTO rbac_user_role_assignments (
           user_id, role_id, scope_type, company_id, site_id, is_active,
           assigned_by_user_id, assignment_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, 'Test seed', ?, ?)`,
        [
          userId,
          roleRow.id,
          a.scopeType,
          a.scopeType === 'GLOBAL' ? null : (a.companyId ?? null),
          a.scopeType === 'SITE' ? (a.siteId ?? null) : null,
          globalAdminId,
          ts,
          ts,
        ]
      );
    }
    clearAuthorizationCache();
    const token = await createSessionToken(userId);
    return { userId, token };
  };

  const apiFetch: IsolatedRbacTestEnv['apiFetch'] = async (urlPath, opts = {}) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (opts.token) {
      headers['Authorization'] = `Bearer ${opts.token}`;
    }
    if (opts.companyHeader) {
      headers['X-AssetPlus-Company-Id'] = String(opts.companyHeader);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearAuthorizationCache();
    await shutdownDatabaseProviders().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    tmpDir,
    baseUrl,
    server,
    companyAId,
    companyBId,
    siteA1Id,
    siteA2Id,
    siteB1Id,
    categoryId,
    emp1Id,
    emp2Id,
    assetA1Emp1Id,
    assetA2Emp2Id,
    assetANoSiteId,
    assetB1Id,
    woA1Id,
    woA2Id,
    globalAdminId,
    createSessionToken,
    createUserWithRole,
    apiFetch,
    close,
  };
}

test('1. Wave 2A: Migration 2026.11.008 SQLite/MSSQL parity, integrity, 15 system roles & 142 permissions idempotent seeding', async () => {
  // Check SQLite <-> MSSQL version list parity
  assert.deepEqual(
    SQLITE_MIGRATIONS.map((m) => m.version),
    MSSQL_MIGRATIONS.map((m) => m.version),
    'SQLite and MSSQL migrations must have identical version sequences'
  );
  const mssql202611008 = MSSQL_MIGRATIONS.find((m) => m.version === '2026.11.008');
  assert.ok(mssql202611008, 'MSSQL migration 2026.11.008 must exist');
  const mssqlSql = mssql202611008.upSql.join('\n');
  assert.equal(/\bAUTOINCREMENT\b/i.test(mssqlSql), false, 'MSSQL 2026.11.008 must not use AUTOINCREMENT');
  assert.equal(/COLLATE\s+NOCASE/i.test(mssqlSql), false, 'MSSQL 2026.11.008 must not use COLLATE NOCASE');
  assert.ok(mssqlSql.includes('[dbo].[rbac_user_role_assignments]'));
  assert.ok(mssqlSql.includes('[dbo].[rbac_workflow_delegations]'));

  const env = await createIsolatedRbacEnv();
  try {
    const db = getActiveDb();
    const integrity = await db.queryOne<{ integrity_check: string }>('PRAGMA integrity_check;');
    assert.equal(integrity?.integrity_check, 'ok');
    const fkCheck = await db.queryAll('PRAGMA foreign_key_check;');
    assert.equal(fkCheck.length, 0);

    const roleCount = await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM rbac_roles WHERE is_system = 1');
    const permCount = await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM rbac_permissions');
    assert.equal(Number(roleCount?.c), ENTERPRISE_ROLE_TEMPLATES.length);
    assert.equal(Number(roleCount?.c), 15);
    assert.equal(Number(permCount?.c), PERMISSION_CATALOGUE.length);
    assert.ok(Number(permCount?.c) >= 140);

    // Re-running seed must be strictly idempotent
    const secondRun = await ensureEnterpriseRbacSeeded(db);
    assert.equal(secondRun.seededRoles, 0);
    assert.equal(secondRun.migratedLegacyUsers, 0);
  } finally {
    await env.close();
  }
});

test('2. Wave 2A/2B: Conservative legacy migration & ZERO permissive fallback to users.role_code after revocation', async () => {
  const env = await createIsolatedRbacEnv();
  try {
    const db = getActiveDb();
    const now = new Date().toISOString();
    const pwHash = hashPassword('LegacyPass!2026');

    // Verify conservative legacy mapper NEVER promotes non-admin with NULL company_id to GLOBAL
    assert.equal(
      mapLegacyRoleConservatively({ role_code: 'AssetManager', company_id: null }),
      null,
      'Non-admin with NULL company_id must NEVER be inferred as GLOBAL'
    );
    assert.equal(
      mapLegacyRoleConservatively({ role_code: 'Finance', company_id: null }),
      null
    );
    assert.equal(
      mapLegacyRoleConservatively({ role_code: 'Viewer', company_id: null }),
      null
    );

    // Insert legacy Finance user with concrete company_id = A -> should migrate to FINANCE_MANAGER (COMPANY, A)
    const finUserId = Number(
      await db.executeInsert(
        `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
         VALUES (?, 'legacy_fin', 'Legacy Finance', ?, 'Finance', 1, ?, ?)`,
        [env.companyAId, pwHash, now, now]
      )
    );

    const migSummary = await ensureEnterpriseRbacSeeded(db);
    assert.equal(migSummary.migratedLegacyUsers, 1);
    clearAuthorizationCache();

    const finCtx = await resolveUserAuthorizationContext(finUserId, db);
    assert.equal(finCtx.isGlobalAdmin, false);
    assert.ok(finCtx.authorizedCompanyIds.has(env.companyAId));
    assert.equal(finCtx.authorizedCompanyIds.has(env.companyBId), false);

    // Unassigned user (no RBAC assignment) MUST have zero permissions and receive 403
    const unassigned = await env.createUserWithRole({
      username: 'unassigned_mgr',
      displayName: 'Unassigned AssetMgr',
      legacyRole: 'AssetManager',
      companyId: env.companyAId,
      assignments: [],
    });
    const orphanCtx = await resolveUserAuthorizationContext(unassigned.userId, db);
    assert.equal(orphanCtx.isGlobalAdmin, false);
    assert.equal(orphanCtx.assignments.length, 0);
    const orphanAssetsRes = await env.apiFetch(`/api/assets?company_id=${env.companyAId}`, {
      token: unassigned.token,
    });
    assert.equal(orphanAssetsRes.status, 403);

    // User with legacy role_code = 'Administrator' whose RBAC assignment is revoked -> MUST BE DENIED (no fallback!)
    const revokedAdmin = await env.createUserWithRole({
      username: 'revoked_admin',
      displayName: 'Revoked Admin',
      legacyRole: 'Administrator',
      companyId: null,
      assignments: [{ roleCode: 'GLOBAL_ADMIN', scopeType: 'GLOBAL' }],
    });
    const globalAdminToken = await env.createSessionToken(env.globalAdminId);
    const assignmentsRes = await env.apiFetch(`/api/rbac/users/${revokedAdmin.userId}/assignments`, {
      token: globalAdminToken,
    });
    assert.equal(assignmentsRes.status, 200);
    const assignmentId = assignmentsRes.json.assignments[0].id;

    // Revoke their GLOBAL_ADMIN assignment via API
    const revokeRes = await env.apiFetch(`/api/rbac/assignments/${assignmentId}/revoke`, {
      method: 'POST',
      token: globalAdminToken,
      body: { reason: 'Testing zero fallback to users.role_code' },
    });
    assert.equal(revokeRes.status, 200);

    // Immediately verify revoked user (who still has users.role_code = 'Administrator') is DENIED on admin & business endpoints
    const afterRevokeRoles = await env.apiFetch('/api/rbac/roles', { token: revokedAdmin.token });
    assert.equal(afterRevokeRoles.status, 403);
    const afterRevokeAssets = await env.apiFetch(`/api/assets?company_id=${env.companyAId}`, {
      token: revokedAdmin.token,
    });
    assert.equal(afterRevokeAssets.status, 403);
  } finally {
    await env.close();
  }
});

test('3. Wave 2E: Multi-company anti-mixing isolation & Site-level SQL isolation (Assets & EAM Work Orders)', async () => {
  const env = await createIsolatedRbacEnv();
  try {
    // Multi-company user: FINANCE_MANAGER in Company A + VIEWER in Company B
    const multiCo = await env.createUserWithRole({
      username: 'multi_co_user',
      displayName: 'Multi-Company Controller',
      companyId: env.companyAId,
      assignments: [
        { roleCode: 'FINANCE_MANAGER', scopeType: 'COMPANY', companyId: env.companyAId },
        { roleCode: 'VIEWER', scopeType: 'COMPANY', companyId: env.companyBId },
      ],
    });

    // Sees BOTH Company A and Company B in /api/master/companies
    const compsRes = await env.apiFetch('/api/master/companies', { token: multiCo.token });
    assert.equal(compsRes.status, 200);
    const compIds = compsRes.json.map((c: any) => Number(c.id)).sort();
    assert.deepEqual(compIds, [env.companyAId, env.companyBId].sort());

    // Can create a financial book in Company A (FINANCE_MANAGER), DENIED in Company B (VIEWER only!)
    const bookARes = await env.apiFetch('/api/financial-books', {
      method: 'POST',
      token: multiCo.token,
      companyHeader: env.companyAId,
      body: {
        company_id: env.companyAId,
        book_code: 'IFRS_A',
        book_name: 'IFRS Book Alpha',
        book_type: 'MANAGEMENT',
        currency_code: 'INR',
      },
    });
    assert.equal(bookARes.status, 201);

    const bookBRes = await env.apiFetch('/api/financial-books', {
      method: 'POST',
      token: multiCo.token,
      companyHeader: env.companyBId,
      body: {
        company_id: env.companyBId,
        book_code: 'IFRS_B',
        book_name: 'IFRS Book Beta',
        book_type: 'MANAGEMENT',
        currency_code: 'INR',
      },
    });
    assert.equal(bookBRes.status, 403, 'Company A Finance Manager permission must NEVER apply to Company B');

    // Site-scoped user: ASSET_MANAGER + MAINTENANCE_MANAGER at Site A1 ONLY
    const siteMgr = await env.createUserWithRole({
      username: 'site_a1_mgr',
      displayName: 'Site A1 Manager',
      companyId: env.companyAId,
      assignments: [
        { roleCode: 'ASSET_MANAGER', scopeType: 'SITE', companyId: env.companyAId, siteId: env.siteA1Id },
        { roleCode: 'MAINTENANCE_MANAGER', scopeType: 'SITE', companyId: env.companyAId, siteId: env.siteA1Id },
      ],
    });

    // Asset list MUST contain ONLY Site A1 asset (NOT Site A2, NOT Company B)
    const assetsRes = await env.apiFetch(`/api/assets?company_id=${env.companyAId}`, {
      token: siteMgr.token,
      companyHeader: env.companyAId,
    });
    assert.equal(assetsRes.status, 200);
    const returnedAssetIds = (assetsRes.json.assets || []).map((a: any) => Number(a.id));
    assert.deepEqual(returnedAssetIds, [env.assetA1Emp1Id]);

    // Direct asset detail for Site A2 MUST be 403
    const detailA2 = await env.apiFetch(`/api/assets/${env.assetA2Emp2Id}`, { token: siteMgr.token });
    assert.equal(detailA2.status, 403);
    const detailNoSite = await env.apiFetch(`/api/assets/${env.assetANoSiteId}`, { token: siteMgr.token });
    assert.equal(detailNoSite.status, 403);
    const detailA1 = await env.apiFetch(`/api/assets/${env.assetA1Emp1Id}`, { token: siteMgr.token });
    assert.equal(detailA1.status, 200);

    // EAM Work Orders MUST return ONLY Site A1 work order
    const woRes = await env.apiFetch(`/api/eam/work-orders?company_id=${env.companyAId}`, {
      token: siteMgr.token,
      companyHeader: env.companyAId,
    });
    assert.equal(woRes.status, 200);
    const woIds = (woRes.json || []).map((w: any) => Number(w.id));
    assert.deepEqual(woIds, [env.woA1Id]);

    // Cross-company site assignment integrity: assigning Site B1 under Company A MUST fail (400)
    const globalToken = await env.createSessionToken(env.globalAdminId);
    const badSiteAssign = await env.apiFetch('/api/rbac/assignments', {
      method: 'POST',
      token: globalToken,
      body: {
        user_id: siteMgr.userId,
        role_code: 'ASSET_MANAGER',
        scope_type: 'SITE',
        company_id: env.companyAId,
        site_id: env.siteB1Id,
      },
    });
    assert.equal(badSiteAssign.status, 400);
  } finally {
    await env.close();
  }
});

test('4. Wave 2E: Employee / Custodian self-only resource isolation (assets.self.read)', async () => {
  const env = await createIsolatedRbacEnv();
  try {
    const empUser = await env.createUserWithRole({
      username: 'asha_custodian',
      displayName: 'Asha Rao',
      companyId: env.companyAId,
      employeeId: env.emp1Id,
      assignments: [{ roleCode: 'EMPLOYEE_CUSTODIAN', scopeType: 'COMPANY', companyId: env.companyAId }],
    });

    // Listing assets returns ONLY Asha's own asset (assetA1Emp1Id)
    const listRes = await env.apiFetch(`/api/assets?company_id=${env.companyAId}`, {
      token: empUser.token,
      companyHeader: env.companyAId,
    });
    assert.equal(listRes.status, 200);
    const ids = (listRes.json.assets || []).map((a: any) => Number(a.id));
    assert.deepEqual(ids, [env.assetA1Emp1Id]);

    // Own asset detail -> 200; other employee's asset -> 403
    const ownDetail = await env.apiFetch(`/api/assets/${env.assetA1Emp1Id}`, { token: empUser.token });
    assert.equal(ownDetail.status, 200);
    const otherDetail = await env.apiFetch(`/api/assets/${env.assetA2Emp2Id}`, { token: empUser.token });
    assert.equal(otherDetail.status, 403);

    // Financials & Admin endpoints -> 403
    const finBooks = await env.apiFetch(`/api/financial-books?company_id=${env.companyAId}`, {
      token: empUser.token,
    });
    assert.equal(finBooks.status, 403);
    const rbacRoles = await env.apiFetch('/api/rbac/roles', { token: empUser.token });
    assert.equal(rbacRoles.status, 403);
  } finally {
    await env.close();
  }
});

test('5. Wave 2E: Scoped Admin ceilings, privilege escalation prevention & last-Global-Admin lockout protection', async () => {
  const env = await createIsolatedRbacEnv();
  try {
    const companyAdmin = await env.createUserWithRole({
      username: 'comp_a_admin',
      displayName: 'Alpha Company Admin',
      companyId: env.companyAId,
      assignments: [{ roleCode: 'COMPANY_ADMIN', scopeType: 'COMPANY', companyId: env.companyAId }],
    });
    const peerUser = await env.createUserWithRole({
      username: 'peer_user_a',
      displayName: 'Peer User Alpha',
      companyId: env.companyAId,
      assignments: [{ roleCode: 'VIEWER', scopeType: 'COMPANY', companyId: env.companyAId }],
    });

    // 1. Company Admin CAN assign ASSET_MANAGER within Company A
    const okAssign = await env.apiFetch('/api/rbac/assignments', {
      method: 'POST',
      token: companyAdmin.token,
      body: {
        user_id: peerUser.userId,
        role_code: 'ASSET_MANAGER',
        scope_type: 'COMPANY',
        company_id: env.companyAId,
      },
    });
    assert.equal(okAssign.status, 201);

    // 2. Company Admin CANNOT assign GLOBAL_ADMIN or GLOBAL scope
    const escGlobal = await env.apiFetch('/api/rbac/assignments', {
      method: 'POST',
      token: companyAdmin.token,
      body: {
        user_id: peerUser.userId,
        role_code: 'GLOBAL_ADMIN',
        scope_type: 'GLOBAL',
      },
    });
    assert.equal(escGlobal.status, 403);

    // 3. Company Admin CANNOT assign roles in Company B
    const crossComp = await env.apiFetch('/api/rbac/assignments', {
      method: 'POST',
      token: companyAdmin.token,
      body: {
        user_id: peerUser.userId,
        role_code: 'VIEWER',
        scope_type: 'COMPANY',
        company_id: env.companyBId,
      },
    });
    assert.equal(crossComp.status, 403);

    // 4. Company Admin CANNOT self-escalate
    const selfEsc = await env.apiFetch('/api/rbac/assignments', {
      method: 'POST',
      token: companyAdmin.token,
      body: {
        user_id: companyAdmin.userId,
        role_code: 'FINANCE_MANAGER',
        scope_type: 'COMPANY',
        company_id: env.companyAId,
      },
    });
    assert.equal(selfEsc.status, 403);

    // 5. Company Admin CANNOT create a custom role containing CRITICAL permission backups.restore.execute
    const criticalCustom = await env.apiFetch('/api/rbac/roles', {
      method: 'POST',
      token: companyAdmin.token,
      body: {
        code: 'SNEAKY_BACKUP_ADMIN',
        name: 'Sneaky Backup Admin',
        scope_level: 'COMPANY',
        permissions: ['backups.restore.execute'],
      },
    });
    assert.equal(criticalCustom.status, 403);

    // 6. Last GLOBAL_ADMIN cannot have their assignment revoked or user deactivated
    const globalToken = await env.createSessionToken(env.globalAdminId);
    const adminAssigns = await env.apiFetch(`/api/rbac/users/${env.globalAdminId}/assignments`, {
      token: globalToken,
    });
    const lastGaAssignmentId = adminAssigns.json.assignments.find(
      (a: any) => a.role_code === 'GLOBAL_ADMIN' && a.is_active
    ).id;

    const revokeLast = await env.apiFetch(`/api/rbac/assignments/${lastGaAssignmentId}/revoke`, {
      method: 'POST',
      token: globalToken,
      body: { reason: 'Attempting lockout' },
    });
    assert.ok(revokeLast.status === 409 || revokeLast.status === 400, `Expected 409/400 blocking last Global Admin revoke, got ${revokeLast.status}`);

    const deactivateLast = await env.apiFetch(`/api/master/users/${env.globalAdminId}`, {
      method: 'PUT',
      token: globalToken,
      body: { is_active: 0 },
    });
    assert.ok(deactivateLast.status === 409 || deactivateLast.status === 400, `Expected 409/400 blocking last Global Admin deactivate, got ${deactivateLast.status}`);
  } finally {
    await env.close();
  }
});

test('6. Wave 2D: Maker-Checker Segregation of Duties (multi-role & GLOBAL_ADMIN blocked), audited override & time/scope-limited workflow delegations', async () => {
  const env = await createIsolatedRbacEnv();
  try {
    const db = getActiveDb();
    const globalToken = await env.createSessionToken(env.globalAdminId);

    // User holding BOTH ACCOUNTANT + FINANCE_MANAGER + PROCUREMENT_MANAGER + WORKFLOW_APPROVER in Company A
    const dualRoleUser = await env.createUserWithRole({
      username: 'dual_maker_checker',
      displayName: 'Dual Role Controller',
      companyId: env.companyAId,
      assignments: [
        { roleCode: 'ACCOUNTANT', scopeType: 'COMPANY', companyId: env.companyAId },
        { roleCode: 'FINANCE_MANAGER', scopeType: 'COMPANY', companyId: env.companyAId },
        { roleCode: 'PROCUREMENT_MANAGER', scopeType: 'COMPANY', companyId: env.companyAId },
        { roleCode: 'WORKFLOW_APPROVER', scopeType: 'COMPANY', companyId: env.companyAId },
      ],
    });

    // Independent second checker for Company A
    const independentApprover = await env.createUserWithRole({
      username: 'indep_approver',
      displayName: 'Independent Approver',
      companyId: env.companyAId,
      assignments: [
        { roleCode: 'FINANCE_MANAGER', scopeType: 'COMPANY', companyId: env.companyAId },
      ],
    });

    // Delegate candidate (ordinary VIEWER in Company A & B — has NO procurement.approve role)
    const delegateUser = await env.createUserWithRole({
      username: 'temp_delegate',
      displayName: 'Temporary Delegate',
      companyId: env.companyAId,
      assignments: [
        { roleCode: 'VIEWER', scopeType: 'COMPANY', companyId: env.companyAId },
        { roleCode: 'VIEWER', scopeType: 'COMPANY', companyId: env.companyBId },
      ],
    });

    // A) Financial Year Close Maker-Checker: dualRoleUser creates & submits close -> CANNOT self-approve!
    const createClose = await env.apiFetch('/api/closes', {
      method: 'POST',
      token: dualRoleUser.token,
      companyHeader: env.companyAId,
      body: {
        company_id: env.companyAId,
        fiscal_year: '2025-26',
        notes: 'FY2025-26 Year Close',
      },
    });
    assert.equal(createClose.status, 201);
    const closeId = createClose.json.id;

    const submitClose = await env.apiFetch(`/api/closes/${closeId}/submit`, {
      method: 'POST',
      token: dualRoleUser.token,
      companyHeader: env.companyAId,
    });
    assert.equal(submitClose.status, 200);

    const selfApproveClose = await env.apiFetch(`/api/closes/${closeId}/approve`, {
      method: 'POST',
      token: dualRoleUser.token,
      companyHeader: env.companyAId,
      body: { notes: 'Self-approval attempt' },
    });
    assert.equal(selfApproveClose.status, 403, 'Multi-role user must NEVER self-approve own Financial Year Close');

    // Independent approver CAN approve
    const indepApproveClose = await env.apiFetch(`/api/closes/${closeId}/approve`, {
      method: 'POST',
      token: independentApprover.token,
      companyHeader: env.companyAId,
      body: { notes: 'Independent checker signoff' },
    });
    assert.equal(indepApproveClose.status, 200);

    // B) Procurement Maker-Checker: GLOBAL_ADMIN creates request -> CANNOT silently self-approve!
    const createPr = await env.apiFetch('/api/platform/procurement', {
      method: 'POST',
      token: globalToken,
      companyHeader: env.companyAId,
      body: {
        company_id: env.companyAId,
        title: 'Purchase CNC Calibration Rig',
        asset_domain: 'EAM',
        item_type: 'EAM_ASSET',
        estimated_unit_cost: 50000,
      },
    });
    assert.equal(createPr.status, 201);
    const prId = createPr.json.id;

    const gaSelfApprove = await env.apiFetch(`/api/platform/procurement/${prId}/transition`, {
      method: 'POST',
      token: globalToken,
      companyHeader: env.companyAId,
      body: { next_status: 'APPROVED' },
    });
    assert.equal(gaSelfApprove.status, 403, 'GLOBAL_ADMIN must NOT silently bypass Maker-Checker on self-approval');

    // C) Audited Break-Glass Override:
    //    First, even GLOBAL_ADMIN does NOT get workflow.override.execute implicitly -> 403!
    const gaImplicitOverride = await env.apiFetch(`/api/platform/procurement/${prId}/transition`, {
      method: 'POST',
      token: globalToken,
      companyHeader: env.companyAId,
      body: {
        next_status: 'APPROVED',
        override_maker_checker: true,
        override_reason: 'Emergency production line halt approved by CFO ticket INC-9981',
      },
    });
    assert.equal(gaImplicitOverride.status, 403, 'GLOBAL_ADMIN must NOT hold workflow.override.execute implicitly');

    //    Explicitly create & assign a custom Break-Glass Override role granting workflow.override.execute
    const bgRole = await env.apiFetch('/api/rbac/roles', {
      method: 'POST',
      token: globalToken,
      body: {
        code: 'BREAK_GLASS_OVERRIDE',
        name: 'Break-Glass Workflow Override',
        scope_level: 'GLOBAL',
        permissions: ['workflow.override.execute'],
      },
    });
    assert.equal(bgRole.status, 201);
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, assigned_by_user_id, created_at, updated_at)
       VALUES (?, ?, 'GLOBAL', NULL, NULL, 1, ?, ?, ?)`,
      [env.globalAdminId, bgRole.json.id, env.globalAdminId, nowIso, nowIso]
    );
    clearAuthorizationCache();

    //    Now explicit audited break-glass override succeeds with valid audit reason!
    const gaOverride = await env.apiFetch(`/api/platform/procurement/${prId}/transition`, {
      method: 'POST',
      token: globalToken,
      companyHeader: env.companyAId,
      body: {
        next_status: 'APPROVED',
        override_maker_checker: true,
        override_reason: 'Emergency production line halt approved by CFO ticket INC-9981',
      },
    });
    assert.equal(gaOverride.status, 200);
    const overrideAudit = await db.queryOne<any>(
      `SELECT * FROM rbac_audit_events WHERE event_type = 'MAKER_CHECKER_OVERRIDE_EXECUTED' ORDER BY id DESC LIMIT 1`
    );
    assert.ok(overrideAudit, 'Audited Maker-Checker override must be persisted in rbac_audit_events');

    // D) Time-limited, scope-limited Workflow Delegation
    const pr2A = await env.apiFetch('/api/platform/procurement', {
      method: 'POST',
      token: dualRoleUser.token,
      companyHeader: env.companyAId,
      body: {
        company_id: env.companyAId,
        title: 'Alpha Spare Monitors',
        asset_domain: 'ITAM',
        item_type: 'HARDWARE',
        estimated_unit_cost: 12000,
      },
    });
    assert.equal(pr2A.status, 201);
    const pr2AId = pr2A.json.id;

    const pr2B = await env.apiFetch('/api/platform/procurement', {
      method: 'POST',
      token: globalToken,
      companyHeader: env.companyBId,
      body: {
        company_id: env.companyBId,
        title: 'Beta Spare Monitors',
        asset_domain: 'ITAM',
        item_type: 'HARDWARE',
        estimated_unit_cost: 12000,
      },
    });
    assert.equal(pr2B.status, 201);
    const pr2BId = pr2B.json.id;

    // Before delegation: delegateUser cannot approve pr2A
    const beforeDel = await env.apiFetch(`/api/platform/procurement/${pr2AId}/transition`, {
      method: 'POST',
      token: delegateUser.token,
      companyHeader: env.companyAId,
      body: { next_status: 'APPROVED' },
    });
    assert.equal(beforeDel.status, 403);

    // dualRoleUser delegates procurement.approve for Company A ONLY to delegateUser
    const validFrom = new Date(Date.now() - 60_000).toISOString();
    const validUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const grantDel = await env.apiFetch('/api/rbac/workflow-delegations', {
      method: 'POST',
      token: dualRoleUser.token,
      body: {
        delegate_user_id: delegateUser.userId,
        permission_code: 'procurement.approve',
        scope_type: 'COMPANY',
        company_id: env.companyAId,
        valid_from: validFrom,
        valid_until: validUntil,
        reason: 'Coverage during approver annual leave',
      },
    });
    assert.equal(grantDel.status, 201);
    const delegationId = grantDel.json.id;

    // Delegate CAN approve Company A request -> 200 & audit logged
    const delegatedApproveA = await env.apiFetch(`/api/platform/procurement/${pr2AId}/transition`, {
      method: 'POST',
      token: delegateUser.token,
      companyHeader: env.companyAId,
      body: { next_status: 'APPROVED' },
    });
    assert.equal(delegatedApproveA.status, 200);
    const delAudit = await db.queryOne<any>(
      `SELECT * FROM rbac_audit_events WHERE event_type = 'DELEGATED_APPROVAL_EXECUTED' ORDER BY id DESC LIMIT 1`
    );
    assert.ok(delAudit, 'Delegated approval execution must be audited');

    // Delegate is DENIED on Company B request (out of delegated scope)
    const delegatedApproveB = await env.apiFetch(`/api/platform/procurement/${pr2BId}/transition`, {
      method: 'POST',
      token: delegateUser.token,
      companyHeader: env.companyBId,
      body: { next_status: 'APPROVED' },
    });
    assert.equal(delegatedApproveB.status, 403);

    // Revoke delegation -> immediately denied on new Company A request
    const revokeDel = await env.apiFetch(`/api/rbac/workflow-delegations/${delegationId}/revoke`, {
      method: 'POST',
      token: dualRoleUser.token,
      body: { reason: 'Approver returned early' },
    });
    assert.equal(revokeDel.status, 200);

    const pr3A = await env.apiFetch('/api/platform/procurement', {
      method: 'POST',
      token: dualRoleUser.token,
      companyHeader: env.companyAId,
      body: {
        company_id: env.companyAId,
        title: 'Post-Revocation Request',
        asset_domain: 'ITAM',
        item_type: 'HARDWARE',
        estimated_unit_cost: 9000,
      },
    });
    const afterRevokeDel = await env.apiFetch(`/api/platform/procurement/${pr3A.json.id}/transition`, {
      method: 'POST',
      token: delegateUser.token,
      companyHeader: env.companyAId,
      body: { next_status: 'APPROVED' },
    });
    assert.equal(afterRevokeDel.status, 403);
  } finally {
    await env.close();
  }
});

test('7. Wave 2B: Deny-by-default unregistered route rejection, background scheduled report live RBAC revocation check & provisioning isolation', async () => {
  const env = await createIsolatedRbacEnv();
  try {
    const db = getActiveDb();
    const globalToken = await env.createSessionToken(env.globalAdminId);

    // 1. Unregistered /api/* route MUST be denied by apiRbacGuard even for GLOBAL_ADMIN
    const unregistered = await env.apiFetch('/api/unregistered-probe-endpoint', {
      token: globalToken,
    });
    assert.equal(unregistered.status, 403);
    assert.equal(unregistered.json.code, 'RBAC_ROUTE_UNREGISTERED');

    // 2. Background Scheduled Report Job live RBAC re-validation:
    // Create user with FINANCE_MANAGER (has reports.schedules.run) in Company A, create a schedule, then revoke their role!
    const reportUser = await env.createUserWithRole({
      username: 'sched_report_owner',
      displayName: 'Scheduled Report Owner',
      companyId: env.companyAId,
      assignments: [{ roleCode: 'FINANCE_MANAGER', scopeType: 'COMPANY', companyId: env.companyAId }],
    });

    const now = new Date().toISOString();
    const schedId = Number(
      await db.executeInsert(
        `INSERT INTO scheduled_reports (
           company_id, name, report_category, report_key, output_format, asset_domain,
           frequency, time_of_day, recipients_json, filters_json,
           is_enabled, next_run_at, created_by_user_id, created_at, updated_at
         ) VALUES (?, 'Scheduled Asset Register', 'EXECUTIVE_REPORT', 'asset_register', 'CSV', 'ALL',
                   'DAILY', '08:00', '[]', '{}', 1, ?, ?, ?, ?)`,
        [env.companyAId, now, reportUser.userId, now, now]
      )
    );

    // Revoke the owner's FINANCE_MANAGER assignment
    await db.execute(
      `UPDATE rbac_user_role_assignments SET is_active = 0, revoked_at = ? WHERE user_id = ?`,
      [now, reportUser.userId]
    );
    clearAuthorizationCache();

    const runResult = await executeScheduledReport(schedId, 'SCHEDULED', null);
    assert.equal(runResult, null, 'Scheduled report execution must refuse and return null when owner loses reports.schedules.run');

    const failedRun = await db.queryOne<any>(
      `SELECT status, summary_text FROM scheduled_report_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT 1`,
      [schedId]
    );
    assert.equal(failedRun?.status, 'FAILED');
    assert.ok(String(failedRun?.summary_text || '').includes('Authorization revoked'));

    const deniedSchedAudit = await db.queryOne<any>(
      `SELECT * FROM rbac_audit_events WHERE event_type = 'SCHEDULED_REPORT_RBAC_DENIED' ORDER BY id DESC LIMIT 1`
    );
    assert.ok(deniedSchedAudit, 'Revoked scheduled report denial must be logged to rbac_audit_events');

    // 3. Provisioning routes remain governed independently by installation lifecycle (not ordinary RBAC)
    const provStatus = await env.apiFetch('/api/provisioning/status');
    assert.equal(provStatus.status, 200);
  } finally {
    await env.close();
  }
});
