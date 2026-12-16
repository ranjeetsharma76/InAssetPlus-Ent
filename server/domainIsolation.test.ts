/**
 * End-to-End ITAM vs. EAM Domain Isolation Verification
 *
 * Verifies:
 *  1. Shared policy classifies strict ITAM, strict EAM, and shared categories accurately.
 *  2. POST/PUT /api/assets rejects cross-domain category assignments while allowing shared categories.
 *  3. ITAM endpoints reject EAM assets and EAM endpoints reject ITAM assets; POST /api/eam/assets never defaults to an ITAM Laptop category.
 *  4. /api/catalog enforces category-domain alignment and filters ?asset_domain=ITAM|EAM cleanly.
 *  5. Employee Buyback disposal rejects EAM assets with 400.
 *  6. /api/assets/import-preview flags cross-domain category rows as ERROR when asset_domain is enforced.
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
import {
  classifyCategoryDomain,
  isCategoryAllowedInDomain,
} from '../shared/assetDomainPolicy.ts';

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

test('ITAM vs EAM domain policy classifies ServiceNow-aligned ITAM, EAM, and peripheral categories accurately', () => {
  assert.equal(classifyCategoryDomain({ code: 'CAT-LAPTOP', name: 'Laptops' }), 'ITAM');
  assert.equal(classifyCategoryDomain({ code: 'CAT-PERIPH', name: 'IT Peripherals, Plotters & Conferencing AV' }), 'ITAM');
  assert.equal(classifyCategoryDomain({ code: 'CAT-CNC', name: 'CNC Machines' }), 'EAM');
  assert.equal(classifyCategoryDomain({ code: 'CAT-FURN', name: 'Furniture & Fixtures' }), 'EAM');
  assert.equal(classifyCategoryDomain({ code: 'CAT-VEHICLE', name: 'Plant Logistics & Corporate Vehicles' }), 'EAM');
  assert.equal(classifyCategoryDomain({ code: 'CAT-OFFICE', name: 'Metrology, Lab Instruments & AV Suites' }), 'EAM');
  assert.equal(classifyCategoryDomain({ code: 'CAT-CUSTOM', name: 'General Misc' }), 'SHARED');

  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-LAPTOP', name: 'Laptops' }, 'ITAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-LAPTOP', name: 'Laptops' }, 'EAM'), false);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-PERIPH', name: 'IT Peripherals, Plotters & Conferencing AV' }, 'ITAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-PERIPH', name: 'IT Peripherals, Plotters & Conferencing AV' }, 'EAM'), false);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-CNC', name: 'CNC Machines' }, 'EAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-CNC', name: 'CNC Machines' }, 'ITAM'), false);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-FURN', name: 'Furniture & Fixtures' }, 'ITAM'), false);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-FURN', name: 'Furniture & Fixtures' }, 'EAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-VEHICLE', name: 'Plant Logistics & Corporate Vehicles' }, 'ITAM'), false);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-VEHICLE', name: 'Plant Logistics & Corporate Vehicles' }, 'EAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-OFFICE', name: 'Metrology, Lab Instruments & AV Suites' }, 'ITAM'), false);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-OFFICE', name: 'Metrology, Lab Instruments & AV Suites' }, 'EAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-CUSTOM', name: 'General Misc' }, 'ITAM'), true);
  assert.equal(isCategoryAllowedInDomain({ code: 'CAT-CUSTOM', name: 'General Misc' }, 'EAM'), true);
});

test('Backend API enforces strict ITAM vs EAM asset, route, catalog, buyback, and import isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-domain-iso-'));
  const dbPath = path.join(tmpDir, 'domain.db');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const adminPassword = `DomTest!${crypto.randomBytes(6).toString('hex')}`;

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
    await db.execute(
      `INSERT INTO sites (id, company_id, code, name, is_active, created_at, updated_at)
       VALUES (1, 1, 'BLR-HQ', 'Bengaluru Plant', 1, ?, ?)`,
      [now, now]
    );
    await db.execute(
      `INSERT INTO asset_categories (id, code, name, is_active, eligible_for_buyback, created_at, updated_at)
       VALUES
         (1, 'CAT-LAPTOP', 'Laptops', 1, 1, ?, ?),
         (7, 'CAT-CNC', 'CNC Machines', 1, 0, ?, ?),
         (12, 'CAT-FURN', 'Furniture & Fixtures', 1, 0, ?, ?)`,
      [now, now, now, now, now, now]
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

    const login = await httpRequest(port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPassword, auth_type: 'LOCAL' },
    });
    assert.equal(login.status, 200);
    const authHdr = { Authorization: `Bearer ${login.json.sessionToken}` };

    // 1. Cross-domain POST /api/assets must fail with 400
    const badItamWithCnc = await httpRequest(port, 'POST', '/api/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        category_id: 7, // CAT-CNC
        name: 'Rogue Laptop on CNC Category',
        asset_domain: 'ITAM',
        acquisition_date: '2026-01-15',
        acquisition_cost: 95000,
      },
    });
    assert.equal(badItamWithCnc.status, 400);

    const badEamWithLaptop = await httpRequest(port, 'POST', '/api/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        category_id: 1, // CAT-LAPTOP
        name: 'Rogue CNC on Laptop Category',
        asset_domain: 'EAM',
        acquisition_date: '2026-01-15',
        acquisition_cost: 950000,
      },
    });
    assert.equal(badEamWithLaptop.status, 400);

    // 2. Shared category allowed under EAM, strict ITAM category allowed under ITAM
    const createItam = await httpRequest(port, 'POST', '/api/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        category_id: 1, // CAT-LAPTOP
        name: 'ThinkPad X1 Carbon Gen 12',
        asset_domain: 'ITAM',
        acquisition_date: '2026-01-15',
        acquisition_cost: 120000,
      },
    });
    assert.equal(createItam.status, 201);
    const itamId = Number(createItam.json.id);

    const createEamShared = await httpRequest(port, 'POST', '/api/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        category_id: 12, // CAT-FURN (shared)
        name: 'Heavy Shop Floor Workbench',
        asset_domain: 'EAM',
        acquisition_date: '2026-01-15',
        acquisition_cost: 85000,
      },
    });
    assert.equal(createEamShared.status, 201);
    const eamId = Number(createEamShared.json.id);

    // 3. PUT /api/assets/:id blocks reassigning an ITAM asset to a strict EAM category
    const badUpdateCat = await httpRequest(port, 'PUT', `/api/assets/${itamId}`, {
      headers: authHdr,
      body: { category_id: 7 },
    });
    assert.equal(badUpdateCat.status, 400);

    // 4. ITAM endpoints reject EAM assets and EAM endpoints reject ITAM assets
    const badEamWo = await httpRequest(port, 'POST', '/api/eam/work-orders', {
      headers: authHdr,
      body: { company_id: 1, asset_id: itamId, title: 'Replace Fan', wo_type: 'CORRECTIVE' },
    });
    assert.equal(badEamWo.status, 400);

    const badEamMeter = await httpRequest(port, 'POST', '/api/eam/meters', {
      headers: authHdr,
      body: { asset_id: itamId, meter_name: 'Spindle Hours', unit_of_measure: 'HOURS' },
    });
    assert.equal(badEamMeter.status, 400);

    const badItamInc = await httpRequest(port, 'POST', '/api/itam/incidents', {
      headers: authHdr,
      body: { company_id: 1, asset_id: eamId, title: 'OS Crash', incident_type: 'HARDWARE' },
    });
    assert.equal(badItamInc.status, 400);

    const badItamHw = await httpRequest(port, 'PUT', `/api/itam/hardware/${eamId}`, {
      headers: authHdr,
      body: { cpu_model: 'Intel Core i9' },
    });
    assert.equal(badItamHw.status, 400);

    // 5. POST /api/eam/assets without category_id must NOT pick ITAM category id=1 (Laptop)
    const createEamDefaultCat = await httpRequest(port, 'POST', '/api/eam/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        name: 'Haas VF-2 CNC Mill',
        acquisition_date: '2026-01-20',
        acquisition_cost: 4500000,
      },
    });
    assert.equal(createEamDefaultCat.status, 201);
    const eamDefaultRow = await db.queryOne<{ category_id: number; asset_domain: string }>(
      'SELECT category_id, asset_domain FROM assets WHERE id = ?',
      [Number(createEamDefaultCat.json.id)]
    );
    assert.equal(eamDefaultRow?.asset_domain, 'EAM');
    assert.notEqual(Number(eamDefaultRow?.category_id), 1);

    // 6. Catalog category-domain guard & ?asset_domain filtering
    const badCatalog = await httpRequest(port, 'POST', '/api/catalog', {
      headers: authHdr,
      body: {
        company_id: 1,
        catalog_code: 'BAD-CAT-1',
        name: 'Cross Domain Model',
        manufacturer: 'Haas',
        model: 'VF-2',
        category_id: 7,
        asset_domain: 'ITAM',
      },
    });
    assert.equal(badCatalog.status, 400);

    const okItamCat = await httpRequest(port, 'POST', '/api/catalog', {
      headers: authHdr,
      body: {
        company_id: 1,
        catalog_code: 'IT-TP-X1',
        name: 'ThinkPad X1 Std',
        manufacturer: 'Lenovo',
        model: 'X1-G12',
        category_id: 1,
        asset_domain: 'ITAM',
      },
    });
    assert.equal(okItamCat.status, 201);

    const okEamCat = await httpRequest(port, 'POST', '/api/catalog', {
      headers: authHdr,
      body: {
        company_id: 1,
        catalog_code: 'EAM-CNC-1',
        name: 'Haas Mill Std',
        manufacturer: 'Haas',
        model: 'VF-2',
        category_id: 7,
        asset_domain: 'EAM',
      },
    });
    assert.equal(okEamCat.status, 201);

    const itamCatalog = await httpRequest(port, 'GET', '/api/catalog?company_id=1&asset_domain=ITAM', {
      headers: authHdr,
    });
    assert.equal(itamCatalog.status, 200);
    assert.ok(itamCatalog.json.items.some((i: any) => i.catalog_code === 'IT-TP-X1'));
    assert.ok(!itamCatalog.json.items.some((i: any) => i.catalog_code === 'EAM-CNC-1'));

    const eamCatalog = await httpRequest(port, 'GET', '/api/catalog?company_id=1&asset_domain=EAM', {
      headers: authHdr,
    });
    assert.equal(eamCatalog.status, 200);
    assert.ok(eamCatalog.json.items.some((i: any) => i.catalog_code === 'EAM-CNC-1'));
    assert.ok(!eamCatalog.json.items.some((i: any) => i.catalog_code === 'IT-TP-X1'));

    // 7. Employee Buyback disposal must block EAM assets
    const badBuyback = await httpRequest(port, 'POST', '/api/disposals', {
      headers: authHdr,
      body: {
        asset_id: eamId,
        disposal_type: 'BUYBACK',
        disposal_date: '2026-06-01',
        reason: 'Attempt invalid EAM buyback',
      },
    });
    assert.equal(badBuyback.status, 400);

    // 8. Import preview flags cross-domain category rows when asset_domain=ITAM
    const csvPayload = [
      'AssetName,Category,Site,AcquisitionDate,AcquisitionCost',
      'Shop Lathe 900,CNC Machines,Bengaluru Plant,2026-02-01,250000',
    ].join('\n');
    const previewRes = await httpRequest(port, 'POST', '/api/assets/import-preview', {
      headers: authHdr,
      body: {
        company_id: 1,
        filename: 'test.csv',
        csv_content: csvPayload,
        asset_domain: 'ITAM',
      },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.summary.errorCount, 1);
    assert.equal(previewRes.json.previewRows[0].status, 'ERROR');

    // 9. Year-on-Year ITAM Procurement endpoint buckets by Indian FY (Apr-Mar), keeps retired IT history, and excludes EAM
    // Note: Asset #1 created earlier was 2026-01-15 (FY 2025-26, 120000 INR). Now add FY 2023-24 & FY 2024-25.
    const histRes = await httpRequest(port, 'POST', '/api/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        category_id: 1,
        name: 'Retired 2024 Laptop',
        asset_domain: 'ITAM',
        acquisition_date: '2024-03-15',
        acquisition_cost: 100000,
      },
    });
    assert.equal(histRes.status, 201);
    await db.execute("UPDATE assets SET status = 'DISPOSED' WHERE id = ?", [Number(histRes.json.id)]);

    const fy24Res = await httpRequest(port, 'POST', '/api/assets', {
      headers: authHdr,
      body: {
        company_id: 1,
        site_id: 1,
        category_id: 1,
        name: 'Active FY24-25 Laptop',
        asset_domain: 'ITAM',
        acquisition_date: '2024-04-10',
        acquisition_cost: 150000,
      },
    });
    assert.equal(fy24Res.status, 201);

    await db.execute(
      `INSERT INTO procurement_requests (company_id, request_number, asset_domain, item_type, title, quantity, estimated_unit_cost, total_cost, status, fiscal_year, received_quantity, capitalized_quantity, strict_budget_check, created_at, updated_at)
       VALUES (1, 'PR-ITAM-TEST-1', 'ITAM', 'HARDWARE', 'FY26-27 Laptop Refresh Batch', 4, 100000, 400000, 'ORDERED', '2026-27', 1, 1, 0, ?, ?)`,
      [now, now]
    );
    const yoyRes = await httpRequest(port, 'GET', '/api/itam/yoy-procurement?company_id=1', {
      headers: authHdr,
    });
    assert.equal(yoyRes.status, 200);
    const fy23 = yoyRes.json.fiscal_years.find((y: any) => y.fiscal_year === '2023-24');
    const fy24 = yoyRes.json.fiscal_years.find((y: any) => y.fiscal_year === '2024-25');
    const fy26 = yoyRes.json.fiscal_years.find((y: any) => y.fiscal_year === '2026-27');
    assert.ok(fy23 && fy23.realized_spend === 100000 && fy23.disposed_unit_count === 1);
    assert.ok(fy24 && fy24.realized_spend === 150000 && fy24.yoy_spend_delta_pct === 50);
    // Remaining 3/4 un-capitalized PR units => 300000 pipeline
    assert.ok(fy26 && fy26.pipeline_spend === 300000 && fy26.pipeline_units === 3);

    // 10. Physical Verification campaign assets & totals must segregate ITAM vs EAM strictly even on ALL-domain campaigns
    const campCreate = await httpRequest(port, 'POST', '/api/verification/campaigns', {
      headers: authHdr,
      body: {
        title: 'Company-Wide Audit All Domains',
        start_date: '2026-06-01',
        due_date: '2026-08-01',
        scope_mode: 'ALL_SITES',
        asset_domain: 'ALL',
        company_id: 1,
      },
    });
    assert.equal(campCreate.status, 201);
    const campId = Number(campCreate.json.id);

    const itamCampAssets = await httpRequest(
      port,
      'GET',
      `/api/verification/campaigns/${campId}/assets?asset_domain=ITAM`,
      { headers: authHdr }
    );
    assert.equal(itamCampAssets.status, 200);
    assert.ok(itamCampAssets.json.length > 0);
    assert.ok(itamCampAssets.json.every((a: any) => a.asset_domain === 'ITAM'));

    const eamCampAssets = await httpRequest(
      port,
      'GET',
      `/api/verification/campaigns/${campId}/assets?asset_domain=EAM`,
      { headers: authHdr }
    );
    assert.equal(eamCampAssets.status, 200);
    assert.ok(eamCampAssets.json.length > 0);
    assert.ok(eamCampAssets.json.every((a: any) => a.asset_domain === 'EAM'));
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    resetRateLimitersForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
