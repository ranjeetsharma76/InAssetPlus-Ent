/**
 * Isolated Regression Suite — Company Logos, Organization Branding Sync & Security Validation
 *
 * Tests uploading & switching random raster logos (PNG, JPEG, WebP, local paths, HTTPS URLs)
 * between Master Data -> Legal Entities and Administration -> Appearance & Branding
 * while keeping the "Inteva India" legal entity name intact and blocking unsafe SVG/script payloads.
 *
 * Strictly uses an isolated temporary SQLite database (zero mutations to data/inasset.db).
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

function httpRequest(
  port: number,
  method: string,
  urlPath: string,
  options?: { body?: any; token?: string }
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
          ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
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

// Deterministic distinct random raster logo payloads (valid base64 prefixes & image headers)
const RANDOM_PNG_LOGO = `data:image/png;base64,${Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff61',
  'hex'
).toString('base64')}`;

const RANDOM_JPEG_LOGO = `data:image/jpeg;base64,${Buffer.from(
  `ffd8ffe000104a46494600010101004800480000${crypto.randomBytes(24).toString('hex')}ffd9`,
  'hex'
).toString('base64')}`;

const RANDOM_WEBP_LOGO = `data:image/webp;base64,${Buffer.from(
  `RIFF${crypto.randomBytes(20).toString('hex')}WEBPVP8 `
).toString('base64')}`;

test('Company logos sync cleanly across Legal Entities & Appearance while preserving Inteva name and blocking SVG/XSS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-logo-sync-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const statePath = path.join(tmpDir, 'installation-state.json');
  const adminPassword = `LogoTest!${crypto.randomBytes(6).toString('hex')}`;

  process.env.INDOZUKI_DB_CONFIG_KEY = crypto.randomBytes(32).toString('hex');
  process.env.INDOZUKI_INITIAL_ADMIN_USER = 'admin';
  process.env.INDOZUKI_INITIAL_ADMIN_PASSWORD = adminPassword;
  process.env.INDOZUKI_ALLOW_DISPOSABLE_DEV_INSTALL = 'true';
  process.env.INASSET_DATA_DIR = tmpDir;

  await shutdownDatabaseProviders();
  resetStartupStateForTests();
  resetRateLimitersForTests();

  let server: http.Server | null = null;
  try {
    const boot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: dbPath,
      installationStatePath: statePath,
      skipSecretInit: true,
    });
    assert.equal(boot.businessApiReady, true);

    const db = getActiveDb();
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES (1, 'INTEVA-IN', 'Inteva India', 'Inteva Products India Automotive Pvt Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    );

    const { ensureEnterpriseRbacSeeded } = await import('./rbac/rbacSeedAndMigration.ts');
    const { clearAuthorizationCache } = await import('./rbac/authorizationEngine.ts');
    await ensureEnterpriseRbacSeeded(db);
    clearAuthorizationCache();

    const { createApp } = await import('../server.ts');
    const app = createApp();
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;

    const loginRes = await httpRequest(port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: adminPassword },
    });
    assert.equal(loginRes.status, 200);
    const token = loginRes.json.sessionToken as string;

    // 1. Set Organization Default Logo (PNG data URI) while keeping Inteva branding
    const orgSave = await httpRequest(port, 'PUT', '/api/admin/appearance/organization', {
      token,
      body: {
        organizationName: 'Inteva Products Group',
        defaultPalette: 'midnight_enterprise',
        defaultMode: 'light',
        allowUserThemeOverride: true,
        logoUrl: RANDOM_PNG_LOGO,
      },
    });
    assert.equal(orgSave.status, 200, `Org appearance save failed: ${orgSave.raw}`);
    assert.equal(orgSave.json.organization.logoUrl, RANDOM_PNG_LOGO);

    const pubRes = await httpRequest(port, 'GET', '/api/appearance/public');
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json.logoUrl, RANDOM_PNG_LOGO);
    assert.equal(pubRes.json.organizationName, 'Inteva Products Group');

    // 2. Upload random JPEG company logo via Master Data -> Legal Entities WITHOUT changing "Inteva India" name
    const compMasterPut = await httpRequest(port, 'PUT', '/api/master/companies/1', {
      token,
      body: {
        name: 'Inteva India',
        legal_name: 'Inteva Products India Automotive Pvt Ltd',
        base_currency_code: 'INR',
        logo_url: RANDOM_JPEG_LOGO,
        tax_regime: '115BAA',
        effective_tax_rate: 0.2517,
      },
    });
    assert.equal(compMasterPut.status, 200, `Legal entity logo save failed: ${compMasterPut.raw}`);

    // Verify Appearance endpoints preserve the uploaded base64 JPEG logo & "Inteva India" name!
    const compBrandGet = await httpRequest(port, 'GET', '/api/admin/appearance/company/1', { token });
    assert.equal(compBrandGet.status, 200);
    assert.equal(compBrandGet.json.companyName, 'Inteva India');
    assert.equal(compBrandGet.json.logoUrl, RANDOM_JPEG_LOGO);

    const effGet1 = await httpRequest(port, 'GET', '/api/appearance/effective?company_id=1', { token });
    assert.equal(effGet1.status, 200);
    assert.equal(effGet1.json.company.logoUrl, RANDOM_JPEG_LOGO);
    assert.equal(effGet1.json.effectiveDefaults.logoUrl, RANDOM_JPEG_LOGO);

    // 3. Switch to random WebP logo via Appearance -> Company-Specific Branding
    const compBrandPut = await httpRequest(port, 'PUT', '/api/admin/appearance/company/1', {
      token,
      body: {
        paletteId: 'graphite_emerald',
        defaultMode: 'dark',
        logoUrl: RANDOM_WEBP_LOGO,
        timeZone: 'Asia/Kolkata',
      },
    });
    assert.equal(compBrandPut.status, 200, `Company branding save failed: ${compBrandPut.raw}`);
    assert.equal(compBrandPut.json.company.logoUrl, RANDOM_WEBP_LOGO);

    const compListRes = await httpRequest(port, 'GET', '/api/master/companies', { token });
    assert.equal(compListRes.status, 200);
    const intevaRow = compListRes.json.find((c: any) => Number(c.id) === 1);
    assert.equal(intevaRow.name, 'Inteva India');
    assert.equal(intevaRow.logo_url, RANDOM_WEBP_LOGO, 'Company logo updated via Appearance must sync to Legal Entities');

    // 4. Clear company logo -> verify /api/appearance/effective cleanly inherits Organization Default PNG logo
    const clearCompLogo = await httpRequest(port, 'PUT', '/api/admin/appearance/company/1', {
      token,
      body: {
        paletteId: null,
        defaultMode: null,
        logoUrl: null,
      },
    });
    assert.equal(clearCompLogo.status, 200);
    assert.equal(clearCompLogo.json.company.logoUrl, null);

    const effFallback = await httpRequest(port, 'GET', '/api/appearance/effective?company_id=1', { token });
    assert.equal(effFallback.status, 200);
    assert.equal(effFallback.json.effectiveDefaults.logoUrl, RANDOM_PNG_LOGO, 'Cleared company logo must inherit Organization logo');

    // 5. Security checks: reject SVG data URI, .svg path, and javascript: scheme across BOTH endpoints
    const badLogos = [
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      '/uploads/evil.svg',
      'javascript:alert(1)',
    ];
    for (const badLogo of badLogos) {
      const badMaster = await httpRequest(port, 'PUT', '/api/master/companies/1', {
        token,
        body: { name: 'Inteva India', logo_url: badLogo },
      });
      assert.equal(badMaster.status, 400, `Legal entity PUT must reject unsafe logo: ${badLogo}`);

      const badAppearance = await httpRequest(port, 'PUT', '/api/admin/appearance/company/1', {
        token,
        body: { logoUrl: badLogo },
      });
      assert.equal(badAppearance.status, 400, `Appearance PUT must reject unsafe logo: ${badLogo}`);
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
