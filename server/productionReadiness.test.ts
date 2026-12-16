/**
 * Production-readiness round: A-10 exact money, A-09 list paging, A-07 shared rate limits,
 * A-18 password policy, A-08 streamed backup checks, A-14 migration split.
 *
 *   npx tsx --test server/productionReadiness.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import express from 'express';
import { AddressInfo } from 'node:net';
import {
  getActiveDb,
  initializeDatabaseProviderRegistry,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { SQLITE_MIGRATIONS, MSSQL_MIGRATIONS, computeMigrationChecksum } from './database/versionedMigrations.ts';
import { MONEY_COLUMNS, buildMssqlMoneyMigrationSql } from './database/moneyColumns.ts';
import { listPagingMiddleware, queryListPage, readListPage } from './utils/listPaging.ts';
import {
  createScopedRateLimiter,
  normalizeClientIpKey,
  resetRateLimitersForTests,
} from './middleware/securityHeadersAndRateLimit.ts';
import { isCommonPassword, validatePasswordAgainstPolicy } from './security/passwordPolicy.ts';
import { hashPassword, verifyPassword, verifyPasswordAsync } from './middleware/authMiddleware.ts';
import { mapSqliteColumnToTsqlType } from './migration/tsqlSchemaGenerator.ts';

async function withDb<T>(fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-ready-'));
  const savedDataDir = process.env.INASSET_DATA_DIR;
  const savedHmac = process.env.INASSET_AUDIT_HMAC_KEY;
  process.env.INASSET_DATA_DIR = tmpDir;
  process.env.INASSET_AUDIT_HMAC_KEY = crypto.randomBytes(32).toString('hex');
  await shutdownDatabaseProviders().catch(() => {});
  await initializeDatabaseProviderRegistry({
    sqliteDbPath: path.join(tmpDir, 'ready.sqlite'),
    configPath: path.join(tmpDir, 'db-runtime.enc.json'),
  });
  try {
    return await fn(tmpDir);
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    if (savedDataDir === undefined) delete process.env.INASSET_DATA_DIR;
    else process.env.INASSET_DATA_DIR = savedDataDir;
    if (savedHmac === undefined) delete process.env.INASSET_AUDIT_HMAC_KEY;
    else process.env.INASSET_AUDIT_HMAC_KEY = savedHmac;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function serve(app: express.Express) {
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('A-14: migrations split per file keep order, parity and stable checksums', () => {
  assert.deepEqual(
    SQLITE_MIGRATIONS.map((m) => m.version),
    MSSQL_MIGRATIONS.map((m) => m.version)
  );
  const versions = SQLITE_MIGRATIONS.map((m) => m.version);
  assert.deepEqual([...versions].sort(), versions);
  assert.equal(new Set(versions).size, versions.length);
  for (const m of [...SQLITE_MIGRATIONS, ...MSSQL_MIGRATIONS]) {
    assert.match(computeMigrationChecksum(m), /^[0-9a-f]{64}$/);
  }
  // Released baseline checksum must not drift when files move
  const baseline = SQLITE_MIGRATIONS[0];
  assert.equal(baseline.version, '2026.01.001');
  assert.ok(Array.isArray(baseline.acceptedLegacyChecksums) && baseline.acceptedLegacyChecksums.length === 1);
});

test('A-10: money columns are rounded on SQLite and converted to DECIMAL on SQL Server', async () => {
  const mssql = buildMssqlMoneyMigrationSql().join('\n');
  for (const [table, cols] of Object.entries(MONEY_COLUMNS)) {
    for (const col of cols) assert.ok(mssql.includes(`(N'${table}', N'${col}')`), `${table}.${col} in MSSQL migration`);
  }
  assert.ok(mssql.includes('DECIMAL(19,4)'));

  const mapped = mapSqliteColumnToTsqlType(
    { name: 'unit_cost', declaredType: 'REAL', pkPosition: 0, isInlineUnique: false } as any,
    { name: 'eam_spare_parts' } as any,
    new Set(),
    new Set()
  );
  assert.equal(mapped.tsqlType, 'DECIMAL(19,4)');
  const rate = mapSqliteColumnToTsqlType(
    { name: 'gst_rate_pct', declaredType: 'REAL', pkPosition: 0, isInlineUnique: false } as any,
    { name: 'assets' } as any,
    new Set(),
    new Set()
  );
  assert.equal(rate.tsqlType, 'FLOAT', 'rates stay FLOAT');

  await withDb(async () => {
    const db = getActiveDb();
    const now = new Date().toISOString();
    await db.execute(`INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`);
    const companyId = Number(
      await db.executeInsert(
        `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at) VALUES ('MNY', 'Money Co', 'INR', 1, ?, ?)`,
        [now, now]
      )
    );
    await db.execute(
      `INSERT INTO eam_spare_parts (company_id, part_number, name, unit_cost, updated_at) VALUES (?, 'P-1', 'Bearing', ?, ?)`,
      [companyId, 0.1 + 0.2, now]
    );
    let row = await db.queryOne<{ unit_cost: number }>('SELECT unit_cost FROM eam_spare_parts');
    assert.equal(row!.unit_cost, 0.3);
    await db.execute('UPDATE eam_spare_parts SET unit_cost = ?', [10.123456789]);
    row = await db.queryOne<{ unit_cost: number }>('SELECT unit_cost FROM eam_spare_parts');
    assert.equal(row!.unit_cost, 10.1235);
    for (let i = 0; i < 10; i++) {
      await db.execute(
        `INSERT INTO eam_spare_parts (company_id, part_number, name, unit_cost, updated_at) VALUES (?, ?, 'Washer', 0.1, ?)`,
        [companyId, `W-${i}`, now]
      );
    }
    const sum = await db.queryOne<{ total: number }>(
      "SELECT ROUND(COALESCE(SUM(unit_cost), 0), 4) AS total FROM eam_spare_parts WHERE name = 'Washer'"
    );
    assert.equal(sum!.total, 1);
  });
});

test('A-09: list paging is opt-in, keeps array bodies and reports totals', async () => {
  assert.equal(readListPage({}), null);
  assert.deepEqual(readListPage({ page: '3', page_size: '10' }), { page: 3, pageSize: 10, offset: 20 });
  assert.equal(readListPage({ page_size: '99999' })!.pageSize, 500);

  // Generic fallback for any array endpoint
  const app = express();
  app.use('/api', listPagingMiddleware);
  app.get('/api/items', (_req, res) => {
    res.json(Array.from({ length: 23 }, (_, i) => ({ id: i + 1 })));
  });
  app.get('/api/object', (_req, res) => {
    res.json({ items: [1, 2, 3] });
  });
  const { base, close } = await serve(app);
  try {
    const full = await fetch(`${base}/api/items`);
    assert.equal(full.headers.get('x-total-count'), null);
    assert.equal(((await full.json()) as any[]).length, 23, 'unchanged without paging parameters');

    const page3 = await fetch(`${base}/api/items?page=3&page_size=10`);
    assert.equal(page3.headers.get('x-total-count'), '23');
    assert.equal(page3.headers.get('x-total-pages'), '3');
    assert.deepEqual(((await page3.json()) as any[]).map((r) => r.id), [21, 22, 23]);

    const obj = await fetch(`${base}/api/object?page=1&page_size=1`);
    assert.deepEqual(await obj.json(), { items: [1, 2, 3] }, 'object bodies untouched');
  } finally {
    await close();
  }

  // SQL paging used by the heavy registers
  await withDb(async () => {
    const db = getActiveDb();
    await db.execute('CREATE TABLE paging_probe (id INTEGER PRIMARY KEY, label TEXT)');
    for (let i = 1; i <= 12; i++) await db.execute('INSERT INTO paging_probe (id, label) VALUES (?, ?)', [i, `L${i}`]);
    const headers: Record<string, string> = {};
    const fakeRes = { setHeader: (k: string, v: string) => (headers[k] = v) } as any;
    const rows = await queryListPage<any>(db, fakeRes, { page: 2, pageSize: 5, offset: 5 }, {
      selectSql: 'SELECT id, label FROM paging_probe WHERE id > ?',
      params: [0],
      orderBy: 'id DESC',
    });
    assert.deepEqual(rows.map((r) => r.id), [7, 6, 5, 4, 3]);
    assert.equal(headers['X-Total-Count'], '12');
    const all = await queryListPage<any>(db, fakeRes, null, {
      selectSql: 'SELECT id FROM paging_probe',
      params: [],
      orderBy: 'id ASC',
    });
    assert.equal(all.length, 12);
  });
});

test('A-07: rate limits work from the shared database store and ignore proxy ports', async () => {
  assert.equal(normalizeClientIpKey('203.0.113.7:51234'), '203.0.113.7');
  assert.equal(normalizeClientIpKey('[2001:db8::1]:443'), '2001:db8::1');
  assert.equal(normalizeClientIpKey('2001:db8::1'), '2001:db8::1');

  const saved = process.env.ASSETPLUS_RATE_LIMIT_STORE;
  process.env.ASSETPLUS_RATE_LIMIT_STORE = 'database';
  try {
    await withDb(async () => {
      const db = getActiveDb();
      const makeApp = () => {
        const app = express();
        app.post('/hit', createScopedRateLimiter({ name: 'probe', windowMs: 60_000, maxRequests: 3 }), (_req, res) => {
          res.json({ ok: true });
        });
        return app;
      };
      // Two separate limiter instances (as two processes would have) share one budget
      const a = await serve(makeApp());
      const b = await serve(makeApp());
      try {
        const statuses: number[] = [];
        for (const target of [a, b, a, b]) {
          statuses.push((await fetch(`${target.base}/hit`, { method: 'POST' })).status);
        }
        assert.deepEqual(statuses, [200, 200, 200, 429]);
        const row = await db.queryOne<{ hit_count: number }>(
          "SELECT hit_count FROM rate_limit_buckets WHERE bucket_key LIKE 'probe:%'"
        );
        assert.equal(Number(row!.hit_count), 4);
      } finally {
        await a.close();
        await b.close();
      }
    });
  } finally {
    if (saved === undefined) delete process.env.ASSETPLUS_RATE_LIMIT_STORE;
    else process.env.ASSETPLUS_RATE_LIMIT_STORE = saved;
    resetRateLimitersForTests();
  }
});

test('A-18: common passwords and usernames are refused; spaces are kept but old hashes still verify', async () => {
  for (const weak of ['Password@2026', 'P@ssw0rd!23', 'Welcome@123', 'Admin@1234', 'Qwerty@12345', '12345678!']) {
    assert.equal(isCommonPassword(weak), true, weak);
  }
  for (const ok of ['Tr0ub4dor&3', 'Recovered!2026Strong', 'TestPassword!123']) {
    assert.equal(isCommonPassword(ok), false, ok);
  }
  const policy = { minPasswordLength: 8, requireSpecialChar: true };
  assert.equal(validatePasswordAgainstPolicy('Welcome@123', policy).valid, false);
  assert.equal(validatePasswordAgainstPolicy('ramesh!2026xyz', policy, { username: 'Ramesh' }).valid, false);
  assert.equal(validatePasswordAgainstPolicy('Copper-Kettle!72', policy, { username: 'ramesh' }).valid, true);

  const spaced = ' Copper-Kettle!72 ';
  const newHash = hashPassword(spaced);
  assert.equal(verifyPassword(spaced, newHash), true);
  assert.equal(await verifyPasswordAsync(spaced, newHash), true);

  // A hash made the old way (trimmed) still accepts the same typed password
  const salt = crypto.randomBytes(16).toString('hex');
  const legacy = `scrypt$${salt}$${crypto.scryptSync(spaced.trim(), salt, 64).toString('hex')}`;
  assert.equal(verifyPassword(spaced, legacy), true);
  assert.equal(await verifyPasswordAsync(spaced, legacy), true);
  assert.equal(await verifyPasswordAsync('wrong', legacy), false);
});

test('A-08: gzip bomb check streams instead of loading the archive', async () => {
  const { verifyBackupArchiveDeep } = await import('./services/backupRestoreService.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-bomb-'));
  try {
    const bombPath = path.join(tmpDir, 'bomb.inasset-backup');
    // 120 MB of zeros against a 64 MB extraction limit; compresses to well under 1 MB
    process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB = '64';
    const gzip = zlib.createGzip({ level: 9 });
    const out = fs.createWriteStream(bombPath);
    const done = new Promise<void>((resolve, reject) => {
      out.on('finish', () => resolve());
      out.on('error', reject);
    });
    gzip.pipe(out);
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < 15; i++) {
      if (!gzip.write(chunk)) await new Promise((r) => gzip.once('drain', r));
    }
    gzip.end();
    await done;
    assert.ok(fs.statSync(bombPath).size < 2 * 1024 * 1024);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(bombPath)).digest('hex');

    const before = process.memoryUsage().rss;
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 5);
    const result = await verifyBackupArchiveDeep(bombPath, sha, 'asset-documents');
    clearInterval(ticker);
    assert.equal(result.verified, false);
    assert.match(String(result.error), /decompression bomb|exceeds/i);
    assert.ok(ticks > 0, 'event loop kept running while the archive was checked');
    assert.ok(process.memoryUsage().rss - before < 64 * 1024 * 1024, 'archive was not inflated into memory');
  } finally {
    delete process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
