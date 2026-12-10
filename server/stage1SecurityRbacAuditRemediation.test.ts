/**
 * AssetPlus Enterprise Edition — Stage 1 Consolidated Audit Remediation Verification Suite
 *
 * Verifies all 13 deduplicated Stage 1 defects across:
 *  - S1-AUD-01..05: Centralized tamper-evident audit ledger, HMAC checkpoints, external anchor,
 *                   real verification (409 on tamper), legacy unanchored honesty, SQL-level
 *                   audit/session isolation, and company-deletion audit immutability.
 *  - S1-RBAC-01..04: Unused route-registry companyIdParamIndex, site-only scope resolution,
 *                    conflicting company/site rejection, case-insensitive middleware hygiene,
 *                    demo permission code (`platform.demo.manage`), role rank & non-delegated
 *                    permission ceilings, global/cross-company custom-role protection, and
 *                    scoped role-detail & RBAC audit/review isolation.
 *  - S1-USR-01..03: Cross-company / multi-company / unassigned target-user protection,
 *                   employee-to-company ownership validation, and legacy app_access retirement.
 *  - S1-IDOR-01: Resource-by-ID authorization across employees, sites (+ same-company fallback),
 *                vendors, company branding, catalog, alerts, lifecycle custody/retirement,
 *                and pending external identities.
 *
 * Strictly isolated in os.tmpdir() — NEVER touches data/inasset.db.
 * Run with: npx tsx --test server/stage1SecurityRbacAuditRemediation.test.ts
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
  ensureEnterpriseRbacSeeded,
} from './rbac/rbacSeedAndMigration.ts';
import {
  clearAuthorizationCache,
} from './rbac/authorizationEngine.ts';
import { apiRbacGuard } from './rbac/routeAuthorizationRegistry.ts';
import {
  sessionHydrationMiddleware,
  apiAuthGuard,
  hashPassword,
  hashSessionToken,
} from './middleware/authMiddleware.ts';
import { securityHeadersMiddleware } from './middleware/securityHeadersAndRateLimit.ts';
import { registerAuthRoutes } from './routes/authRoutes.ts';
import { registerRbacRoutes } from './routes/rbacRoutes.ts';
import { registerMasterDataRoutes } from './routes/masterDataRoutes.ts';
import { registerAdminBackupRoutes } from './routes/adminBackupRoutes.ts';
import { registerAppearanceRoutes } from './routes/appearanceRoutes.ts';
import { registerCatalogRoutes } from './routes/catalogRoutes.ts';
import { registerAlertRoutes } from './routes/alertRoutes.ts';
import { registerAssetLifecycleRoutes } from './routes/assetLifecycleRoutes.ts';
import { registerDemoRoutes } from './routes/demoRoutes.ts';
import { registerEnterpriseAuthRoutes } from './routes/enterpriseAuthRoutes.ts';
import {
  appendAuditLog,
  createAuditCheckpoint,
  verifyAuditLedger,
} from './services/auditLedgerService.ts';

interface Stage1TestEnv {
  tmpDir: string;
  prevDataDir: string | undefined;
  prevHmacKey: string | undefined;
  baseUrl: string;
  server: http.Server;
  companyAId: number;
  companyBId: number;
  siteA1Id: number;
  siteA2Id: number;
  siteB1Id: number;
  categoryId: number;
  empAId: number;
  empBId: number;
  assetA1Id: number;
  assetA2Id: number;
  assetB1Id: number;
  catalogBId: number;
  alertBId: number;
  alertA2Id: number;
  custodyEventBId: number;
  retirementReqBId: number;
  globalAdminId: number;
  globalAdminToken: string;
  compAAdminId: number;
  compAAdminToken: string;
  compBAdminId: number;
  compBAdminToken: string;
  siteA1AdminId: number;
  siteA1AdminToken: string;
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
  ) => Promise<{ status: number; json: any; text: string; headers: Headers }>;
  close: () => Promise<void>;
}

async function createStage1Env(): Promise<Stage1TestEnv> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-stage1-sec-'));
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');

  const dbPath = path.join(tmpDir, 'stage1-test.sqlite');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: dbPath,
    configPath: cfgPath,
  });

  const db = getActiveDb();
  const now = new Date().toISOString();
  const pwHash = hashPassword('Stage1Sec!2026');

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  const companyAId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('ALPHA', 'Alpha Corp', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const companyBId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('BETA', 'Beta Industries', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );

  const siteA1Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'A-BLR', 'Alpha Bengaluru', 'IND', 1, ?, ?)`,
      [companyAId, now, now]
    )
  );
  const siteA2Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'A-MUM', 'Alpha Mumbai', 'IND', 1, ?, ?)`,
      [companyAId, now, now]
    )
  );
  const siteB1Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'B-PUN', 'Beta Pune', 'IND', 1, ?, ?)`,
      [companyBId, now, now]
    )
  );

  const categoryId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-HW', 'IT Hardware', 1, ?, ?)`,
      [now, now]
    )
  );

  const empAId = Number(
    await db.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, site_id, employment_status, created_at, updated_at)
       VALUES (?, 'EMP-A1', 'Aarav', 'Sharma', 'Aarav Sharma', ?, 'ACTIVE', ?, ?)`,
      [companyAId, siteA1Id, now, now]
    )
  );
  const empBId = Number(
    await db.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, site_id, employment_status, created_at, updated_at)
       VALUES (?, 'EMP-B1', 'Bhavna', 'Nair', 'Bhavna Nair', ?, 'ACTIVE', ?, ?)`,
      [companyBId, siteB1Id, now, now]
    )
  );

  const globalAdminId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('sysadmin', 'System Global Admin', 'Administrator', NULL, 'sysadmin@assetplus.local', ?, 'LOCAL', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );

  await ensureEnterpriseRbacSeeded(db);

  const assetA1Id = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-A1', 'Alpha Site 1 Laptop', ?, ?, ?, '100000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
      [companyAId, categoryId, siteA1Id, empAId, now, globalAdminId, now, globalAdminId]
    )
  );
  const assetA2Id = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-A2', 'Alpha Site 2 Server', ?, ?, '250000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_STOCK', 'GOOD', ?, ?, ?, ?)`,
      [companyAId, categoryId, siteA2Id, now, globalAdminId, now, globalAdminId]
    )
  );
  const assetB1Id = Number(
    await db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, site_id, assigned_employee_id,
         acquisition_cost, currency_code, capitalization_type, ownership_type, status, condition_code,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-B1', 'Beta Pune CNC', ?, ?, ?, '500000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', ?, ?, ?, ?)`,
      [companyBId, categoryId, siteB1Id, empBId, now, globalAdminId, now, globalAdminId]
    )
  );

  const catalogBId = Number(
    await db.executeInsert(
      `INSERT INTO asset_catalog_items (company_id, catalog_code, name, manufacturer, model, category_id, benchmark_cost, currency_code, is_active, created_at, updated_at)
       VALUES (?, 'CAT-B1', 'Beta Standard Workstation', 'Dell', 'Precision 5690', ?, 150000, 'INR', 1, ?, ?)`,
      [companyBId, categoryId, now, now]
    )
  );

  const alertBId = Number(
    await db.executeInsert(
      `INSERT INTO alert_records (
         company_id, alert_key, source_type, asset_domain, asset_id, alert_type, category_group,
         severity, title, description, due_date, days_remaining, workflow_status, sla_due_at,
         first_detected_at, last_evaluated_at, as_of_date, is_active_condition, created_at, updated_at
       ) VALUES (?, 'ALERT-B-1', 'ASSET', 'ITAM', ?, 'WARRANTY_EXPIRING', 'AMC_WARRANTY',
         'WARNING', 'Beta Asset Warranty', 'Expiring soon', '2026-12-31', 20, 'OPEN', ?,
         ?, ?, '2026-12-09', 1, ?, ?)`,
      [companyBId, assetB1Id, now, now, now, now, now]
    )
  );
  const alertA2Id = Number(
    await db.executeInsert(
      `INSERT INTO alert_records (
         company_id, alert_key, source_type, asset_domain, asset_id, alert_type, category_group,
         severity, title, description, due_date, days_remaining, workflow_status, sla_due_at,
         first_detected_at, last_evaluated_at, as_of_date, is_active_condition, created_at, updated_at
       ) VALUES (?, 'ALERT-A2-1', 'ASSET', 'ITAM', ?, 'WARRANTY_EXPIRING', 'AMC_WARRANTY',
         'WARNING', 'Alpha Site 2 Warranty', 'Expiring soon', '2026-12-31', 20, 'OPEN', ?,
         ?, ?, '2026-12-09', 1, ?, ?)`,
      [companyAId, assetA2Id, now, now, now, now, now]
    )
  );

  const custodyEventBId = Number(
    await db.executeInsert(
      `INSERT INTO asset_custody_events (company_id, asset_id, event_type, to_employee_id, actor_user_id, effective_at, notes, created_at)
       VALUES (?, ?, 'ISSUE', ?, ?, ?, 'Issued to Beta employee', ?)`,
      [companyBId, assetB1Id, empBId, globalAdminId, now, now]
    )
  );
  const retirementReqBId = Number(
    await db.executeInsert(
      `INSERT INTO asset_retirement_requests (
         request_number, company_id, asset_id, retirement_type, proposed_disposal_date,
         estimated_proceeds, reason, status, requested_by_user_id, created_at, updated_at
       ) VALUES ('RET-B-001', ?, ?, 'SCRAP', '2026-12-20', '0.00', 'End of useful life', 'PENDING_APPROVAL', ?, ?, ?)`,
      [companyBId, assetB1Id, globalAdminId, now, now]
    )
  );

  const createSessionToken = async (userId: number): Promise<string> => {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(rawToken);
    const publicId = `sess_${crypto.randomBytes(8).toString('hex')}`;
    const expiresAt = new Date(Date.now() + 8 * 3600_000).toISOString();
    await db.execute(
      `INSERT INTO user_sessions (user_id, session_token, session_token_hash, session_public_id, auth_provider, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, 'LOCAL_AUTH', ?, ?, ?)`,
      [userId, publicId, tokenHash, publicId, expiresAt, now, now]
    );
    return rawToken;
  };

  const createUserWithRole: Stage1TestEnv['createUserWithRole'] = async (opts) => {
    const userId = Number(
      await db.executeInsert(
        `INSERT INTO users (username, display_name, role_code, company_id, employee_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'LOCAL', 1, ?, ?)`,
        [
          opts.username,
          opts.displayName,
          opts.legacyRole || 'AssetManager',
          opts.companyId !== undefined ? opts.companyId : companyAId,
          opts.employeeId ?? null,
          `${opts.username}@assetplus.local`,
          pwHash,
          now,
          now,
        ]
      )
    );
    for (const a of opts.assignments || []) {
      const role = await db.queryOne<{ id: number }>('SELECT id FROM rbac_roles WHERE code = ?', [a.roleCode]);
      if (!role) throw new Error(`Missing role ${a.roleCode}`);
      await db.execute(
        `INSERT INTO rbac_user_role_assignments (
           user_id, role_id, scope_type, company_id, site_id, is_active, assigned_by_user_id, assignment_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, 'Stage 1 test fixture', ?, ?)`,
        [userId, role.id, a.scopeType, a.companyId ?? null, a.siteId ?? null, globalAdminId, now, now]
      );
    }
    clearAuthorizationCache();
    const token = await createSessionToken(userId);
    return { userId, token };
  };

  const globalAdminToken = await createSessionToken(globalAdminId);
  const compAAdmin = await createUserWithRole({
    username: 'alpha_admin',
    displayName: 'Alpha Company Admin',
    companyId: companyAId,
    assignments: [{ roleCode: 'COMPANY_ADMIN', scopeType: 'COMPANY', companyId: companyAId }],
  });
  const compBAdmin = await createUserWithRole({
    username: 'beta_admin',
    displayName: 'Beta Company Admin',
    companyId: companyBId,
    assignments: [{ roleCode: 'COMPANY_ADMIN', scopeType: 'COMPANY', companyId: companyBId }],
  });
  const siteA1Admin = await createUserWithRole({
    username: 'site_a1_admin',
    displayName: 'Alpha Site 1 Admin',
    companyId: companyAId,
    assignments: [{ roleCode: 'SITE_ADMIN', scopeType: 'SITE', companyId: companyAId, siteId: siteA1Id }],
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(securityHeadersMiddleware);
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard);
  app.use('/api', apiRbacGuard);

  registerAuthRoutes(app);
  registerRbacRoutes(app);
  registerMasterDataRoutes(app);
  registerAdminBackupRoutes(app);
  registerAppearanceRoutes(app);
  registerCatalogRoutes(app);
  registerAlertRoutes(app);
  registerAssetLifecycleRoutes(app);
  registerDemoRoutes(app);
  registerEnterpriseAuthRoutes(app);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const apiFetch: Stage1TestEnv['apiFetch'] = async (urlPath, opts = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    if (opts.companyHeader !== undefined && opts.companyHeader !== null) {
      headers['X-AssetPlus-Company-Id'] = String(opts.companyHeader);
    }
    const resp = await fetch(`${baseUrl}${urlPath}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await resp.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: resp.status, json, text, headers: resp.headers };
  };

  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdownDatabaseProviders().catch(() => {});
    if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = prevDataDir;
    if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
    else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    tmpDir,
    prevDataDir,
    prevHmacKey,
    baseUrl,
    server,
    companyAId,
    companyBId,
    siteA1Id,
    siteA2Id,
    siteB1Id,
    categoryId,
    empAId,
    empBId,
    assetA1Id,
    assetA2Id,
    assetB1Id,
    catalogBId,
    alertBId,
    alertA2Id,
    custodyEventBId,
    retirementReqBId,
    globalAdminId,
    globalAdminToken,
    compAAdminId: compAAdmin.userId,
    compAAdminToken: compAAdmin.token,
    compBAdminId: compBAdmin.userId,
    compBAdminToken: compBAdmin.token,
    siteA1AdminId: siteA1Admin.userId,
    siteA1AdminToken: siteA1Admin.token,
    createSessionToken,
    createUserWithRole,
    apiFetch,
    close,
  };
}

// ============================================================================
// 1. S1-AUD-01, S1-AUD-02, S1-AUD-03: TAMPER-EVIDENT AUDIT LEDGER & CHECKPOINTS
// ============================================================================
test('S1-AUD-01/02/03: Centralized audit ledger chains hashes, signs external checkpoints, detects tamper, and classifies legacy rows honestly', async () => {
  const env = await createStage1Env();
  try {
    const db = getActiveDb();

    // 1. Seed a genuine legacy unanchored row BEFORE chain activation (chain_version IS NULL)
    await db.execute(
      `INSERT INTO audit_logs (company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
       VALUES (?, 'ASSET', ?, 'LEGACY_PRE_STAGE1_EVENT', ?, '2025-01-01T00:00:00.000Z', 'Historical pre-activation record')`,
      [env.companyAId, env.assetA1Id, env.globalAdminId]
    );

    // 2. Append anchored events via centralized appendAuditLog (including site_id)
    const e1 = await appendAuditLog(db, {
      companyId: env.companyAId,
      siteId: env.siteA1Id,
      targetType: 'ASSET',
      targetId: env.assetA1Id,
      eventType: 'ASSET_UPDATED',
      actorUserId: env.compAAdminId,
      reason: 'Anchored event 1',
    });
    const e2 = await appendAuditLog(db, {
      companyId: env.companyBId,
      siteId: env.siteB1Id,
      targetType: 'ASSET',
      targetId: env.assetB1Id,
      eventType: 'ASSET_UPDATED',
      actorUserId: env.compBAdminId,
      reason: 'Anchored event 2',
      forceCheckpoint: true,
    });

    assert.equal(e1.chainSeq, 1);
    assert.equal(e2.chainSeq, 2);
    assert.equal(e2.prevHash, e1.eventHash);
    assert.ok(e1.eventHash.length === 64);

    // Verify external anchor file exists under centralized INASSET_DATA_DIR
    const anchorFile = path.join(env.tmpDir, 'audit-ledger-checkpoints.json');
    assert.ok(fs.existsSync(anchorFile), 'External audit checkpoint anchor file must exist in INASSET_DATA_DIR');

    // 3. Verify via HTTP endpoint: must report VERIFIED_WITH_LEGACY_HISTORY and NOT fabricate legacy hashes
    const verifyOk = await env.apiFetch('/api/admin/audit-logs/verify-ledger', {
      method: 'POST',
      token: env.globalAdminToken,
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.json.verified, true);
    assert.equal(verifyOk.json.tamperDetected, false);
    assert.equal(verifyOk.json.status, 'VERIFIED_WITH_LEGACY_HISTORY');
    assert.equal(verifyOk.json.legacyUnanchoredCount, 1);
    assert.equal(verifyOk.json.anchoredCount, 2);

    // Confirm legacy row was NOT retroactively mutated with a fake hash
    const legacyRow = await db.queryOne<any>(
      `SELECT event_hash, chain_version FROM audit_logs WHERE event_type = 'LEGACY_PRE_STAGE1_EVENT'`
    );
    assert.equal(legacyRow.event_hash, null);
    assert.equal(legacyRow.chain_version, null);

    // 4. Tamper test A: modify reason of anchored event 1 -> verify-ledger MUST return 409 tamperDetected: true
    await db.execute(`UPDATE audit_logs SET reason = 'FORGED REASON' WHERE id = ?`, [e1.id]);
    const verifyTampered = await env.apiFetch('/api/admin/audit-logs/verify-ledger', {
      method: 'POST',
      token: env.globalAdminToken,
    });
    assert.equal(verifyTampered.status, 409);
    assert.equal(verifyTampered.json.verified, false);
    assert.equal(verifyTampered.json.tamperDetected, true);
    assert.ok(
      verifyTampered.json.anomalies.some((a: any) => a.code === 'EVENT_HASH_MISMATCH'),
      'Must flag EVENT_HASH_MISMATCH on modified row'
    );

    // Restore original reason and verify clean again
    await db.execute(`UPDATE audit_logs SET reason = 'Anchored event 1' WHERE id = ?`, [e1.id]);
    const verifyRestored = await verifyAuditLedger(db);
    assert.equal(verifyRestored.verified, true);

    // 5. Tamper test B: rogue unanchored row inserted AFTER chain activation -> MUST be detected
    const rogueId = Number(
      await db.executeInsert(
        `INSERT INTO audit_logs (company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
         VALUES (?, 'ASSET', ?, 'ROGUE_DIRECT_INSERT', ?, '2026-12-09T01:00:00.000Z', 'Bypassed service')`,
        [env.companyAId, env.assetA1Id, env.globalAdminId]
      )
    );
    const verifyRogue = await verifyAuditLedger(db);
    assert.equal(verifyRogue.tamperDetected, true);
    assert.ok(
      verifyRogue.anomalies.some((a) => a.code === 'ROGUE_UNANCHORED_POST_ACTIVATION'),
      'Must flag rogue unanchored row inserted after chain activation'
    );
    await db.execute('DELETE FROM audit_logs WHERE id = ?', [rogueId]);

    // 6. Tamper test C: forged checkpoint signature -> MUST be detected
    await createAuditCheckpoint(db, { actorUserId: env.globalAdminId });
    await db.execute(
      `UPDATE audit_ledger_checkpoints SET hmac_signature = '0000000000000000000000000000000000000000000000000000000000000000' WHERE id = (SELECT MAX(id) FROM audit_ledger_checkpoints)`
    );
    const verifyForgedCp = await verifyAuditLedger(db);
    assert.equal(verifyForgedCp.tamperDetected, true);
    assert.ok(
      verifyForgedCp.anomalies.some((a) => a.code === 'CHECKPOINT_SIGNATURE_INVALID'),
      'Must detect forged checkpoint HMAC signature'
    );
  } finally {
    await env.close();
  }
});

// ============================================================================
// 2. S1-AUD-04 & S1-AUD-05: AUDIT/SESSION ISOLATION & COMPANY DELETE IMMUTABILITY
// ============================================================================
test('S1-AUD-04/05: Audit logs & CSV enforce SQL company/site isolation, hide global AUTH events, scope sessions, and preserve audit immutability on company delete', async () => {
  const env = await createStage1Env();
  try {
    const db = getActiveDb();

    // Seed events across Company A (Site A1 & Site A2), Company B, and global AUTH (company_id IS NULL)
    await appendAuditLog(db, {
      companyId: env.companyAId,
      siteId: env.siteA1Id,
      targetType: 'ASSET',
      targetId: env.assetA1Id,
      eventType: 'ASSET_SITE_A1_EVENT',
      actorUserId: env.compAAdminId,
      reason: 'Alpha Site 1 audit',
    });
    await appendAuditLog(db, {
      companyId: env.companyAId,
      siteId: env.siteA2Id,
      targetType: 'ASSET',
      targetId: env.assetA2Id,
      eventType: 'ASSET_SITE_A2_EVENT',
      actorUserId: env.compAAdminId,
      reason: 'Alpha Site 2 audit',
    });
    await appendAuditLog(db, {
      companyId: env.companyBId,
      siteId: env.siteB1Id,
      targetType: 'ASSET',
      targetId: env.assetB1Id,
      eventType: 'ASSET_COMPANY_B_SECRET',
      actorUserId: env.compBAdminId,
      reason: 'Beta confidential audit',
    });
    await appendAuditLog(db, {
      companyId: null,
      siteId: null,
      targetType: 'AUTH',
      targetId: env.globalAdminId,
      eventType: 'LOGIN_FAILED_UNKNOWN_USER',
      actorUserId: null,
      reason: 'Global platform auth probe',
    });

    // Company A Admin sees ONLY Company A events (NO Company B, NO company_id IS NULL AUTH events)
    const compALogs = await env.apiFetch('/api/admin/audit-logs?limit=100', { token: env.compAAdminToken });
    assert.equal(compALogs.status, 200);
    const compAEventTypes = (Array.isArray(compALogs.json) ? compALogs.json : compALogs.json.items).map((r: any) => r.event_type);
    assert.ok(compAEventTypes.includes('ASSET_SITE_A1_EVENT'));
    assert.ok(compAEventTypes.includes('ASSET_SITE_A2_EVENT'));
    assert.ok(!compAEventTypes.includes('ASSET_COMPANY_B_SECRET'), 'Company A must not see Company B audit logs');
    assert.ok(!compAEventTypes.includes('LOGIN_FAILED_UNKNOWN_USER'), 'Company A must not see global AUTH events');

    // CSV export must enforce identical isolation
    const compACsv = await env.apiFetch('/api/admin/audit-logs/export.csv', { token: env.compAAdminToken });
    assert.equal(compACsv.status, 200);
    assert.ok(compACsv.text.includes('ASSET_SITE_A1_EVENT'));
    assert.ok(!compACsv.text.includes('ASSET_COMPANY_B_SECRET'));
    assert.ok(!compACsv.text.includes('LOGIN_FAILED_UNKNOWN_USER'));

    // Site A1 Admin (grant audit.logs.read via custom site role or check with site-scoped auditor)
    const siteAuditor = await env.createUserWithRole({
      username: 'site_a1_auditor',
      displayName: 'Site A1 Auditor',
      companyId: env.companyAId,
      assignments: [{ roleCode: 'AUDITOR', scopeType: 'SITE', companyId: env.companyAId, siteId: env.siteA1Id }],
    });
    const siteLogs = await env.apiFetch('/api/admin/audit-logs?limit=100', { token: siteAuditor.token });
    assert.equal(siteLogs.status, 200);
    const siteEventTypes = (Array.isArray(siteLogs.json) ? siteLogs.json : siteLogs.json.items).map((r: any) => r.event_type);
    assert.ok(siteEventTypes.includes('ASSET_SITE_A1_EVENT'));
    assert.ok(!siteEventTypes.includes('ASSET_SITE_A2_EVENT'), 'Site A1 auditor must not see sibling Site A2 audit logs');
    assert.ok(!siteEventTypes.includes('ASSET_COMPANY_B_SECRET'));

    // Global Admin sees global AUTH + all companies
    const globalLogs = await env.apiFetch('/api/admin/audit-logs?limit=100', { token: env.globalAdminToken });
    assert.equal(globalLogs.status, 200);
    const globalRows = Array.isArray(globalLogs.json) ? globalLogs.json : globalLogs.json.items;
    assert.ok(globalRows.some((r: any) => r.event_type === 'LOGIN_FAILED_UNKNOWN_USER'));

    // Sessions isolation: platform.sessions.read/revoke are GLOBAL — Company A Admin is denied (403); Global Admin succeeds
    const sessionsA = await env.apiFetch('/api/admin/sessions', { token: env.compAAdminToken });
    assert.equal(sessionsA.status, 403, 'Company A Admin must be denied global session listing');
    const sessionsGlobal = await env.apiFetch('/api/admin/sessions', { token: env.globalAdminToken });
    assert.equal(sessionsGlobal.status, 200);
    const sessionList = Array.isArray(sessionsGlobal.json) ? sessionsGlobal.json : sessionsGlobal.json.sessions;
    assert.ok(sessionList.length >= 1);

    // Company A Admin cannot revoke Global Admin or Company B sessions
    const globalSessionRow = await db.queryOne<{ id: number }>(
      'SELECT id FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL LIMIT 1',
      [env.globalAdminId]
    );
    const revokeGlobalResp = await env.apiFetch(`/api/admin/sessions/${globalSessionRow!.id}/revoke`, {
      method: 'POST',
      token: env.compAAdminToken,
    });
    assert.equal(revokeGlobalResp.status, 403);

    // S1-AUD-05: Deleting a company that has anchored audit_logs MUST soft-deactivate and preserve audit_logs.company_id
    const delCompB = await env.apiFetch(`/api/master/companies/${env.companyBId}?mode=force`, {
      method: 'DELETE',
      token: env.globalAdminToken,
    });
    assert.equal(delCompB.status, 200);
    assert.equal(delCompB.json.action, 'DEACTIVATED');
    const intactBetaAudit = await db.queryOne<{ company_id: number }>(
      `SELECT company_id FROM audit_logs WHERE event_type = 'ASSET_COMPANY_B_SECRET'`
    );
    assert.equal(Number(intactBetaAudit?.company_id), env.companyBId, 'audit_logs.company_id must remain untouched');
    const verifyAfterCompanyDelete = await verifyAuditLedger(db);
    assert.equal(verifyAfterCompanyDelete.verified, true, 'Audit ledger must remain 100% valid after company delete attempt');
  } finally {
    await env.close();
  }
});

// ============================================================================
// 3. S1-RBAC-01, S1-RBAC-02, S1-RBAC-03: SCOPE EXTRACTION, CASE HYGIENE, DEMO PERM
// ============================================================================
test('S1-RBAC-01/02/03: Rejects conflicting scopes, resolves site-only company scope, enforces path companyIdParamIndex, normalizes route casing, and uses platform.demo.manage', async () => {
  const env = await createStage1Env();
  try {
    // 1. Conflicting company_id between query and header -> 400 CONFLICTING_SCOPE_PARAMS
    const conflictResp = await env.apiFetch(`/api/master/employees?company_id=${env.companyAId}`, {
      token: env.compAAdminToken,
      companyHeader: env.companyBId,
    });
    assert.equal(conflictResp.status, 400);
    assert.equal(conflictResp.json.code, 'CONFLICTING_SCOPE_PARAMS');

    // 2. Site-only request (site_id of Company B WITHOUT company_id) -> resolved to Company B -> 403 for Company A Admin
    const siteOnlyCrossTenant = await env.apiFetch(`/api/admin/audit-logs?site_id=${env.siteB1Id}`, {
      token: env.compAAdminToken,
    });
    assert.equal(siteOnlyCrossTenant.status, 403);

    // 3. companyIdParamIndex on /api/admin/appearance/company/:companyId -> blocks Company A Admin from Company B branding
    const crossBrandingPut = await env.apiFetch(`/api/admin/appearance/company/${env.companyBId}`, {
      method: 'PUT',
      token: env.compAAdminToken,
      body: { paletteId: 'midnight-enterprise' },
    });
    assert.equal(crossBrandingPut.status, 403);

    // 4. Case-insensitive middleware & security headers: uppercase /api/ADMIN/audit-logs still enforces auth/RBAC & Cache-Control: no-store
    const unauthUpper = await env.apiFetch('/api/ADMIN/audit-logs');
    assert.equal(unauthUpper.status, 401);

    const upperLoginResp = await env.apiFetch('/API/AUTH/LOGIN', {
      method: 'POST',
      body: { username: 'nobody', password: 'wrong' },
    });
    assert.equal(upperLoginResp.status, 401);
    assert.ok(
      String(upperLoginResp.headers.get('cache-control') || '').toLowerCase().includes('no-store'),
      'Mixed/upper-case auth path must still receive Cache-Control: no-store'
    );

    // 5. S1-RBAC-03: Demo status uses platform.demo.manage (Global Admin succeeds; Company Admin forbidden)
    const demoGlobal = await env.apiFetch('/api/admin/demo/status', { token: env.globalAdminToken });
    assert.equal(demoGlobal.status, 200);
    const demoCompA = await env.apiFetch('/api/admin/demo/status', { token: env.compAAdminToken });
    assert.equal(demoCompA.status, 403);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 4. S1-RBAC-04: ROLE HIERARCHY, NON-DELEGATED CEILING & CUSTOM ROLE PROTECTION
// ============================================================================
test('S1-RBAC-04: Enforces rank/direct-permission ceilings, protects global/cross-company custom roles, and scopes role details & RBAC audit events', async () => {
  const env = await createStage1Env();
  try {
    const db = getActiveDb();

    // 1. Company A Admin cannot create a custom role with hierarchy_rank exceeding their maxDelegationRank (65)
    const overRankCreate = await env.apiFetch('/api/rbac/roles', {
      method: 'POST',
      token: env.compAAdminToken,
      body: {
        code: 'OVER_RANK_ROLE',
        name: 'Over Rank Role',
        scope_level: 'COMPANY',
        hierarchy_rank: 90,
        permissions: ['assets.read'],
      },
    });
    assert.equal(overRankCreate.status, 403);

    // 2. Temporary workflow delegation MUST NOT allow minting that delegated permission into a permanent custom role
    const now = new Date();
    const validFrom = new Date(now.getTime() - 60_000).toISOString();
    const validUntil = new Date(now.getTime() + 86_400_000).toISOString();
    // Create a Company A Manager who holds roles.create + assets.read (rank 60, max_delegation_rank 50)
    // and receives a temporary workflow delegation for assets.dispose.approve
    const roleMaker = await env.createUserWithRole({
      username: 'alpha_delegated_maker',
      displayName: 'Alpha Delegated Maker',
      companyId: env.companyAId,
      assignments: [{ roleCode: 'COMPANY_ADMIN', scopeType: 'COMPANY', companyId: env.companyAId }],
    });
    // Temporarily delegate a real permission Company Admin does NOT directly hold: assets.transfer.approve
    await db.execute(
      `INSERT INTO rbac_workflow_delegations (
         delegator_user_id, delegate_user_id, permission_code, scope_type, company_id,
         valid_from, valid_until, reason, is_active, created_at
       ) VALUES (?, ?, 'assets.transfer.approve', 'COMPANY', ?, ?, ?, 'Vacation cover', 1, ?)`,
      [env.globalAdminId, roleMaker.userId, env.companyAId, validFrom, validUntil, now.toISOString()]
    );
    clearAuthorizationCache();

    const mintDelegatedPerm = await env.apiFetch('/api/rbac/roles', {
      method: 'POST',
      token: roleMaker.token,
      body: {
        code: 'MINTED_DELEGATION',
        name: 'Minted From Delegation',
        scope_level: 'COMPANY',
        hierarchy_rank: 40,
        permissions: ['assets.transfer.approve'],
      },
    });
    assert.equal(mintDelegatedPerm.status, 403, 'Temporary workflow delegation must never be mintable into a custom role');

    // 3. Global Admin creates a custom role and assigns it to Company B; Company A Admin MUST NOT modify or delete it
    const globalCustomRole = await env.apiFetch('/api/rbac/roles', {
      method: 'POST',
      token: env.globalAdminToken,
      body: {
        code: 'SHARED_OPS_ROLE',
        name: 'Shared Operations Role',
        scope_level: 'COMPANY',
        hierarchy_rank: 35,
        permissions: ['assets.read'],
      },
    });
    assert.equal(globalCustomRole.status, 201);
    const sharedRoleId = globalCustomRole.json.id;

    // Assign shared role to a Company B user
    const betaUser = await env.createUserWithRole({
      username: 'beta_ops_user',
      displayName: 'Beta Ops User',
      companyId: env.companyBId,
      assignments: [{ roleCode: 'SHARED_OPS_ROLE', scopeType: 'COMPANY', companyId: env.companyBId }],
    });

    // Company A Admin tries to edit or delete shared role -> 403
    const editSharedByA = await env.apiFetch(`/api/rbac/roles/${sharedRoleId}`, {
      method: 'PUT',
      token: env.compAAdminToken,
      body: { name: 'Hijacked Role', is_active: false },
    });
    assert.equal(editSharedByA.status, 403);

    const deleteSharedByA = await env.apiFetch(`/api/rbac/roles/${sharedRoleId}`, {
      method: 'DELETE',
      token: env.compAAdminToken,
    });
    assert.equal(deleteSharedByA.status, 403);

    // 4. GET /api/rbac/roles/:id must NOT leak Company B's assignedUsers to Company A Admin
    const roleDetailByA = await env.apiFetch(`/api/rbac/roles/${sharedRoleId}`, {
      token: env.compAAdminToken,
    });
    assert.equal(roleDetailByA.status, 200);
    assert.ok(
      !roleDetailByA.json.assignedUsers.some((u: any) => Number(u.user_id) === betaUser.userId),
      'GET /api/rbac/roles/:id must filter assignedUsers to caller authorized scope'
    );

    // 5. GET /api/rbac/audit-events must filter in SQL before LIMIT (even with ?limit=1 after Company B event)
    await db.execute(
      `INSERT INTO rbac_audit_events (event_type, actor_user_id, target_user_id, company_id, decision, reason, occurred_at)
       VALUES ('ROLE_ASSIGNED', ?, ?, ?, 'CHANGE', 'Alpha RBAC event', ?)`,
      [env.compAAdminId, env.siteA1AdminId, env.companyAId, now.toISOString()]
    );
    await db.execute(
      `INSERT INTO rbac_audit_events (event_type, actor_user_id, target_user_id, company_id, decision, reason, occurred_at)
       VALUES ('ROLE_ASSIGNED', ?, ?, ?, 'CHANGE', 'Beta RBAC event latest', ?)`,
      [env.compBAdminId, betaUser.userId, env.companyBId, now.toISOString()]
    );
    const rbacEventsA = await env.apiFetch('/api/rbac/audit-events?limit=1', { token: env.compAAdminToken });
    assert.equal(rbacEventsA.status, 200);
    assert.equal(rbacEventsA.json.length, 1, 'SQL-filtered LIMIT=1 must still return Company A event even when Beta event is newer');
    assert.equal(Number(rbacEventsA.json[0].company_id), env.companyAId);
  } finally {
    await env.close();
  }
});

// ============================================================================
// 5. S1-USR-01, S1-USR-02, S1-USR-03: USER MANAGEMENT, MULTI-COMPANY, EMPLOYEE BINDING, LEGACY APP_ACCESS
// ============================================================================
test('S1-USR-01/02/03: Protects multi-company & unassigned users, enforces employee-company match, and retires legacy app_access', async () => {
  const env = await createStage1Env();
  try {
    const db = getActiveDb();

    // 1. Multi-company user (active in Company A AND Company B)
    const multiCoUser = await env.createUserWithRole({
      username: 'multi_co_analyst',
      displayName: 'Multi-Company Analyst',
      companyId: env.companyAId,
      assignments: [
        { roleCode: 'ASSET_MANAGER', scopeType: 'COMPANY', companyId: env.companyAId },
        { roleCode: 'ASSET_MANAGER', scopeType: 'COMPANY', companyId: env.companyBId },
      ],
    });

    // Company A Admin MUST NOT deactivate, edit, or unlock a multi-company user who also belongs to Company B
    const editMultiCo = await env.apiFetch(`/api/master/users/${multiCoUser.userId}`, {
      method: 'PUT',
      token: env.compAAdminToken,
      body: { is_active: 0 },
    });
    assert.equal(editMultiCo.status, 403, 'Company A Admin must not deactivate a multi-company user spanning Company B');

    const unlockMultiCo = await env.apiFetch(`/api/master/users/${multiCoUser.userId}/unlock`, {
      method: 'POST',
      token: env.compAAdminToken,
    });
    assert.equal(unlockMultiCo.status, 403, 'Company A Admin must not unlock a multi-company user spanning Company B');

    // GET /api/master/users and GET /api/rbac/users/:id/assignments must NOT expose Company B assignments to Company A Admin
    const userAssignView = await env.apiFetch(`/api/rbac/users/${multiCoUser.userId}/assignments`, {
      token: env.compAAdminToken,
    });
    assert.equal(userAssignView.status, 200);
    assert.ok(
      userAssignView.json.assignments.every((a: any) => Number(a.company_id) === env.companyAId),
      'Company A Admin must only see Company A assignments on a multi-company user'
    );

    // 2. Unassigned global identity (company_id IS NULL, zero assignments)
    const unassigned = await env.createUserWithRole({
      username: 'unassigned_identity',
      displayName: 'Unassigned Identity',
      companyId: null,
      legacyRole: 'Administrator',
      assignments: [],
    });
    const hijackEdit = await env.apiFetch(`/api/master/users/${unassigned.userId}`, {
      method: 'PUT',
      token: env.compAAdminToken,
      body: { display_name: 'Hijacked', company_id: env.companyAId },
    });
    assert.equal(hijackEdit.status, 403, 'Scoped admin must not mutate unassigned identity');

    const hijackAssign = await env.apiFetch('/api/rbac/assignments', {
      method: 'POST',
      token: env.compAAdminToken,
      body: {
        user_id: unassigned.userId,
        role_code: 'VIEWER',
        scope_type: 'COMPANY',
        company_id: env.companyAId,
      },
    });
    assert.equal(hijackAssign.status, 403, 'Scoped admin must not assign role to unassigned identity');

    // 3. S1-USR-02: Cross-company employee linkage rejected on POST and PUT /api/master/users
    const crossEmpCreate = await env.apiFetch('/api/master/users', {
      method: 'POST',
      token: env.compAAdminToken,
      body: {
        username: 'bad_emp_user',
        display_name: 'Bad Emp User',
        rbac_role_code: 'VIEWER',
        rbac_scope_type: 'COMPANY',
        company_id: env.companyAId,
        employee_id: env.empBId, // belongs to Company B!
        password: 'ValidUser!2026',
      },
    });
    assert.equal(crossEmpCreate.status, 400, 'Must reject creating user with employee from another company');

    // Valid creation in Company A with Company A employee + forged legacy app_access
    const validCreate = await env.apiFetch('/api/master/users', {
      method: 'POST',
      token: env.compAAdminToken,
      body: {
        username: 'clean_alpha_viewer',
        display_name: 'Clean Alpha Viewer',
        rbac_role_code: 'VIEWER',
        rbac_scope_type: 'COMPANY',
        company_id: env.companyAId,
        employee_id: env.empAId,
        password: 'ValidUser!2026',
        app_access: ['ITAM', 'EAM', 'ADMIN'], // legacy payload must be ignored!
      },
    });
    assert.equal(validCreate.status, 201);
    const createdRow = await db.queryOne<{ app_access_json: string | null }>(
      'SELECT app_access_json FROM users WHERE id = ?',
      [validCreate.json.id]
    );
    assert.equal(createdRow?.app_access_json, null, 'S1-USR-03: Legacy app_access_json must not be persisted from client input');

    // Cross-company employee linkage on PUT /api/master/users/:id -> rejected with 400
    const crossEmpUpdate = await env.apiFetch(`/api/master/users/${validCreate.json.id}`, {
      method: 'PUT',
      token: env.compAAdminToken,
      body: { employee_id: env.empBId },
    });
    assert.equal(crossEmpUpdate.status, 400, 'Must reject updating user with employee from another company');
  } finally {
    await env.close();
  }
});

// ============================================================================
// 6. S1-IDOR-01: RESOURCE-BY-ID AUTHORIZATION ACROSS MASTER DATA, CATALOG, ALERTS, LIFECYCLE & EXTERNAL IDENTITIES
// ============================================================================
test('S1-IDOR-01: Enforces record-level company/site auth on employees, sites, vendors, catalog, alerts, lifecycle custody/retirement, and pending external identities', async () => {
  const env = await createStage1Env();
  try {
    const db = getActiveDb();

    // 1. Cross-company employee delete & restore -> 403
    const delEmpB = await env.apiFetch(`/api/master/employees/${env.empBId}`, {
      method: 'DELETE',
      token: env.compAAdminToken,
    });
    assert.equal(delEmpB.status, 403);

    const restoreEmpB = await env.apiFetch(`/api/master/employees/${env.empBId}/restore`, {
      method: 'POST',
      token: env.compAAdminToken,
    });
    assert.equal(restoreEmpB.status, 403);

    // 2. Cross-company site delete & restore -> 403; sibling site update by Site A1 Admin -> 403
    const delSiteB = await env.apiFetch(`/api/master/sites/${env.siteB1Id}`, {
      method: 'DELETE',
      token: env.compAAdminToken,
    });
    assert.equal(delSiteB.status, 403);

    const restoreSiteB = await env.apiFetch(`/api/master/sites/${env.siteB1Id}/restore`, {
      method: 'POST',
      token: env.compAAdminToken,
    });
    assert.equal(restoreSiteB.status, 403);

    const siblingSiteEdit = await env.apiFetch(`/api/master/sites/${env.siteA2Id}`, {
      method: 'PUT',
      token: env.siteA1AdminToken,
      body: { name: 'Tampered Site A2' },
    });
    assert.equal(siblingSiteEdit.status, 403, 'Site A1 Admin must not update sibling Site A2');

    // Force-deleting Company B's only site while assets remain assigned MUST NOT reassign Company B assets to Company A's site!
    const delOnlySiteB = await env.apiFetch(`/api/master/sites/${env.siteB1Id}?mode=force`, {
      method: 'DELETE',
      token: env.globalAdminToken,
    });
    assert.equal(delOnlySiteB.status, 200);
    assert.equal(delOnlySiteB.json.action, 'DEACTIVATED');
    const assetBAfter = await db.queryOne<{ site_id: number | null }>('SELECT site_id FROM assets WHERE id = ?', [env.assetB1Id]);
    assert.equal(Number(assetBAfter?.site_id), env.siteB1Id, 'Deleting sole company site with assets must deactivate it and never reassign assets to another company site');

    // 3. Cross-company catalog PUT/DELETE -> 403
    const editCatB = await env.apiFetch(`/api/catalog/${env.catalogBId}`, {
      method: 'PUT',
      token: env.compAAdminToken,
      body: { name: 'Tampered Beta Catalog' },
    });
    assert.equal(editCatB.status, 403);

    const delCatB = await env.apiFetch(`/api/catalog/${env.catalogBId}`, {
      method: 'DELETE',
      token: env.compAAdminToken,
    });
    assert.equal(delCatB.status, 403);

    // 4. Alerts: cross-company & sibling-site triage -> 403
    const triageAlertB = await env.apiFetch(`/api/alerts/${env.alertBId}/triage`, {
      method: 'PATCH',
      token: env.compAAdminToken,
      body: { workflow_status: 'ACKNOWLEDGED' },
    });
    assert.equal(triageAlertB.status, 403);

    const triageSiblingSiteAlert = await env.apiFetch(`/api/alerts/${env.alertA2Id}/triage`, {
      method: 'PATCH',
      token: env.siteA1AdminToken,
      body: { workflow_status: 'ACKNOWLEDGED' },
    });
    assert.equal(triageSiblingSiteAlert.status, 403, 'Site A1 Admin must not triage Site A2 asset alert');

    // 5. Lifecycle custody acknowledge & retirement review cross-company -> 403
    const ackCustodyB = await env.apiFetch(`/api/lifecycle/custody/${env.custodyEventBId}/acknowledge`, {
      method: 'POST',
      token: env.compAAdminToken,
      body: { notes: 'Cross-company ack attempt' },
    });
    assert.equal(ackCustodyB.status, 403);

    const reviewRetireB = await env.apiFetch(`/api/lifecycle/retirements/${env.retirementReqBId}/review`, {
      method: 'POST',
      token: env.compAAdminToken,
      body: { decision: 'APPROVE' },
    });
    assert.equal(reviewRetireB.status, 403);

    // 6. Global pending external identities restricted strictly to Global Admins
    const pendingByA = await env.apiFetch('/api/admin/auth/pending-identities', {
      token: env.compAAdminToken,
    });
    assert.equal(pendingByA.status, 403);
    const pendingByGlobal = await env.apiFetch('/api/admin/auth/pending-identities', {
      token: env.globalAdminToken,
    });
    assert.equal(pendingByGlobal.status, 200);
  } finally {
    await env.close();
  }
});
