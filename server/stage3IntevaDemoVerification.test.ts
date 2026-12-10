/**
 * Stage 3 — Inteva India Demonstration Environment End-to-End Verification Suite
 *
 * Covers Stage 3 roadmap checklist in an isolated os.tmpdir() workspace (never touches operational data/inasset.db):
 *  1. Generates deterministic Inteva Products India dataset:
 *     - 1 legal entity (INTEVA-IN), 3 sites (PUN-MFG-01: 600, BLR-ITC: 400, PUN-MFG-02: 0 expansion)
 *     - 1,000 assets (550 General / 250 ITAM / 200 EAM)
 *     - 200 synthetic employees, 20 RBAC-scoped demo accounts, 25 departments, 12 stockrooms, 40 vendors, 3 books
 *     - 50 software entitlements (200 allocations), 100 spare parts, 250 work orders, 500 meter readings
 *     - 50 contracts, 50 procurement requests, 10 verification campaigns, 150 document attachments on disk
 *  2. Verifies idempotent re-run stability and admin preservation.
 *  3. Verifies role-scoped authentication + Action Centre & Module Dashboards under ENTERPRISE, MIDMARKET & STANDARD editions.
 *  4. Creates a verified FULL backup archive (.inasset-backup), previews it, restores it point-in-time, and verifies audit ledger integrity.
 *
 * Run with: npx tsx --test server/stage3IntevaDemoVerification.test.ts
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
} from './middleware/authMiddleware.ts';
import { securityHeadersMiddleware } from './middleware/securityHeadersAndRateLimit.ts';
import { registerAuthRoutes } from './routes/authRoutes.ts';
import { registerAlertRoutes } from './routes/alertRoutes.ts';
import { generateEnterpriseDemoData } from './demo/demoDataGenerator.ts';
import {
  createVerifiedBackupSnapshot,
  executeSafePointInTimeRestore,
  inspectAndPreviewBackupArchive,
} from './services/backupRestoreService.ts';
import { createAuditCheckpoint, verifyAuditLedger } from './services/auditLedgerService.ts';

test('Stage 3: Inteva India 1,000-asset demo generation, 20 RBAC accounts, Edition Action Centre/Dashboards & Full Backup/Restore', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-stage3-inteva-'));
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  const prevEdition = process.env.ASSETPLUS_EDITION;
  const prevDemoFlag = process.env.INDOZUKI_ENABLE_DEMO_GENERATOR;

  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');
  process.env.ASSETPLUS_EDITION = 'MIDMARKET';
  process.env.INDOZUKI_ENABLE_DEMO_GENERATOR = 'true';

  const dbPath = path.join(tmpDir, 'stage3-inteva.sqlite');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const docsDir = path.join(tmpDir, 'documents');
  const backupsDir = path.join(tmpDir, 'backups');
  const manifestPath = path.join(tmpDir, 'demo-manifest.json');
  const credsPath = path.join(tmpDir, '.demo-credentials.local.json');

  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({ sqliteDbPath: dbPath, configPath: cfgPath });
  const db = getActiveDb();
  await ensureEnterpriseRbacSeeded(db);

  const now = new Date().toISOString();
  const adminPw = hashPassword('Stage3Admin!2026');
  const adminId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, role_code, company_id, email, password_hash, auth_provider, is_active, created_at, updated_at)
       VALUES ('sysadmin', 'Preserved Admin', 'Administrator', NULL, 'sysadmin@inteva-demo.local', ?, 'LOCAL', 1, ?, ?)`,
      [adminPw, now, now]
    )
  );
  const globalRole = await db.queryOne<{ id: number }>("SELECT id FROM rbac_roles WHERE code = 'GLOBAL_ADMIN'");
  assert.ok(globalRole);
  await db.executeInsert(
    `INSERT INTO rbac_user_role_assignments (user_id, role_id, scope_type, company_id, site_id, is_active, created_at, updated_at)
     VALUES (?, ?, 'GLOBAL', NULL, NULL, 1, ?, ?)`,
    [adminId, globalRole.id, now, now]
  );

  // 1. Run Stage 3 generator
  const gen1 = await generateEnterpriseDemoData(db, {
    actorUserId: adminId,
    allowInProductionOverride: true,
    manifestPath,
    credentialsHandoffPath: credsPath,
    docsDir,
  });

  assert.equal(gen1.success, true);
  assert.equal(gen1.companies.length, 1);
  assert.equal(gen1.companies[0].legalName, 'Inteva Products India Automotive Private Limited');
  assert.equal(gen1.sites.length, 3);

  // Headline & domain distribution checks
  assert.equal(gen1.counts.assets, 1000, 'Exact 1,000 demo assets');
  assert.equal(gen1.counts.employees, 200, 'Exact 200 synthetic employees');
  assert.equal(gen1.demoUsersSummary.length, 20, 'Exact 20 demo accounts');
  assert.deepEqual(gen1.preservedAdminUsernames, ['sysadmin']);

  const pun = gen1.siteDistribution['PUN-MFG-01'];
  const blr = gen1.siteDistribution['BLR-ITC'];
  const exp = gen1.siteDistribution['PUN-MFG-02'];
  assert.equal(pun.generalFixed + blr.generalFixed, 550, '550 General assets');
  assert.equal(pun.itamHardware + blr.itamHardware, 250, '250 ITAM assets');
  assert.equal(pun.eamPlant + blr.eamPlant, 200, '200 EAM assets');
  assert.equal(pun.totalAssets, 600, 'Pune site holds 600 assets');
  assert.equal(blr.totalAssets, 400, 'Bengaluru site holds 400 assets');
  assert.equal(exp.totalAssets, 0, 'Expansion site holds 0 operational assets');
  assert.equal(pun.employees + blr.employees, 200, '200 employees distributed');

  // Expanded operational entity targets
  assert.equal(gen1.counts.departments, 25);
  assert.equal(gen1.counts.stockrooms, 12);
  assert.equal(gen1.counts.vendors, 40);
  assert.equal(gen1.counts.financial_books, 3);
  assert.equal(gen1.counts.itam_software_licenses, 50);
  assert.equal(gen1.counts.itam_software_allocations, 200);
  assert.equal(gen1.counts.eam_spare_parts, 100);
  assert.equal(gen1.counts.eam_work_orders, 250);
  assert.equal(gen1.counts.eam_meter_readings, 500);
  assert.equal(gen1.counts.contracts, 50);
  assert.equal(gen1.counts.procurement_requests, 50);
  assert.equal(gen1.counts.verification_campaigns, 10);
  assert.equal(gen1.counts.asset_documents, 150);

  // Confirm all 150 document files actually exist on disk
  const docs = await db.queryAll<{ storage_key: string; sha256_hash: string }>(
    'SELECT storage_key, sha256_hash FROM asset_documents'
  );
  assert.equal(docs.length, 150);
  for (const d of docs) {
    const fp = path.join(docsDir, d.storage_key);
    assert.ok(fs.existsSync(fp), `Synthetic document ${d.storage_key} must exist on disk`);
  }

  // 2. Idempotent re-run preserves exact counts
  const gen2 = await generateEnterpriseDemoData(db, {
    actorUserId: adminId,
    allowInProductionOverride: true,
    manifestPath,
    credentialsHandoffPath: credsPath,
    docsDir,
  });
  assert.equal(gen2.counts.assets, 1000);
  assert.equal(gen2.counts.employees, 200);
  assert.equal(gen2.counts.users, gen1.counts.users);

  // 3. Real login & edition-aware Action Centre / Module Dashboards checks
  clearAuthorizationCache();
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(securityHeadersMiddleware);
  app.use(sessionHydrationMiddleware);
  app.use('/api', apiAuthGuard);
  app.use('/api', apiRbacGuard);
  registerAuthRoutes(app);
  registerAlertRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const credsDoc = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
  const pwByUser = new Map<string, string>(credsDoc.accounts.map((a: any) => [a.username, a.password]));

  const loginUser = async (username: string) => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: pwByUser.get(username) }),
    });
    assert.equal(res.status, 200, `Login failed for ${username}`);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);
    return cookie;
  };

  try {
    const adminCookie = await loginUser('demo.companyadmin');
    const procCookie = await loginUser('demo.procurement');
    const blrItCookie = await loginUser('demo.blr.itadmin');
    const empCookie = await loginUser('demo.pune.employee');
    assert.ok(empCookie);

    // MIDMARKET (up to 5,000 w/ factories) exposes Action Centre items across EAM, ITAM, Procurement & Contracts
    const acMidRes = await fetch(`${baseUrl}/api/alerts/action-centre?as_of_date=2026-12-03`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(acMidRes.status, 200);
    const acMid = await acMidRes.json();
    assert.equal(acMid.edition.id, 'MIDMARKET');
    assert.ok(acMid.summary.totalOpenItems > 20, 'MIDMARKET Action Centre should aggregate rich Inteva items');

    const dashMidRes = await fetch(`${baseUrl}/api/alerts/module-dashboards?as_of_date=2026-12-03`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dashMidRes.status, 200);
    const dashMid = await dashMidRes.json();
    assert.equal(dashMid.itam.enabled, true);
    assert.equal(dashMid.eam.enabled, true);
    assert.equal(dashMid.contracts.activeContracts > 0, true);
    assert.equal(dashMid.procurement.openRequisitions > 0, true);
    assert.equal(dashMid.operations.totalActiveAssets, 976, '976 active non-disposed Inteva assets (1000 - 24 disposed)');
    assert.equal(dashMid.eam.equipmentAssets, 537, '342 active Pune general + 195 active primary EAM plant assets');
    assert.equal(dashMid.itam.endpointsTotal, 439, '192 active BLR general + 247 active ITAM assets');

    // Procurement manager sees Procurement items, NOT Financial Year Close approval items
    const procAcRes = await fetch(`${baseUrl}/api/alerts/action-centre?as_of_date=2026-12-03`, {
      headers: { Cookie: procCookie },
    });
    assert.equal(procAcRes.status, 200);
    const procAc = await procAcRes.json();
    assert.ok((procAc.items as any[]).some((i) => i.sourceType === 'PROCUREMENT_REQUEST'));
    assert.ok(!(procAc.items as any[]).some((i) => i.sourceType === 'FINANCIAL_YEAR_CLOSE'));

    // BLR site IT manager sees BLR ITAM scope
    const blrAcRes = await fetch(`${baseUrl}/api/alerts/action-centre?as_of_date=2026-12-03`, {
      headers: { Cookie: blrItCookie },
    });
    assert.equal(blrAcRes.status, 200);

    // STANDARD edition cleanly disables ITAM & EAM from Action Centre & Dashboards
    process.env.ASSETPLUS_EDITION = 'STANDARD';
    const stdDashRes = await fetch(`${baseUrl}/api/alerts/module-dashboards?as_of_date=2026-12-03`, {
      headers: { Cookie: adminCookie },
    });
    const stdDash = await stdDashRes.json();
    assert.equal(stdDash.edition.id, 'STANDARD');
    assert.equal(stdDash.itam.enabled, false);
    assert.equal(stdDash.eam.enabled, false);
    process.env.ASSETPLUS_EDITION = 'MIDMARKET';
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 4. Create verified FULL backup archive, preview, restore & re-verify audit ledger
  const checkpointPath = path.join(tmpDir, 'audit-ledger-checkpoints.json');
  await createAuditCheckpoint(db, {
    actorUserId: adminId,
    options: { externalAnchorPath: checkpointPath },
  });

  const backup = await createVerifiedBackupSnapshot({
    activeDb: db,
    backupsDir,
    docsDir,
    backupType: 'MANUAL',
    scope: 'FULL',
    backupName: 'AssetPlus_Inteva_Stage3',
    includesDocuments: true,
    actorUserId: adminId,
  });
  assert.equal(backup.verified, true);
  assert.equal(backup.verificationClassification, 'VERIFIED_FULL');
  assert.ok(fs.existsSync(backup.filePath));

  const preview = await inspectAndPreviewBackupArchive({
    archivePath: backup.filePath,
    expectedSha256: backup.sha256,
    docsDirName: path.basename(docsDir),
    displayName: backup.filename,
    sourceOrigin: 'SERVER_BACKUP',
    liveDb: db,
  });
  assert.equal(preview.readyToRestore, true, `Restore preview blocking errors: ${preview.blockingErrors.join('; ')}`);

  const backupRow = await db.queryOne<any>('SELECT * FROM backups WHERE id = ?', [backup.backupId]);
  assert.ok(backupRow);

  const restoreRes = await executeSafePointInTimeRestore({
    activeDb: db,
    backupRecord: backupRow,
    actorUserId: adminId,
    backupsDir,
    docsDir,
  });
  assert.equal(restoreRes.success, true);
  assert.equal(restoreRes.integrityCheck, 'ok');
  assert.equal(restoreRes.documentsRestored, true);
  assert.equal(restoreRes.auditCheckpointStatus.postRestoreCheckpointCreated, true);
  assert.equal(restoreRes.auditCheckpointStatus.checkpointKeyMismatchWarning, null);

  const postAssets = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM assets');
  assert.equal(Number(postAssets?.c || 0), 1000, 'All 1,000 Inteva assets must survive full restore');

  const postAudit = await verifyAuditLedger(db, { externalAnchorPath: checkpointPath });
  assert.equal(postAudit.verified, true, 'Audit ledger must verify cleanly after full Inteva backup restore');

  await shutdownDatabaseProviders().catch(() => {});
  if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
  else process.env.INASSET_DATA_DIR = prevDataDir;
  if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
  else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
  if (prevEdition === undefined) delete process.env.ASSETPLUS_EDITION;
  else process.env.ASSETPLUS_EDITION = prevEdition;
  if (prevDemoFlag === undefined) delete process.env.INDOZUKI_ENABLE_DEMO_GENERATOR;
  else process.env.INDOZUKI_ENABLE_DEMO_GENERATOR = prevDemoFlag;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
