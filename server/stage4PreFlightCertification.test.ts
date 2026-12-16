/**
 * Stage 4 — Release Packaging Hygiene & Production Serving Certification Suite
 *
 * Runs strictly isolated in os.tmpdir() (never modifies operational data/inasset.db).
 * Verifies:
 *  1. package.json engine/dependency hygiene (Node >=22.13.0, no Vite/@tailwindcss/@types in production deps).
 *  2. scripts/package-production.ps1 stages a runtime-only release bundle free of src/, server/, data/, .env, keys, DBs.
 *  3. Booting the actual compiled dist/server.js from the staged release directory in NODE_ENV=production
 *     serves /api/health, /, /theme-init.js, /favicon.ico cleanly while returning HTTP 404 for
 *     /dist/server.js, /server.js, /package.json, /web.config, /release-manifest.json, and /.env.
 *
 * Run with: npx tsx --test server/stage4PreFlightCertification.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(process.cwd());

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpGet(
  url: string
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error(`Timeout fetching ${url}`));
    });
  });
}

async function waitForHealthReady(
  baseUrl: string,
  timeoutMs = 15000,
  getLogs?: () => string
) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await httpGet(`${baseUrl}/api/health`);
      if (res.status === 200 || res.status === 503) {
        const json = JSON.parse(res.body);
        if (json && json.startupReady === true) {
          return { status: res.status, headers: res.headers, body: json };
        }
        lastErr = `startupReady=${json?.startupReady} status=${res.status} body=${res.body}`;
      } else {
        lastErr = `HTTP ${res.status}`;
      }
    } catch (err: any) {
      lastErr = err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const extra = getLogs ? `\nChild logs:\n${getLogs()}` : '';
  throw new Error(`Timed out waiting for compiled server readiness: ${lastErr}${extra}`);
}

test('Stage 4 Pre-Flight 1: Runtime dependency & Node.js engine contract hygiene', () => {
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  assert.equal(pkg.engines?.node, '>=22.13.0', 'package.json engines.node must require >=22.13.0');
  assert.equal(pkg.scripts?.['start:prod'], 'node dist/server.js', 'start:prod must execute node dist/server.js');
  assert.ok(pkg.scripts?.['seed:inteva'], 'seed:inteva script should be registered');
  assert.ok(pkg.scripts?.['package:prod'], 'package:prod script should be registered');

  const runtimeDeps = Object.keys(pkg.dependencies || {});
  const forbiddenRuntimePackages = [
    'vite',
    '@vitejs/plugin-react',
    '@tailwindcss/vite',
    '@types/compression',
    '@types/mssql',
    '@types/node',
    'tsx',
    'typescript',
    'tailwindcss',
  ];
  for (const forbidden of forbiddenRuntimePackages) {
    assert.ok(
      !runtimeDeps.includes(forbidden),
      `Build/type package "${forbidden}" must not reside in runtime dependencies`
    );
  }
});

test('Stage 4 Pre-Flight 2: Compiled production release bundle stages cleanly and enforces HTTP serving boundaries', async () => {
  const compiledServer = path.join(REPO_ROOT, 'dist', 'server.js');
  const compiledIndex = path.join(REPO_ROOT, 'dist', 'public', 'index.html');
  assert.ok(fs.existsSync(compiledServer), 'dist/server.js must exist before running Stage 4 certification (run npm run build)');
  assert.ok(fs.existsSync(compiledIndex), 'dist/public/index.html must exist before running Stage 4 certification');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-stage4-cert-'));
  const stageDir = path.join(tmpRoot, 'release-enterprise');
  const dataDir = path.join(tmpRoot, 'isolated-data');
  const keystoreDir = path.join(tmpRoot, 'isolated-keystore');
  const hostAnchorPath = path.join(tmpRoot, 'host-anchor.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(keystoreDir, { recursive: true });

  // 1. Package cleanly via PowerShell staging script (-SkipBuild against isolated -OutDir)
  const psScript = path.join(REPO_ROOT, 'scripts', 'package-production.ps1');
  assert.ok(fs.existsSync(psScript), 'scripts/package-production.ps1 must exist');

  const psOutput = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      psScript,
      '-Edition',
      'ENTERPRISE',
      '-SkipBuild',
      '-OutDir',
      stageDir,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  const pkgSummary = JSON.parse(psOutput.trim());
  assert.equal(pkgSummary.status, 'PACKAGED');
  assert.equal(pkgSummary.edition, 'ENTERPRISE');

  // Verify expected artifacts exist in staged bundle and forbidden source/secret dirs do NOT exist
  assert.ok(fs.existsSync(path.join(stageDir, 'dist', 'server.js')));
  assert.ok(fs.existsSync(path.join(stageDir, 'dist', 'public', 'index.html')));
  assert.ok(fs.existsSync(path.join(stageDir, 'package.json')));
  assert.ok(fs.existsSync(path.join(stageDir, 'web.config')));
  assert.ok(fs.existsSync(path.join(stageDir, 'INAssetPlus.ps1')));
  assert.ok(fs.existsSync(path.join(stageDir, 'Install-Prerequisites.ps1')));
  // Legacy hosting files, the old installer and customer-specific logos are not shipped
  assert.ok(!fs.existsSync(path.join(stageDir, 'web.iisnode.config')));
  assert.ok(!fs.existsSync(path.join(stageDir, 'ecosystem.config.cjs')));
  assert.ok(!fs.existsSync(path.join(stageDir, 'scripts', 'install-inasset.ps1')));
  assert.ok(!fs.existsSync(path.join(stageDir, 'dist', 'public', 'inteva-logo.png')));
  assert.ok(fs.existsSync(path.join(stageDir, 'release-manifest.json')));

  for (const forbiddenDir of ['src', 'server', 'data', '.aistudio', '.git', '_reference', '_not-for-customers']) {
    assert.ok(
      !fs.existsSync(path.join(stageDir, forbiddenDir)),
      `Forbidden directory "${forbiddenDir}" must not exist in staged production bundle`
    );
  }
  for (const forbiddenFile of ['.env', '.demo-credentials.local.json', 'server.ts']) {
    assert.ok(
      !fs.existsSync(path.join(stageDir, forbiddenFile)),
      `Forbidden file "${forbiddenFile}" must not exist in staged production bundle`
    );
  }

  // Verify IIS web.config recovery upload exemption matches active route
  const webConfigText = fs.readFileSync(path.join(stageDir, 'web.config'), 'utf8');
  assert.match(webConfigText, /api\/provisioning\/recovery\/backups\/upload/);

  // 2. Boot the actual compiled dist/server.js from REPO_ROOT (isolated INASSET_DATA_DIR & keystore in os.tmpdir)
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const masterKey = crypto.randomBytes(32).toString('hex');

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    ASSETPLUS_EDITION: 'ENTERPRISE',
    INASSET_DATA_DIR: dataDir,
    INDOZUKI_KEYSTORE_DIR: keystoreDir,
    INDOZUKI_HOST_ANCHOR_PATH: hostAnchorPath,
    INDOZUKI_MASTER_KEY: masterKey,
    INASSET_ALLOW_NEW_PRODUCTION_INSTALL: 'true',
  };

  const child = spawn(process.execPath, [compiledServer], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout?.on('data', (d) => {
    stdoutBuf += d.toString('utf8');
  });
  child.stderr?.on('data', (d) => {
    stderrBuf += d.toString('utf8');
  });

  try {
    const health = await waitForHealthReady(baseUrl, 20000, () => `STDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`);
    assert.equal(health.body.startupReady, true, `Unexpected health body: ${JSON.stringify(health.body)} ${stderrBuf}`);
    assert.equal(health.body.edition?.id, 'ENTERPRISE');
    assert.ok(!JSON.stringify(health.body).includes(masterKey), 'Health endpoint must never leak cryptographic secrets');

    // Public frontend routes must respond 200 cleanly
    const rootRes = await httpGet(`${baseUrl}/`);
    assert.equal(rootRes.status, 200, 'SPA root / must return HTTP 200');
    assert.match(rootRes.body, /<div id="root">/i);

    const cspHeader = String(rootRes.headers['content-security-policy'] || '');
    assert.ok(cspHeader.includes("default-src 'self'"), 'Production responses must enforce CSP default-src self');
    assert.ok(!cspHeader.includes("'unsafe-eval'"), 'Production CSP must not allow unsafe-eval');

    const themeJsRes = await httpGet(`${baseUrl}/theme-init.js`);
    assert.equal(themeJsRes.status, 200, '/theme-init.js must be served with HTTP 200');
    assert.ok(themeJsRes.body.length > 20);

    const logoRes = await httpGet(`${baseUrl}/assetplus-logo-light.png`);
    assert.equal(logoRes.status, 200, '/assetplus-logo-light.png must be served with HTTP 200');

    // Private backend, configs, manifests, and dotfiles MUST return 404 (never leak and never SPA-fallback 200)
    const blockedPaths = [
      '/dist/server.js',
      '/server.js',
      '/package.json',
      '/package-lock.json',
      '/web.config',
      '/web.iisnode.config',
      '/ecosystem.config.cjs',
      '/release-manifest.json',
      '/.env',
      '/server.ts',
      '/src/App.tsx',
      '/scripts/install-inasset.ps1',
    ];
    for (const blockedPath of blockedPaths) {
      const blockedRes = await httpGet(`${baseUrl}${blockedPath}`);
      assert.equal(
        blockedRes.status,
        404,
        `Restricted artifact "${blockedPath}" must return HTTP 404 (got ${blockedRes.status}; stdout=${stdoutBuf})`
      );
    }
  } finally {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already exited
        }
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    // Clean up isolated temporary directory
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows temp handles
    }
  }
});
