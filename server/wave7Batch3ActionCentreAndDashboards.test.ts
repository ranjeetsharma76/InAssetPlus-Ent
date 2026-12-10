/**
 * Wave 7 Batch 3 Verification Suite — Action Centre (7E), Module Dashboards (7F) & R4 DR Checkpoints
 *
 * Strictly isolated in os.tmpdir() — never touches operational data/inasset.db.
 * Run with: npx tsx --test server/wave7Batch3ActionCentreAndDashboards.test.ts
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
import { securityHeadersMiddleware } from './middleware/securityHeadersAndRateLimit.ts';
import { registerAlertRoutes } from './routes/alertRoutes.ts';
import {
  appendAuditLog,
  createAuditCheckpoint,
  verifyAuditLedger,
} from './services/auditLedgerService.ts';

test('Wave 7E/7F & R4: Action Centre aggregation, Module Dashboards, 3-Tier Edition gating, RBAC scope, and DR checkpoint key-mismatch diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-w7b3-'));
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  const prevEdition = process.env.ASSETPLUS_EDITION;

  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ASSETPLUS_EDITION = 'ENTERPRISE';

  const dbPath = path.join(tmpDir, 'w7b3-test.sqlite');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({ sqliteDbPath: dbPath, configPath: cfgPath });
  const db = getActiveDb();
  await ensureEnterpriseRbacSeeded(db);

  const now = new Date().toISOString();
  const pwHash = hashPassword('Wave7Batch3!2026');

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  const compAId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('INTEVA', 'Inteva India', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const compBId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('OTHER', 'Other Tenant Corp', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );

  const siteA1Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'PUN', 'Pune Plant', 'IND', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const siteB1Id = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'DEL', 'Delhi Site', 'IND', 1, ?, ?)`,
      [compBId, now, now]
    )
  );
  const catId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('EAM-EQ', 'Plant Equipment', 1, ?, ?)`,
      [now, now]
    )
  );

  // Seed users: Global Admin and Company A Asset Manager
  const adminUserId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('gadmin', 'Global Admin', 'Administrator', NULL, 'gadmin@test.local', ?, 'LOCAL', 1, ?, ?)`,
      [pwHash, now, now]
    )
  );
  const mgrAUserId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('mgra', 'Manager A', 'AssetManager', ?, 'mgra@test.local', ?, 'LOCAL', 1, ?, ?)`,
      [compAId, pwHash, now, now]
    )
  );

  const assetAId = Number(
    await db.executeInsert(
      `INSERT INTO assets (company_id, asset_number, asset_tag, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, asset_domain, created_by_user_id, updated_by_user_id, created_at, updated_at)
       VALUES (?, 'EQ-001', 'EQ-TAG-001', 'CNC Milling Press', ?, ?, '2024-01-10', 250000, 'INR', 'IN_USE', 'EAM', ?, ?, ?, ?)`,
      [compAId, catId, siteA1Id, adminUserId, adminUserId, now, now]
    )
  );
  const assetBId = Number(
    await db.executeInsert(
      `INSERT INTO assets (company_id, asset_number, asset_tag, name, category_id, site_id, acquisition_date, acquisition_cost, currency_code, status, asset_domain, created_by_user_id, updated_by_user_id, created_at, updated_at)
       VALUES (?, 'EQ-B01', 'EQ-TAG-B01', 'Tenant B Lathe', ?, ?, '2024-01-10', 180000, 'INR', 'IN_USE', 'EAM', ?, ?, ?, ?)`,
      [compBId, catId, siteB1Id, adminUserId, adminUserId, now, now]
    )
  );

  const roleAdmin = await db.queryOne<{ id: number }>("SELECT id FROM rbac_roles WHERE code = 'GLOBAL_ADMIN'");
  const roleMgr = await db.queryOne<{ id: number }>("SELECT id FROM rbac_roles WHERE code = 'ASSET_MANAGER'");
  assert.ok(roleAdmin && roleMgr);

  await db.executeInsert(
    `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, created_at, updated_at)
     VALUES (?, ?, 'GLOBAL', NULL, NULL, 1, ?, ?)`,
    [adminUserId, roleAdmin.id, now, now]
  );
  await db.executeInsert(
    `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, created_at, updated_at)
     VALUES (?, ?, 'COMPANY', ?, NULL, 1, ?, ?)`,
    [mgrAUserId, roleMgr.id, compAId, now, now]
  );

  const mkSession = async (uid: number) => {
    const raw = `tok_${uid}_${crypto.randomBytes(12).toString('hex')}`;
    const exp = new Date(Date.now() + 3600_000).toISOString();
    await db.executeInsert(
      `INSERT INTO user_sessions (user_id, session_token, session_token_hash, auth_provider, expires_at, last_seen_at, created_at)
       VALUES (?, ?, ?, 'LOCAL', ?, ?, ?)`,
      [uid, hashSessionToken(raw), hashSessionToken(raw), exp, now, now]
    );
    return raw;
  };
  const adminToken = await mkSession(adminUserId);
  const mgrAToken = await mkSession(mgrAUserId);

  // Seed multi-module queue items in Company A & Company B
  const bookAId = Number(
    await db.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'CORP', 'Inteva Statutory Book', 'CORPORATE', 'INR', 1, 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  await db.executeInsert(
    `INSERT INTO financial_year_closes (company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number, status, prepared_by_user_id, submitted_at, created_at, updated_at)
     VALUES (?, ?, '2025-04-01', '2026-03-31', '2025-26', 1, 'SUBMITTED', ?, ?, ?, ?)`,
    [compAId, bookAId, mgrAUserId, now, now, now]
  );
  await db.executeInsert(
    `INSERT INTO procurement_requests (company_id, request_number, asset_domain, item_type, title, total_cost, status, needed_by_date, requested_by_user_id, created_at, updated_at)
     VALUES (?, 'PR-A-101', 'ITAM', 'HARDWARE', '15 Engineering Laptops', 1200000, 'SUBMITTED', '2026-12-01', ?, ?, ?)`,
    [compAId, mgrAUserId, now, now]
  );
  await db.executeInsert(
    `INSERT INTO eam_work_orders (company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, summary, created_by_user_id, created_at, updated_at)
     VALUES (?, 'WO-A-01', ?, 'PREVENTIVE', 'EMERGENCY', 'OPEN', '2026-12-01', 'Spindle bearing calibration overdue', ?, ?, ?)`,
    [compAId, assetAId, mgrAUserId, now, now]
  );
  await db.executeInsert(
    `INSERT INTO eam_work_orders (company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, summary, created_by_user_id, created_at, updated_at)
     VALUES (?, 'WO-B-99', ?, 'CORRECTIVE', 'EMERGENCY', 'OPEN', '2026-12-01', 'Secret Tenant B Lathe repair', ?, ?, ?)`,
    [compBId, assetBId, adminUserId, now, now]
  );
  await db.executeInsert(
    `INSERT INTO contracts (company_id, contract_number, title, contract_type, domain_scope, start_date, end_date, billing_cycle, recurring_cost, annual_value, notice_period_days, currency_code, auto_renew, status, created_at, updated_at)
     VALUES (?, 'AMC-A-01', 'Plant Compressor AMC', 'AMC', 'EAM', '2026-01-01', '2026-12-20', 'ANNUAL', 480000, 480000, 30, 'INR', 0, 'ACTIVE', ?, ?)`,
    [compAId, now, now]
  );

  // Boot test HTTP app
  clearAuthorizationCache();
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(securityHeadersMiddleware);
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard);
  app.use('/api', apiRbacGuard);
  registerAlertRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const getJson = async (urlPath: string, token?: string) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // 1. ENTERPRISE Action Centre for Company A Manager: isolated to Company A, includes EAM WO + Procurement + Contract, hides Tenant B & unauthorized FY Close approval
    const mgrAc = await getJson('/api/alerts/action-centre?as_of_date=2026-12-09', mgrAToken);
    assert.equal(mgrAc.status, 200);
    assert.equal(mgrAc.json.edition.id, 'ENTERPRISE');
    const mgrIds = (mgrAc.json.items as any[]).map((i) => i.title);
    assert.ok(mgrIds.some((t) => t.includes('PR-A-101')), 'Company A procurement should appear');
    assert.ok(mgrIds.some((t) => t.includes('WO-A-01')), 'Company A EAM work order should appear in Enterprise');
    assert.ok(mgrIds.some((t) => t.includes('AMC-A-01')), 'Expiring Company A contract should appear');
    assert.ok(!mgrIds.some((t) => t.includes('WO-B-99')), 'Tenant B work order MUST be isolated');

    // 2. Global Admin sees FY Close approval across authorized scope
    const adminAc = await getJson(
      `/api/alerts/action-centre?company_id=${compAId}&category=APPROVALS&as_of_date=2026-12-09`,
      adminToken
    );
    assert.equal(adminAc.status, 200);
    assert.ok(
      (adminAc.json.items as any[]).some((i) => i.sourceType === 'FINANCIAL_YEAR_CLOSE'),
      'Admin should see submitted FY close in APPROVALS'
    );
    assert.ok(
      (adminAc.json.items as any[]).every((i) => i.category === 'APPROVALS'),
      'Category filter must restrict returned list while preserving summary counts'
    );
    assert.ok(adminAc.json.summary.byCategory.OPERATIONS >= 1);

    // 3. STANDARD Edition gating: hides EAM work order from Action Centre and disables itam/eam on Module Dashboards
    process.env.ASSETPLUS_EDITION = 'STANDARD';
    const stdAc = await getJson(
      `/api/alerts/action-centre?company_id=${compAId}&as_of_date=2026-12-09`,
      adminToken
    );
    assert.equal(stdAc.status, 200);
    assert.equal(stdAc.json.edition.id, 'STANDARD');
    assert.ok(
      !(stdAc.json.items as any[]).some((i) => i.sourceType === 'EAM_WORK_ORDER'),
      'STANDARD edition must exclude EAM work orders from Action Centre'
    );

    const stdDash = await getJson(
      `/api/alerts/module-dashboards?company_id=${compAId}&as_of_date=2026-12-09`,
      adminToken
    );
    assert.equal(stdDash.status, 200);
    assert.equal(stdDash.json.itam.enabled, false);
    assert.equal(stdDash.json.eam.enabled, false);
    assert.equal(stdDash.json.contracts.activeContracts, 1);
    assert.equal(stdDash.json.procurement.submittedForApproval, 1);

    // Restoring ENTERPRISE enables EAM & ITAM module KPIs
    process.env.ASSETPLUS_EDITION = 'ENTERPRISE';
    const entDash = await getJson(
      `/api/alerts/module-dashboards?company_id=${compAId}&as_of_date=2026-12-09`,
      adminToken
    );
    assert.equal(entDash.status, 200);
    assert.equal(entDash.json.eam.enabled, true);
    assert.equal(entDash.json.eam.openWorkOrders, 1);
    assert.equal(entDash.json.finance.submittedCloses, 1);

    // 4. R4 Diagnostic: key-fingerprint mismatch during cross-host restore verification reports actionable anomaly (never false verify)
    const cpOptsA = {
      hmacKeyHex: crypto.randomBytes(32).toString('hex'),
      externalAnchorPath: path.join(tmpDir, 'cp-anchor.json'),
    };
    await appendAuditLog(db, {
      actorUserId: adminUserId,
      companyId: compAId,
      targetType: 'SYSTEM',
      targetId: 1,
      eventType: 'TEST_EVENT',
      reason: 'Chained audit entry before DR',
      forceCheckpoint: true,
      checkpointOptions: cpOptsA,
    });
    await createAuditCheckpoint(db, { actorUserId: adminUserId, options: cpOptsA });

    // Same key verifies cleanly
    const sameKeyVerify = await verifyAuditLedger(db, cpOptsA);
    assert.equal(sameKeyVerify.verified, true);

    // Different host key triggers fail-closed verification with clear key-fingerprint DR diagnostic
    const wrongHostKeyVerify = await verifyAuditLedger(db, {
      hmacKeyHex: crypto.randomBytes(32).toString('hex'),
      externalAnchorPath: cpOptsA.externalAnchorPath,
    });
    assert.equal(wrongHostKeyVerify.verified, false);
    const cpAnomaly = wrongHostKeyVerify.anomalies.find((a) => a.code === 'CHECKPOINT_SIGNATURE_INVALID');
    assert.ok(cpAnomaly, 'Must detect signature invalid under mismatched host key');
    assert.match(cpAnomaly.message, /key fingerprint/i, 'Should explain cross-host DR key mismatch cleanly');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdownDatabaseProviders().catch(() => {});
    if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = prevDataDir;
    if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
    else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
    if (prevEdition === undefined) delete process.env.ASSETPLUS_EDITION;
    else process.env.ASSETPLUS_EDITION = prevEdition;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
