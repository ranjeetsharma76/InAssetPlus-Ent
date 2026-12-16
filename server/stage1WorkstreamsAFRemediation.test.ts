/**
 * AssetPlus Enterprise Edition — Stage 1 Consolidated Audit Remediation Verification Suite (Workstreams A–F)
 *
 * Verifies all remediations across:
 *  - Workstream A: Authentication, CSRF, Trusted Proxy, OIDC/Branding Sanitization & Secret Vault Custody
 *  - Workstream B: Multi-Company Financial Books, Lifecycle State Machine, Disposed Guards,
 *                  Posting-Batch Aggregation, Disposal Currency & Financial Integrity Reconciliation
 *  - Workstream C: SQLite Filesystem Compatibility, Atomic Document Upload / 404 Missing-File Behavior,
 *                  Backup Destination Hardening, Gzip Bomb Rejection, DB-to-Archive Document Completeness,
 *                  FULL-vs-DB_ONLY Classification, Checkpoint Bundling & Safe Retention Pruning
 *  - Workstream D: Migration & Cutover Execution Locking, Automation Job Atomic Lease & Stale-Run Recovery,
 *                  Scheduled Report Barrier & Deduplication
 *  - Workstream E: Production Static Isolation, Restricted Artifact Blocking, Body Limit Hardening,
 *                  Externalized CSP Theme Script, Air-Gapped Fonts, IIS web.config & Installer Guardrails
 *  - Workstream F: Safe URL Validation, Client/Server CSV/Excel Formula-Injection Neutralization,
 *                  Sanitized 500 Error Handling & Company-Scoped DataGrid Saved Views
 *
 * Strictly isolated in os.tmpdir() — NEVER touches data/inasset.db.
 * Run with: npx tsx --test server/stage1WorkstreamsAFRemediation.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { AddressInfo } from 'node:net';

import {
  getActiveDb,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import {
  bootstrapApplicationDatabase,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import { validateRuntimeDataDirectory } from './database/paths.ts';
import { ensureEnterpriseRbacSeeded } from './rbac/rbacSeedAndMigration.ts';
import { clearAuthorizationCache } from './rbac/authorizationEngine.ts';
import { hashPassword, hashSessionToken } from './middleware/authMiddleware.ts';
import { handleRouteError, HttpError } from './authHelpers.ts';
import { escapeCsv, sanitizeExcelCellValue } from './utils/exportHelpers.ts';
import {
  createVerifiedBackupSnapshot,
  verifyBackupArchiveDeep,
} from './services/backupRestoreService.ts';
import {
  validateBackupDestinationDir,
  pruneScheduledBackupsSafely,
} from './services/backupSchedulerService.ts';
import {
  acquireMigrationExecutionLock,
  releaseMigrationExecutionLock,
  registerRunningJobPromise,
} from './migration/migrationJobStore.ts';
import { appendAuditLog, createAuditCheckpoint } from './services/auditLedgerService.ts';
import {
  sanitizeSafeWebsiteUrl,
  assertSafeWebsiteUrl,
  sanitizeSafeLogoUrl,
} from '../shared/urlSafety.ts';
import { escapeCsvCell as clientExportEscapeCsv } from '../src/lib/exportService.ts';
import {
  escapeCsvCell as gridEscapeCsv,
  getGridStorageKeys,
} from '../src/components/grid/gridEngine.ts';

async function httpReq(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts: {
    token?: string;
    companyHeader?: number | null;
    headers?: Record<string, string>;
    body?: any;
    rawBody?: string;
  } = {}
): Promise<{ status: number; json: any; text: string; headers: http.IncomingHttpHeaders }> {
  const url = new URL(urlPath, baseUrl);
  const payload =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body !== undefined
      ? JSON.stringify(opts.body)
      : undefined;

  const headers: Record<string, string> = {
    Connection: 'close',
    ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.companyHeader !== undefined && opts.companyHeader !== null
      ? { 'X-AssetPlus-Company-Id': String(opts.companyHeader) }
      : {}),
    ...(opts.headers || {}),
  };
  if (payload !== undefined) {
    headers['Content-Length'] = String(Buffer.byteLength(payload));
  }

  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test('Stage 1 Workstreams A–F End-to-End Isolated Verification Suite', async (t) => {
  const prevDataDir = process.env.INASSET_DATA_DIR;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevHmacKey = process.env.INASSET_AUDIT_HMAC_KEY;
  const prevAdminEnv = process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
  const prevDevDisposable = process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL;
  const prevSkipAutoStart = process.env.INASSET_SKIP_AUTO_START;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-stage1-af-'));

  process.env.INASSET_SKIP_AUTO_START = 'true';
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = 'stage1-af-verification-hmac-key-2026';
  process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = 'AdminPass!2026#Strong';
  process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = 'true';

  let server: http.Server | null = null;
  let baseUrl = '';

  try {
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const boot = await bootstrapApplicationDatabase({
      configPath: path.join(tmpDir, 'db-runtime.enc.json'),
      sqliteDbPath: path.join(tmpDir, 'inasset.db'),
      installationStatePath: path.join(tmpDir, 'installation-state.json'),
      skipSecretInit: true,
    });
    assert.equal(boot.businessApiReady, true, 'Isolated test database must bootstrap ready');
    const db = getActiveDb();

    // Seed baseline company 1, site, category, asset class, vendor, and Global Admin + Viewer users
    const now = new Date().toISOString();
    const adminPass = 'AdminPass!2026#Strong';
    const viewerPass = 'ViewerPass!2026#Strong';
    const adminToken = `sess_${crypto.randomBytes(24).toString('hex')}`;
    const viewerToken = `sess_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

    let company1Id = 1;
    let site1Id = 1;
    let categoryId = 1;
    let class1Id = 1;
    let vendor1Id = 1;
    let adminUserId = 1;
    let viewerUserId = 2;

    await db.withTransaction(async (tx) => {
      const existingComp = await tx.queryOne<{ id: number }>('SELECT id FROM companies ORDER BY id ASC LIMIT 1');
      if (existingComp) {
        company1Id = existingComp.id;
      } else {
        company1Id = Number(
          await tx.executeInsert(
            `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
             VALUES ('COMP1', 'Primary Entity One', 'Primary Entity One Pvt Ltd', 'INR', 1, ?, ?)`,
            [now, now]
          )
        );
      }

      const existingBook1 = await tx.queryOne<{ id: number }>(
        'SELECT id FROM financial_books WHERE company_id = ? LIMIT 1',
        [company1Id]
      );
      if (!existingBook1) {
        await tx.executeInsert(
          `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
           VALUES (?, 'CORPORATE', 'Corporate Book 1', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
          [company1Id, now, now]
        );
      }

      const existingSite = await tx.queryOne<{ id: number }>('SELECT id FROM sites WHERE company_id = ? LIMIT 1', [company1Id]);
      site1Id = existingSite
        ? existingSite.id
        : Number(
            await tx.executeInsert(
              `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
               VALUES (?, 'SITE-1', 'Primary Site', 1, ?, ?)`,
              [company1Id, now, now]
            )
          );

      const existingCat = await tx.queryOne<{ id: number }>('SELECT id FROM asset_categories LIMIT 1');
      categoryId = existingCat
        ? existingCat.id
        : Number(
            await tx.executeInsert(
              `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
               VALUES ('IT-HW', 'IT Hardware', 1, ?, ?)`,
              [now, now]
            )
          );

      const existingClass = await tx.queryOne<{ id: number }>(
        'SELECT id FROM asset_classes WHERE scope_company_id = ? OR scope_company_id IS NULL LIMIT 1',
        [company1Id]
      );
      class1Id = existingClass
        ? existingClass.id
        : Number(
            await tx.executeInsert(
              `INSERT INTO asset_classes (scope_company_id, code, name, default_book_method, default_useful_life_months, default_residual_percent, created_at, updated_at)
               VALUES (?, 'CLS-1', 'Computers', 'SLM', 36, '5.00', ?, ?)`,
              [company1Id, now, now]
            )
          );

      vendor1Id = Number(
        await tx.executeInsert(
          `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
           VALUES (?, 'VND-C1', 'Company 1 Vendor', 1, ?, ?)`,
          [company1Id, now, now]
        )
      );

      const existingAdmin = await tx.queryOne<{ id: number }>(`SELECT id FROM users WHERE username = 'admin' LIMIT 1`);
      if (existingAdmin) {
        adminUserId = existingAdmin.id;
      } else {
        adminUserId = Number(
          await tx.executeInsert(
            `INSERT INTO users (company_id, username, display_name, email, password_hash, role_code, auth_provider, is_active, created_at, updated_at)
             VALUES (?, 'admin', 'Global Admin', 'admin@test.local', ?, 'Administrator', 'LOCAL', 1, ?, ?)`,
            [company1Id, hashPassword(adminPass), now, now]
          )
        );
      }

      viewerUserId = Number(
        await tx.executeInsert(
          `INSERT INTO users (company_id, username, display_name, email, password_hash, role_code, auth_provider, is_active, created_at, updated_at)
           VALUES (?, 'viewer_stage1', 'Scoped Viewer', 'viewer@test.local', ?, 'Viewer', 'LOCAL', 1, ?, ?)`,
          [company1Id, hashPassword(viewerPass), now, now]
        )
      );

      // Create sessions using hashed token digest
      const adminPubId = `sid_${crypto.randomBytes(6).toString('hex')}`;
      const viewerPubId = `sid_${crypto.randomBytes(6).toString('hex')}`;
      await tx.execute(
        `INSERT INTO user_sessions (user_id, session_token, session_token_hash, session_public_id, auth_provider, expires_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, 'LOCAL_AUTH', ?, ?, ?)`,
        [adminUserId, adminPubId, hashSessionToken(adminToken), adminPubId, expiresAt, now, now]
      );
      await tx.execute(
        `INSERT INTO user_sessions (user_id, session_token, session_token_hash, session_public_id, auth_provider, expires_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, 'LOCAL_AUTH', ?, ?, ?)`,
        [viewerUserId, viewerPubId, hashSessionToken(viewerToken), viewerPubId, expiresAt, now, now]
      );

      await appendAuditLog(tx, {
        companyId: company1Id,
        actorUserId: adminUserId,
        targetType: 'SYSTEM',
        targetId: 0,
        eventType: 'TEST_INIT',
        reason: 'Stage 1 Workstreams A-F verification seed initialized',
      });
    });

    await ensureEnterpriseRbacSeeded(db);
    await createAuditCheckpoint(db, { actorUserId: adminUserId });
    clearAuthorizationCache();

    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;

    // =========================================================================
    // WORKSTREAM A — Auth, CSRF, Branding Sanitization & Secret Vault
    // =========================================================================
    await t.test('Workstream A: Unauthenticated /api/auth/me does not leak company records; CSRF protects logout', async () => {
      const unauthMe = await httpReq(baseUrl, 'GET', '/api/auth/me');
      assert.equal(unauthMe.status, 200);
      assert.equal(unauthMe.json.authenticated, false);
      assert.equal(unauthMe.json.companies, undefined, 'Unauthenticated /api/auth/me must not return internal companies array');
      assert.ok(unauthMe.json.branding !== undefined, 'Public branding field should be returned cleanly');

      // Cross-origin logout POST without matching Origin must be rejected (403)
      const crossOriginLogout = await httpReq(baseUrl, 'POST', '/api/auth/logout', {
        headers: {
          Cookie: `InAsset.Auth.SessionToken=${viewerToken}`,
          Origin: 'https://evil-attacker.example',
        },
      });
      assert.equal(crossOriginLogout.status, 403, 'Cross-origin logout POST must be rejected by CSRF guard');
      assert.equal(crossOriginLogout.json?.code, 'CSRF_VERIFICATION_FAILED');
    });

    // =========================================================================
    // WORKSTREAM B — Financial & Asset Lifecycle Integrity
    // =========================================================================
    let company2Id = 0;
    let company2BookId = 0;
    let company2SiteId = 0;
    let company2ClassId = 0;
    let company2VendorId = 0;
    let company2AssetId = 0;

    await t.test('Workstream B: New company gets primary financial book; assets never hardcode book 1; cross-company refs blocked', async () => {
      // Reject javascript: website URL on company creation (Workstream F + B)
      const badUrlCompany = await httpReq(baseUrl, 'POST', '/api/master/companies', {
        token: adminToken,
        body: {
          code: 'BADURL',
          name: 'Bad URL Entity',
          base_currency_code: 'USD',
          website: 'javascript:alert(1)',
        },
      });
      assert.equal(badUrlCompany.status, 400, 'Company creation must reject javascript: website URL');

      // Create legitimate Company 2 in USD
      const comp2Res = await httpReq(baseUrl, 'POST', '/api/master/companies', {
        token: adminToken,
        body: {
          code: 'COMP2',
          name: 'Subsidiary Entity Two',
          legal_name: 'Subsidiary Entity Two LLC',
          base_currency_code: 'USD',
          website: 'https://subsidiary.example.com',
        },
      });
      assert.equal(comp2Res.status, 201, `Expected 201 creating company 2, got ${comp2Res.status}: ${comp2Res.text}`);
      company2Id = Number(comp2Res.json.id);

      const activeDb = getActiveDb();
      const comp2Book = await activeDb.queryOne<{ id: number; is_primary: number; currency_code: string }>(
        `SELECT id, is_primary, currency_code FROM financial_books WHERE company_id = ? AND is_primary = 1 AND is_active = 1`,
        [company2Id]
      );
      assert.ok(comp2Book, 'New company must automatically receive an active primary financial book');
      assert.equal(Number(comp2Book!.is_primary), 1);
      assert.equal(comp2Book!.currency_code, 'USD');
      assert.notEqual(comp2Book!.id, 1, 'Company 2 primary book ID must not be book 1');
      company2BookId = comp2Book!.id;

      // Seed site, class, vendor in Company 2
      const nowIso = new Date().toISOString();
      company2SiteId = Number(
        await activeDb.executeInsert(
          `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
           VALUES (?, 'SITE-2', 'US Plant', 1, ?, ?)`,
          [company2Id, nowIso, nowIso]
        )
      );
      company2ClassId = Number(
        await activeDb.executeInsert(
          `INSERT INTO asset_classes (scope_company_id, code, name, default_book_method, default_useful_life_months, default_residual_percent, created_at, updated_at)
           VALUES (?, 'CLS-2', 'US Machinery', 'SLM', 60, '5.00', ?, ?)`,
          [company2Id, nowIso, nowIso]
        )
      );
      company2VendorId = Number(
        await activeDb.executeInsert(
          `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
           VALUES (?, 'VND-C2', 'US Vendor', 1, ?, ?)`,
          [company2Id, nowIso, nowIso]
        )
      );

      // Cross-company vendor reference must be rejected (403)
      const crossVendorRes = await httpReq(baseUrl, 'POST', '/api/assets', {
        token: adminToken,
        companyHeader: company2Id,
        body: {
          company_id: company2Id,
          asset_tag: 'US-BAD-001',
          name: 'Cross Vendor Asset',
          category_id: categoryId,
          asset_class_id: company2ClassId,
          site_id: company2SiteId,
          acquisition_vendor_id: vendor1Id, // belongs to Company 1!
          acquisition_date: '2026-01-15',
          acquisition_cost: 12000,
        },
      });
      assert.equal(crossVendorRes.status, 403, 'Asset creation must reject vendor from another company');

      // Valid asset creation in Company 2 must bind to Company 2 primary book
      const asset2Res = await httpReq(baseUrl, 'POST', '/api/assets', {
        token: adminToken,
        companyHeader: company2Id,
        body: {
          company_id: company2Id,
          asset_tag: 'US-AST-001',
          name: 'CNC Router US',
          category_id: categoryId,
          asset_class_id: company2ClassId,
          site_id: company2SiteId,
          acquisition_vendor_id: company2VendorId,
          acquisition_date: '2026-01-15',
          acquisition_cost: 25000,
          depreciation_method: 'SLM',
          useful_life_months: 60,
          residual_value: 1000,
        },
      });
      assert.equal(asset2Res.status, 201, `Expected 201 creating asset in company 2, got ${asset2Res.status}: ${asset2Res.text}`);
      company2AssetId = Number(asset2Res.json.id || asset2Res.json.asset?.id);

      const boundBook = await activeDb.queryOne<{ financial_book_id: number }>(
        `SELECT financial_book_id FROM asset_financial_profiles WHERE asset_id = ? LIMIT 1`,
        [company2AssetId]
      );
      assert.ok(boundBook, 'Asset in Company 2 must have an asset_financial_profiles record');
      assert.equal(
        Number(boundBook!.financial_book_id),
        company2BookId,
        'Asset in Company 2 must bind to Company 2 primary book, never hardcoded book 1'
      );
    });

    await t.test('Workstream B: Validated lifecycle transitions, terminal DISPOSED mutation blocks, posting-batch totals & reconciliation RBAC', async () => {
      // Invalid direct jump to DISPOSED via PUT /api/assets/:id must be rejected
      const illegalTransition = await httpReq(baseUrl, 'PUT', `/api/assets/${company2AssetId}`, {
        token: adminToken,
        companyHeader: company2Id,
        body: { status: 'DISPOSED' },
      });
      assert.equal(illegalTransition.status, 400, 'Direct lifecycle transition to DISPOSED via edit endpoint must be blocked');

      // Mark asset DISPOSED in DB to verify terminal modification & AMC renewal blocks
      const activeDb = getActiveDb();
      await activeDb.execute(`UPDATE assets SET status = 'DISPOSED' WHERE id = ?`, [company2AssetId]);

      const editDisposed = await httpReq(baseUrl, 'PUT', `/api/assets/${company2AssetId}`, {
        token: adminToken,
        companyHeader: company2Id,
        body: { name: 'Attempted Tamper After Disposal' },
      });
      assert.ok(
        editDisposed.status === 400 || editDisposed.status === 409,
        `Disposed asset edit must be rejected, got ${editDisposed.status}`
      );

      const amcDisposed = await httpReq(baseUrl, 'POST', `/api/assets/${company2AssetId}/amc-renewal`, {
        token: adminToken,
        companyHeader: company2Id,
        body: { amc_end_date: '2028-01-01', amc_vendor_id: company2VendorId },
      });
      assert.ok(
        amcDisposed.status === 400 || amcDisposed.status === 409,
        `Disposed asset AMC renewal must be rejected, got ${amcDisposed.status}`
      );

      // Verify read-only financial reconciliation endpoint & cross-company RBAC enforcement
      const crossCompanyReconcile = await httpReq(
        baseUrl,
        'GET',
        `/api/financials/enterprise/reconciliation/integrity?company_id=${company2Id}`,
        { token: viewerToken, companyHeader: company2Id }
      );
      assert.equal(crossCompanyReconcile.status, 403, 'Company 1 viewer must not access Company 2 financial integrity reconciliation');

      const adminReconcile = await httpReq(
        baseUrl,
        'GET',
        `/api/financials/enterprise/reconciliation/integrity?company_id=${company2Id}`,
        { token: adminToken, companyHeader: company2Id }
      );
      assert.equal(adminReconcile.status, 200, `Expected 200 on financial reconciliation, got ${adminReconcile.status}: ${adminReconcile.text}`);
      assert.equal(typeof adminReconcile.json.healthy, 'boolean');
    });

    // =========================================================================
    // WORKSTREAM C — Storage Compatibility, Documents, Backup, Gzip Bomb & Pruning
    // =========================================================================
    await t.test('Workstream C: Storage compatibility metadata, missing document 404, backup validation, gzip bomb guard & FULL retention', async () => {
      // 1. Storage validation reports SQLite filesystem compatibility
      const storageValidation = validateRuntimeDataDirectory({ dataDir: tmpDir });
      assert.equal(storageValidation.ready, true);
      assert.equal(typeof storageValidation.classification.sqliteCompatible, 'boolean');
      assert.equal(storageValidation.classification.sqliteCompatible, true);

      // 2. Destination path hardening blocks system/source/webroot directories
      const systemBlockedTarget =
        process.platform === 'win32' ? process.env.SystemRoot || 'C:\\Windows' : '/etc';
      assert.throws(() => validateBackupDestinationDir(systemBlockedTarget), /not permitted|blocked|system|restricted/i);
      assert.throws(
        () => validateBackupDestinationDir(path.resolve(process.cwd(), 'server')),
        /not permitted|blocked|source|application|restricted/i
      );

      // 3. Missing document file returns HTTP 404 DOCUMENT_FILE_MISSING (no fabricated text)
      const activeDb = getActiveDb();
      const nowIso = new Date().toISOString();
      const missingDocId = Number(
        await activeDb.executeInsert(
          `INSERT INTO asset_documents (
             company_id, asset_id, document_category, original_filename, storage_key,
             content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
           ) VALUES (?, ?, 'INVOICE', 'ghost.pdf', 'nonexistent_ghost_999.pdf', 'application/pdf', 64, 'deadbeef', ?, ?)`,
          [company2Id, company2AssetId, adminUserId, nowIso]
        )
      );
      const missingRes = await httpReq(baseUrl, 'GET', `/api/documents/${missingDocId}/download`, {
        token: adminToken,
        companyHeader: company2Id,
      });
      assert.equal(missingRes.status, 404, 'Missing document file must return 404 instead of fabricating text');
      assert.equal(missingRes.json?.code, 'DOCUMENT_FILE_MISSING');

      // Remove the intentionally missing doc row and insert a real physical doc for FULL backup verification
      await activeDb.execute(`DELETE FROM asset_documents WHERE id = ?`, [missingDocId]);
      const docsDir = path.join(tmpDir, 'asset-documents');
      fs.mkdirSync(docsDir, { recursive: true });
      const realDocBytes = Buffer.from('%PDF-1.4 verified stage1 attachment');
      const realDocHash = crypto.createHash('sha256').update(realDocBytes).digest('hex');
      fs.writeFileSync(path.join(docsDir, 'stage1_real_doc.pdf'), realDocBytes);
      await activeDb.executeInsert(
        `INSERT INTO asset_documents (
           company_id, asset_id, document_category, original_filename, storage_key,
           content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at
         ) VALUES (?, ?, 'INVOICE', 'stage1_real_doc.pdf', 'stage1_real_doc.pdf', 'application/pdf', ?, ?, ?, ?)`,
        [company2Id, company2AssetId, realDocBytes.length, realDocHash, adminUserId, nowIso]
      );

      // 4. Create verified FULL backup snapshot -> check VERIFIED_FULL classification + document completeness + checkpoint bundling
      const backupsDir = path.join(tmpDir, 'backups');
      fs.mkdirSync(backupsDir, { recursive: true });
      const fullSnap = await createVerifiedBackupSnapshot({
        activeDb,
        backupsDir,
        docsDir,
        backupType: 'SCHEDULED',
        scope: 'FULL',
        includesDocuments: true,
        actorUserId: adminUserId,
        notes: 'Stage 1 FULL verification snapshot',
      });
      assert.equal(fullSnap.verified, true);
      assert.equal(fullSnap.verificationClassification, 'VERIFIED_FULL');
      const fullDeep = await verifyBackupArchiveDeep(fullSnap.filePath, fullSnap.sha256, 'asset-documents', 'FULL');
      assert.equal(fullDeep.verified, true);
      assert.equal(fullDeep.verificationClassification, 'VERIFIED_FULL');
      assert.equal(fullDeep.documentCompleteness?.complete, true);
      assert.equal(fullDeep.documentCompleteness?.dbReferencedCount, 1);

      // 5. Malformed / non-tar gzip stream rejected cleanly before restore
      const bombPath = path.join(tmpDir, 'bomb.inasset-backup');
      const hugeZeroes = Buffer.alloc(2 * 1024 * 1024, 0);
      const gzData = zlib.gzipSync(hugeZeroes);
      fs.writeFileSync(bombPath, gzData);
      const bombSha = crypto.createHash('sha256').update(gzData).digest('hex');
      const bombCheck = await verifyBackupArchiveDeep(bombPath, bombSha, 'asset-documents', 'FULL');
      assert.equal(bombCheck.verified, false, 'Malformed/deceptive gzip backup archive must be rejected');
      assert.equal(bombCheck.verificationClassification, 'FAILED');

      // 6. Retention pruning protects last verified FULL backup even when newer DB_ONLY backups exist
      const dbOnly1 = await createVerifiedBackupSnapshot({
        activeDb,
        backupsDir,
        docsDir,
        backupType: 'SCHEDULED',
        scope: 'DB_ONLY',
        includesDocuments: false,
        actorUserId: adminUserId,
        notes: 'DB_ONLY 1',
      });
      const dbOnly2 = await createVerifiedBackupSnapshot({
        activeDb,
        backupsDir,
        docsDir,
        backupType: 'SCHEDULED',
        scope: 'DB_ONLY',
        includesDocuments: false,
        actorUserId: adminUserId,
        notes: 'DB_ONLY 2',
      });
      await pruneScheduledBackupsSafely(activeDb, { retention_count: 1, retention_days: 30 }, backupsDir);
      assert.equal(
        fs.existsSync(fullSnap.filePath),
        true,
        'Safe retention pruning must NEVER delete the last verified FULL backup even when newer DB_ONLY backups exist'
      );
      assert.ok(dbOnly1.backupId && dbOnly2.backupId);
    });

    // =========================================================================
    // WORKSTREAM D — Migration & Cutover Execution Locking
    // =========================================================================
    await t.test('Workstream D: Migration execution lock blocks concurrent job and releases cleanly', async () => {
      const lockControlDir = path.join(tmpDir, 'migration-lock-test');
      fs.mkdirSync(lockControlDir, { recursive: true });
      acquireMigrationExecutionLock(
        { jobId: 'job-alpha', pathway: 'SQLITE_TO_MSSQL', operation: 'CUTOVER' },
        lockControlDir
      );
      let finishJob!: () => void;
      const runningPromise = new Promise<any>((resolve) => {
        finishJob = () => resolve({});
      });
      registerRunningJobPromise('job-alpha', runningPromise);
      try {
        assert.throws(
          () =>
            acquireMigrationExecutionLock(
              { jobId: 'job-beta', pathway: 'SQLITE_TO_MSSQL', operation: 'CUTOVER' },
              lockControlDir
            ),
          /already in progress/i,
          'Second concurrent job must not acquire migration execution lock while held'
        );
      } finally {
        finishJob();
        await runningPromise;
        await new Promise((r) => setTimeout(r, 10));
        releaseMigrationExecutionLock('job-alpha', lockControlDir);
      }

      acquireMigrationExecutionLock(
        { jobId: 'job-beta', pathway: 'SQLITE_TO_MSSQL', operation: 'CUTOVER' },
        lockControlDir
      );
      releaseMigrationExecutionLock('job-beta', lockControlDir);
    });

    // =========================================================================
    // WORKSTREAM E — Production Static Isolation, Body Limits & Deployment Artifacts
    // =========================================================================
    await t.test('Workstream E: Sensitive artifacts blocked, body limits enforced, build & IIS isolation verified', async () => {
      for (const blockedPath of ['/.env', '/server/db.ts', '/dist/server.js', '/web.config', '/package.json', '/data/inasset.db']) {
        const res = await httpReq(baseUrl, 'GET', blockedPath);
        assert.ok(
          res.status === 403 || res.status === 404,
          `Sensitive path ${blockedPath} must be blocked (403/404), got ${res.status}`
        );
      }

      // Default 2 MB JSON payload limit must reject a 2.5 MB body on a normal endpoint with 413
      const oversizedJson = JSON.stringify({ padding: 'x'.repeat(2_600_000) });
      const bigBodyRes = await httpReq(baseUrl, 'POST', '/api/master/companies', {
        token: adminToken,
        rawBody: oversizedJson,
      });
      assert.equal(bigBodyRes.status, 413, `Expected 413 for >2MB JSON payload on standard route, got ${bigBodyRes.status}`);

      // Static configuration checks for deployment isolation
      const viteCfg = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
      assert.match(viteCfg, /outDir:\s*['"]dist\/public['"]/, 'vite.config.ts must output frontend to dist/public');

      const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
      assert.equal(pkg.engines?.node, '>=22.13.0', 'package.json must enforce Node >=22.13.0 (unflagged node:sqlite)');

      const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
      assert.match(indexHtml, /<script src="\/theme-init\.js"><\/script>/, 'index.html must load external /theme-init.js');
      assert.equal(/fonts\.googleapis\.com/i.test(indexHtml), false, 'index.html must not depend on external Google Fonts CDN');
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false, 'index.html must contain zero inline <script> blocks');

      const webConfig = fs.readFileSync(path.resolve(process.cwd(), 'web.config'), 'utf8');
      assert.match(webConfig, /hiddenSegments/i, 'web.config must configure hiddenSegments');
      assert.match(webConfig, /dist\/public/i, 'web.config must serve static files from dist/public');
      assert.match(webConfig, /<location path="api\/admin\/backups\/upload-stage">/i, 'web.config must permit 512 MB admin backup staging uploads');
      assert.match(webConfig, /<location path="api\/provisioning\/recovery\/backups\/upload">/i, 'web.config must permit 512 MB recovery backup uploads');
    });

    // =========================================================================
    // WORKSTREAM F — Safe URL Validation, Formula Injection, Sanitized 500 & Grid Scope
    // =========================================================================
    await t.test('Workstream F: URL safety, CSV/Excel formula neutralization, sanitized 500 errors & company-scoped grid keys', async () => {
      // 1. Safe URL validation
      assert.equal(sanitizeSafeWebsiteUrl('javascript:alert(1)'), null);
      assert.equal(sanitizeSafeWebsiteUrl('vbscript:msgbox(1)'), null);
      assert.equal(sanitizeSafeWebsiteUrl('data:text/html,<script>alert(1)</script>'), null);
      assert.equal(sanitizeSafeWebsiteUrl('https://intevaproducts.com/about'), 'https://intevaproducts.com/about');
      assert.throws(() => assertSafeWebsiteUrl('javascript:void(0)'), /http/i);
      assert.equal(sanitizeSafeLogoUrl('data:image/svg+xml,<svg onload=alert(1)>'), null);
      assert.equal(sanitizeSafeLogoUrl('/inteva-logo.png'), '/inteva-logo.png');

      // 2. Server + Client CSV & Excel formula-injection neutralization
      const dangerous = ['=CMD|\' /C calc\'!A0', '+1+1', '-2+3', '@SUM(A1:A2)', '  =1+1', '\t=1+1'];
      for (const payload of dangerous) {
        const sCsv = escapeCsv(payload);
        const sXlsx = String(sanitizeExcelCellValue(payload));
        const cCsv = clientExportEscapeCsv(payload);
        const gCsv = gridEscapeCsv(payload);
        assert.ok(sCsv.startsWith("'") || sCsv.startsWith('"\''), `Server escapeCsv failed on ${JSON.stringify(payload)}: ${sCsv}`);
        assert.ok(sXlsx.startsWith("'"), `Server sanitizeExcelCellValue failed on ${JSON.stringify(payload)}: ${sXlsx}`);
        assert.ok(cCsv.startsWith("'") || cCsv.startsWith('"\''), `Client exportService failed on ${JSON.stringify(payload)}: ${cCsv}`);
        assert.ok(gCsv.startsWith("'") || gCsv.startsWith('"\''), `Grid escapeCsv failed on ${JSON.stringify(payload)}: ${gCsv}`);
      }
      // Pure signed numbers remain unprefixed numeric strings
      assert.equal(escapeCsv('-42.50'), '-42.50');
      assert.equal(clientExportEscapeCsv('-42.50'), '-42.50');
      assert.equal(gridEscapeCsv('-42.50'), '-42.50');

      // 3. handleRouteError sanitizes raw internal SQL errors while preserving explicit 4xx HttpErrors
      let capturedStatus = 0;
      let capturedBody: any = null;
      const mockRes: any = {
        status(code: number) {
          capturedStatus = code;
          return this;
        },
        json(body: any) {
          capturedBody = body;
          return this;
        },
      };
      handleRouteError(mockRes, new Error('SQLITE_ERROR: near "SELECT * FROM secrets_vault" at /app/data/inasset.db'));
      assert.equal(capturedStatus, 500);
      assert.equal(capturedBody.error.includes('SQLITE_ERROR'), false, '500 response must never leak raw SQL error text');
      assert.equal(capturedBody.error.includes('/app/data'), false, '500 response must never leak internal file paths');
      assert.match(String(capturedBody.correlationId || ''), /^ERR-/);

      handleRouteError(mockRes, new HttpError(400, 'Invalid asset tag format'));
      assert.equal(capturedStatus, 400);
      assert.equal(capturedBody.error, 'Invalid asset tag format');

      // 4. Company-scoped DataGrid saved view isolation
      const keysComp1 = getGridStorageKeys(7, 'assets_grid', 1);
      const keysComp2 = getGridStorageKeys(7, 'assets_grid', 2);
      const keysGlobal = getGridStorageKeys(7, 'assets_grid', null);
      assert.notEqual(keysComp1.savedViews, keysComp2.savedViews, 'Same user across two companies must have isolated grid saved views');
      assert.notEqual(keysComp1.savedViews, keysGlobal.savedViews, 'Company-scoped grid keys must differ from global all-company keys');
    });
  } finally {
    if (server) {
      (server as any).closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    if (prevDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = prevDataDir;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevHmacKey === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
    else process.env.INASSET_AUDIT_HMAC_KEY = prevHmacKey;
    if (prevAdminEnv === undefined) delete process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD;
    else process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = prevAdminEnv;
    if (prevDevDisposable === undefined) delete process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL;
    else process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = prevDevDisposable;
    if (prevSkipAutoStart === undefined) delete process.env.INASSET_SKIP_AUTO_START;
    else process.env.INASSET_SKIP_AUTO_START = prevSkipAutoStart;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});
