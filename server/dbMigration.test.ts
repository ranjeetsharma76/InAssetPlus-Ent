/**
 * Comprehensive Unit & End-to-End Test Suite for InAsset Database Independence,
 * Provider Hardening, Version-Controlled Schema Migrations, and Automated Migration Engine.
 *
 * Run with: npx tsx --test server/dbMigration.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import mssql from 'mssql';

import { BASELINE_TABLE_NAMES, MSSQL_BASELINE_UP_SQL } from './database/baselineSchema.ts';
import {
  decryptSecretPayload,
  encryptSecretPayload,
  getDecryptedMssqlProfile,
  getSanitizedMssqlProfile,
  readRuntimeConfig,
  recordCutoverState,
  saveEncryptedMssqlProfile,
} from './database/cryptoConfig.ts';
import {
  buildPaginationClause,
  buildUpsertSql,
  caseInsensitiveCollation,
  caseInsensitiveEquals,
  concatStrings,
  dateAddDays,
  dateDiffDays,
  greatestExpr,
  hasTopLevelOrderBy,
  leastExpr,
  paginateQuery,
  rewriteLimitOffsetForMssql,
  rewritePositionalParamsForMssql,
  sqlParam,
  stringAgg,
  translateQueryForMssql,
  utcNowIso,
  utcTodayIso,
  yearMonthBucket,
} from './database/dialectSql.ts';
import { bindParamsToMssqlRequest } from './database/mssqlProvider.ts';
import {
  assertSafeMssqlTestEnvironment,
  assertValidTestDatabaseName,
  generateUniqueTestDatabaseName,
  redactMssqlSecrets,
  safeDropTrackedTestDatabase,
} from './database/mssqlTestSafety.ts';
import {
  getActiveDb,
  getActiveDialect,
  getLastProviderInitError,
  getProviderStatus,
  initializeDatabaseProviderRegistry,
  rollbackToSqliteProvider,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import {
  DatabaseProviderUnavailableError,
  MigrationChecksumMismatchError,
  SchemaMigrationDefinition,
} from './database/types.ts';
import {
  computeMigrationChecksum,
  getAppliedMigrations,
  MSSQL_MIGRATIONS,
  runPendingMigrations,
  SQLITE_MIGRATIONS,
  verifyAppliedMigrationChecksums,
} from './database/versionedMigrations.ts';
import { DB_PATH, DOCS_DIR } from './db.ts';
import {
  buildMigrationReportCsv,
  getMigrationJob,
  reconcileMigration,
  resumeMigrationJob,
  saveJobCheckpoint,
  startMigrationJob,
} from './migration/migrationEngine.ts';
import { runReadinessAssessment } from './migration/readinessAssessor.ts';
import {
  introspectSqliteDatabase,
  resolveConfinedDocumentPath,
} from './migration/sqliteIntrospector.ts';
import {
  assertSafeMssqlDatabaseName,
  computeTopologicalOrder,
  detectMultipleCascadePaths,
  generateTsqlMigrationBlueprint,
  translateCheckExpressionForTsql,
} from './migration/tsqlSchemaGenerator.ts';

function copySqliteWithWal(srcPath: string, dstPath: string): void {
  fs.copyFileSync(srcPath, dstPath);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${srcPath}${suffix}`)) {
      fs.copyFileSync(`${srcPath}${suffix}`, `${dstPath}${suffix}`);
    }
  }
}

test('1. AES-256-GCM credential vault encrypts & decrypts without plaintext leakage', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-vault-'));
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  try {
    const secret = 'Super$ecretMssqlP@ssw0rd!2026';
    const env = encryptSecretPayload({ password: secret }, 'unit-test-master-key-32-chars-minimum');
    assert.ok(env.iv && env.authTag && env.ciphertext);
    assert.equal(env.ciphertext.includes(secret), false);
    const dec = decryptSecretPayload<{ password: string }>(env, 'unit-test-master-key-32-chars-minimum');
    assert.equal(dec.password, secret);

    const saved = saveEncryptedMssqlProfile(
      {
        server: 'sql-prod.corp.local',
        port: 1433,
        database: 'InAssetProd',
        authMode: 'sql',
        username: 'inasset_svc',
        password: secret,
        encrypt: true,
        trustServerCertificate: false,
        connectionTimeoutMs: 15000,
        requestTimeoutMs: 60000,
      },
      { testedAt: new Date().toISOString(), success: true, serverVersion: 'SQL Server 2022' },
      cfgPath
    );

    assert.equal(saved.hasPassword, true);
    assert.equal((saved as any).password, undefined);

    const rawFile = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(rawFile.includes(secret), false);

    const decrypted = getDecryptedMssqlProfile(cfgPath);
    assert.equal(decrypted?.password, secret);

    saveEncryptedMssqlProfile(
      {
        server: 'sql-prod.corp.local',
        port: 1434,
        database: 'InAssetProd',
        authMode: 'sql',
        username: 'inasset_svc',
        password: '',
        encrypt: true,
        trustServerCertificate: false,
        connectionTimeoutMs: 15000,
        requestTimeoutMs: 60000,
      },
      undefined,
      cfgPath
    );
    assert.equal(getDecryptedMssqlProfile(cfgPath)?.password, secret);
    assert.equal(getSanitizedMssqlProfile(cfgPath)?.port, 1434);

    recordCutoverState({
      toProvider: 'mssql',
      databaseName: 'InAssetProd',
      documentStorageMode: 'mssql_blob',
      jobId: 'mig_test_001',
      actorUsername: 'admin',
      configPath: cfgPath,
    });
    assert.equal(readRuntimeConfig(cfgPath).activeProvider, 'mssql');
    recordCutoverState({
      toProvider: 'sqlite',
      databaseName: DB_PATH,
      actorUsername: 'admin',
      configPath: cfgPath,
    });
    assert.equal(readRuntimeConfig(cfgPath).activeProvider, 'sqlite');
    assert.equal(readRuntimeConfig(cfgPath).cutoverHistory.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. SQL dialect translator fixes ORDER BY detection, LIMIT 0, SELECT DISTINCT, and untyped/typed NULL binding', () => {
  // Positional param rewriting ignores strings & comments
  const q1 = rewritePositionalParamsForMssql(
    "SELECT * FROM assets WHERE name = ? AND notes != 'what?' /* ? */ AND company_id = ?"
  );
  assert.equal(q1.paramCount, 2);
  assert.equal(
    q1.sql,
    "SELECT * FROM assets WHERE name = @p1 AND notes != 'what?' /* ? */ AND company_id = @p2"
  );

  // Untyped null/undefined emitted as literal SQL NULL (prevents MSSQL Error 257 on VARBINARY)
  const nullPlan = translateQueryForMssql(
    'INSERT INTO asset_document_blobs (document_id, blob_content, notes, size_bytes) VALUES (?, ?, ?, ?)',
    [10, null, sqlParam.text(null), sqlParam.bigint(null)]
  );
  assert.equal(
    nullPlan.sql,
    'INSERT INTO asset_document_blobs (document_id, blob_content, notes, size_bytes) VALUES (@p1, NULL, @p3, @p4)'
  );
  assert.deepEqual(nullPlan.inlineNullIndices, [1]);

  const req = new mssql.Request();
  bindParamsToMssqlRequest(
    req,
    [10, null, sqlParam.text(null), sqlParam.bigint(null), sqlParam.binary(null), sqlParam.bit(true)],
    nullPlan.inlineNullIndices
  );
  assert.equal(req.parameters.p1.value, 10);
  assert.equal(req.parameters.p2, undefined, 'Inline untyped NULL must not bind NVARCHAR parameter');
  assert.equal(req.parameters.p3.value, null);
  assert.equal(req.parameters.p4.type, mssql.BigInt);
  assert.equal(req.parameters.p4.value, null);
  assert.equal(req.parameters.p5.value, null);
  assert.equal(req.parameters.p6.type, mssql.Bit);
  assert.equal(req.parameters.p6.value, 1);

  // Top-level ORDER BY detection ignores window functions, subqueries, CTEs, and string literals
  assert.equal(
    hasTopLevelOrderBy("SELECT ROW_NUMBER() OVER (ORDER BY id) AS rn, 'ORDER BY name' AS txt FROM assets"),
    false
  );
  assert.equal(
    hasTopLevelOrderBy('WITH c AS (SELECT id FROM assets ORDER BY id) SELECT id FROM c'),
    false
  );
  assert.equal(
    hasTopLevelOrderBy('SELECT id FROM assets WHERE id IN (SELECT asset_id FROM asset_documents ORDER BY id DESC)'),
    false
  );
  assert.equal(
    hasTopLevelOrderBy('SELECT id FROM assets ORDER BY id DESC'),
    true
  );

  // Window function query with LIMIT still gets top-level ORDER BY (SELECT NULL)
  const winLimit = translateQueryForMssql(
    'SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM assets LIMIT 10'
  );
  assert.equal(
    winLimit.sql,
    'SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM assets ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY'
  );

  // LIMIT 0 uses TOP (0) instead of illegal FETCH NEXT 0 ROWS ONLY (SQL Server Error 10744)
  assert.equal(
    rewriteLimitOffsetForMssql('SELECT id, name FROM assets ORDER BY id DESC LIMIT 0'),
    'SELECT TOP (0) id, name FROM assets ORDER BY id DESC'
  );

  // SELECT DISTINCT with LIMIT N and no ORDER BY uses SELECT DISTINCT TOP (N) (prevents Error 145)
  assert.equal(
    rewriteLimitOffsetForMssql('SELECT DISTINCT status FROM assets LIMIT 5'),
    'SELECT DISTINCT TOP (5) status FROM assets'
  );

  // Comma syntax LIMIT offset, count
  assert.equal(
    rewriteLimitOffsetForMssql('SELECT id FROM assets ORDER BY id ASC LIMIT 20, 10'),
    'SELECT id FROM assets ORDER BY id ASC OFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY'
  );

  // Standard LIMIT ? OFFSET ?
  const q2 = translateQueryForMssql('SELECT id, name FROM assets WHERE company_id = ? ORDER BY id DESC LIMIT ? OFFSET ?');
  assert.equal(
    q2.sql,
    'SELECT id, name FROM assets WHERE company_id = @p1 ORDER BY id DESC OFFSET @p3 ROWS FETCH NEXT @p2 ROWS ONLY'
  );

  // Explicit pagination helper
  const pgSqlite = paginateQuery('sqlite', 'SELECT id FROM assets WHERE company_id = ?', {
    orderBy: 'id DESC',
    limit: 25,
    offset: 50,
    existingParams: [1],
  });
  assert.equal(pgSqlite.sql, 'SELECT id FROM assets WHERE company_id = ? ORDER BY id DESC LIMIT ? OFFSET ?');
  assert.deepEqual(pgSqlite.params, [1, 25, 50]);

  const pgMssql = paginateQuery('mssql', 'SELECT id FROM assets WHERE company_id = ?', {
    orderBy: 'id DESC',
    limit: 25,
    offset: 50,
    existingParams: [1],
  });
  assert.equal(
    pgMssql.sql,
    'SELECT id FROM assets WHERE company_id = ? ORDER BY id DESC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY'
  );
  assert.equal(pgMssql.params.length, 3);
  assert.equal(buildPaginationClause('sqlite', '?', '?'), 'LIMIT ? OFFSET ?');
  assert.equal(buildPaginationClause('mssql', '@p1', '@p2'), 'OFFSET @p2 ROWS FETCH NEXT @p1 ROWS ONLY');
});

test('3. Explicit dialect helpers (upsert, collation, stringAgg, concat, dates, scalar min/max) work on SQLite & emit valid T-SQL', async () => {
  // Verify T-SQL output forms
  const mssqlUpsert = buildUpsertSql('mssql', {
    table: 'user_preferences',
    columns: ['user_id', 'preference_key', 'preference_value', 'updated_at'],
    conflictColumns: ['user_id', 'preference_key'],
  });
  assert.ok(mssqlUpsert.sql.startsWith('MERGE [dbo].[user_preferences] WITH (HOLDLOCK) AS [target]'));
  assert.ok(mssqlUpsert.sql.endsWith(';'));
  assert.ok(mssqlUpsert.sql.includes('WHEN MATCHED THEN UPDATE SET'));
  assert.ok(mssqlUpsert.sql.includes('WHEN NOT MATCHED THEN INSERT'));

  assert.equal(caseInsensitiveCollation('sqlite'), 'COLLATE NOCASE');
  assert.equal(caseInsensitiveCollation('mssql'), 'COLLATE SQL_Latin1_General_CP1_CI_AS');
  assert.ok(caseInsensitiveEquals('mssql', '[code]').includes('SQL_Latin1_General_CP1_CI_AS'));
  assert.ok(stringAgg('mssql', '[name]', ', ', '[name] ASC').startsWith('STRING_AGG('));
  assert.ok(stringAgg('sqlite', 'name', ', ').startsWith('GROUP_CONCAT('));
  assert.equal(concatStrings('mssql', '[first_name]', "N' '", '[last_name]'), "CONCAT([first_name], N' ', [last_name])");
  assert.ok(utcNowIso('mssql').includes('SYSUTCDATETIME()'));
  assert.ok(utcTodayIso('mssql').includes('SYSUTCDATETIME()'));
  assert.ok(dateAddDays('mssql', '[due_date]', 30).includes('DATEADD(DAY'));
  assert.ok(dateDiffDays('mssql', '[start_date]', '[end_date]').includes('DATEDIFF(DAY'));
  assert.equal(yearMonthBucket('mssql', '[created_at]'), 'LEFT([created_at], 7)');
  assert.equal(yearMonthBucket('sqlite', 'created_at'), 'substr(created_at, 1, 7)');
  assert.equal(greatestExpr('mssql', '[last_value]', '10'), '(CASE WHEN ([last_value]) >= (10) THEN ([last_value]) ELSE (10) END)');
  assert.equal(leastExpr('mssql', '[a]', '[b]'), '(CASE WHEN ([a]) <= ([b]) THEN ([a]) ELSE ([b]) END)');

  // Execute SQLite helpers live against an in-memory SQLite provider
  const raw = new DatabaseSync(':memory:');
  const provider = new SqliteDatabaseProvider(raw, ':memory:', true);
  try {
    await provider.execBatch(`
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, grp TEXT NOT NULL, dt TEXT NOT NULL, n INTEGER NOT NULL);
    `);

    const upsert = buildUpsertSql('sqlite', {
      table: 'kv',
      columns: ['k', 'v', 'grp', 'dt', 'n'],
      conflictColumns: ['k'],
    });
    await provider.execute(upsert.sql, upsert.buildParams({ k: 'a', v: 'one', grp: 'G1', dt: '2026-01-10', n: 3 }));
    await provider.execute(upsert.sql, upsert.buildParams({ k: 'a', v: 'ONE-UPDATED', grp: 'G1', dt: '2026-01-10', n: 5 }));
    await provider.execute(upsert.sql, upsert.buildParams({ k: 'b', v: 'two', grp: 'G1', dt: '2026-01-20', n: 12 }));

    const ignoreUpsert = buildUpsertSql('sqlite', {
      table: 'kv',
      columns: ['k', 'v', 'grp', 'dt', 'n'],
      conflictColumns: ['k'],
      ignoreOnConflict: true,
    });
    await provider.execute(ignoreUpsert.sql, ignoreUpsert.buildParams({ k: 'a', v: 'SHOULD-NOT-OVERWRITE', grp: 'G1', dt: '2026-01-10', n: 99 }));

    const agg = await provider.queryOne<{
      joined: string;
      concatVal: string;
      ym: string;
      plus5: string;
      diff: number;
      maxVal: number;
    }>(`
      SELECT
        ${stringAgg('sqlite', 'v', '|')} AS joined,
        ${concatStrings('sqlite', "MIN(k)", "'-'", "MAX(k)")} AS concatVal,
        ${yearMonthBucket('sqlite', 'MIN(dt)')} AS ym,
        ${dateAddDays('sqlite', 'MIN(dt)', 5)} AS plus5,
        ${dateDiffDays('sqlite', 'MIN(dt)', 'MAX(dt)')} AS diff,
        ${greatestExpr('sqlite', 'MIN(n)', '10')} AS maxVal
      FROM kv WHERE grp = 'G1'
    `);
    assert.equal(agg?.joined, 'ONE-UPDATED|two');
    assert.equal(agg?.concatVal, 'a-b');
    assert.equal(agg?.ym, '2026-01');
    assert.equal(agg?.plus5, '2026-01-15');
    assert.equal(agg?.diff, 10);
    assert.equal(agg?.maxVal, 10);
  } finally {
    await provider.close();
  }
});

test('4. SQLite async transaction concurrency, rollback isolation & nested SAVEPOINT support', async () => {
  const raw = new DatabaseSync(':memory:');
  const provider = new SqliteDatabaseProvider(raw, ':memory:', true);
  try {
    await provider.execBatch(`
      CREATE TABLE ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tx_tag TEXT NOT NULL,
        amount INTEGER NOT NULL
      );
    `);

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Fire 12 concurrent async transactions (some commit, some rollback) + concurrent non-tx reads/writes
    const tasks: Promise<unknown>[] = [];
    for (let i = 1; i <= 12; i++) {
      const shouldFail = i % 4 === 0; // 3 rollbacks, 9 commits
      tasks.push(
        provider
          .withTransaction(async (tx) => {
            const insertedId = await tx.executeInsert(
              'INSERT INTO ledger (tx_tag, amount) VALUES (?, ?)',
              [`tx-${i}`, i * 10]
            );
            assert.ok(insertedId && insertedId > 0);
            await delay(5 + (i % 3) * 4);
            // Re-entrant call on provider inside active tx must not deadlock
            const check = await provider.queryOne<{ amount: number }>(
              'SELECT amount FROM ledger WHERE id = ?',
              [insertedId]
            );
            assert.equal(check?.amount, i * 10);

            // Nested SAVEPOINT that partially rolls back without aborting outer tx
            try {
              await tx.withTransaction(async (inner) => {
                await inner.execute('INSERT INTO ledger (tx_tag, amount) VALUES (?, ?)', [`sp-${i}`, 9999]);
                throw new Error('intentional-savepoint-rollback');
              });
            } catch (e: any) {
              assert.equal(e.message, 'intentional-savepoint-rollback');
            }

            if (shouldFail) {
              throw new Error(`intentional-tx-rollback-${i}`);
            }
          })
          .catch((err) => {
            if (!String(err.message).startsWith('intentional-tx-rollback-')) throw err;
          })
      );

      // Interleave external non-transactional writes simultaneously
      if (i <= 3) {
        tasks.push(
          provider.execute('INSERT INTO ledger (tx_tag, amount) VALUES (?, ?)', [`outside-${i}`, 1])
        );
      }
    }

    await Promise.all(tasks);

    const rows = await provider.queryAll<{ tx_tag: string; amount: number }>(
      'SELECT tx_tag, amount FROM ledger ORDER BY id ASC'
    );
    // 9 committed outer transactions + 3 outside inserts = 12 rows (zero savepoint rows, zero rolled-back rows!)
    assert.equal(rows.length, 12);
    assert.equal(rows.some((r) => r.tx_tag.startsWith('sp-')), false);
    assert.equal(rows.some((r) => r.tx_tag === 'tx-4' || r.tx_tag === 'tx-8' || r.tx_tag === 'tx-12'), false);
    const total = rows.reduce((acc, r) => acc + r.amount, 0);
    // Sum of (1..12 minus 4,8,12) * 10 + 3*1 = (78 - 24)*10 + 3 = 543
    assert.equal(total, 543);
  } finally {
    await provider.close();
  }
});

test('5. Fresh SQLite baseline schema installation (zero initDatabase dependency) + upgrades + checksum & lock guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-fresh-sqlite-'));
  const freshPath = path.join(tmpDir, 'fresh.db');
  const raw = new DatabaseSync(freshPath);
  raw.exec('PRAGMA foreign_keys = ON;');
  const provider = new SqliteDatabaseProvider(raw, freshPath, true);

  try {
    // Run 4 concurrent startup migration invocations simultaneously to verify lock serialization
    const concurrentRuns = await Promise.all([
      runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'instance-1' }),
      runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'instance-2' }),
      runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'instance-3' }),
      runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'instance-4' }),
    ]);

    const totalAppliedAcrossAll = concurrentRuns.reduce((sum, r) => sum + r.applied.length, 0);
    assert.equal(
      totalAppliedAcrossAll,
      SQLITE_MIGRATIONS.length,
      'Each migration must be applied exactly once across concurrent instances'
    );

    const tables = await provider.listTables();
    for (const expectedTable of BASELINE_TABLE_NAMES) {
      assert.ok(tables.includes(expectedTable), `Missing baseline table: ${expectedTable}`);
    }
    assert.equal(await provider.tableExists('asset_document_blobs'), true);
    assert.equal(await provider.tableExists('schema_migrations'), true);
    assert.equal(await provider.indexExists('budget_forecast_items', 'idx_budget_items_fy'), true);
    assert.equal(await provider.indexExists('contracts', 'idx_contracts_site_dept'), true);
    assert.equal(await provider.indexExists('assets', 'idx_assets_company_serial'), true);

    // Seed a company row to verify data preservation during future schema upgrades
    await provider.execute(
      `INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES (?, ?, ?, ?)`,
      ['INR', 'Indian Rupee', 2, 1]
    );
    const companyId = await provider.executeInsert(
      `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['TESTCO', 'Test Corp', 'INR', 1, '2026-11-23T00:00:00Z', '2026-11-23T00:00:00Z']
    );
    assert.equal(companyId, 1);

    // Simulate a future application release adding a non-destructive upgrade + a destructive migration
    const futureMigrations: SchemaMigrationDefinition[] = [
      ...SQLITE_MIGRATIONS,
      {
        version: '2099.01.001',
        name: 'add_company_cost_center_and_tags_table',
        provider: 'sqlite',
        destructive: false,
        upSql: [
          `ALTER TABLE companies ADD COLUMN cost_center_code TEXT;`,
          `CREATE TABLE IF NOT EXISTS company_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            tag_name TEXT NOT NULL,
            UNIQUE(company_id, tag_name)
          );`,
          `CREATE INDEX IF NOT EXISTS idx_company_tags_company ON company_tags(company_id);`,
        ],
      },
      {
        version: '2099.01.002',
        name: 'destructive_drop_company_tags_test',
        provider: 'sqlite',
        destructive: true,
        upSql: [`DROP TABLE IF EXISTS company_tags;`],
      },
    ];

    const upgradeRun = await runPendingMigrations(provider, {
      allowDestructive: false,
      appliedBy: 'release-v2',
      migrationsOverride: futureMigrations,
    });
    assert.deepEqual(upgradeRun.applied, ['2099.01.001']);
    assert.deepEqual(upgradeRun.skippedDestructive, ['2099.01.002']);
    assert.equal(await provider.columnExists('companies', 'cost_center_code'), true);
    assert.equal(await provider.tableExists('company_tags'), true);
    assert.equal(await provider.indexExists('company_tags', 'idx_company_tags_company'), true);

    // Existing row preserved intact
    const preserved = await provider.queryOne<{ code: string }>('SELECT code FROM companies WHERE id = ?', [companyId]);
    assert.equal(preserved?.code, 'TESTCO');

    // Checksum verification passes cleanly
    const checkOk = await verifyAppliedMigrationChecksums(provider, futureMigrations);
    assert.equal(checkOk.valid, true);

    // Tampering with stored checksum MUST fail hard with MigrationChecksumMismatchError
    await provider.execute(
      `UPDATE schema_migrations SET checksum_sha256 = 'deadbeef' WHERE version = '2026.11.003'`
    );
    await assert.rejects(
      () => runPendingMigrations(provider, { allowDestructive: false, migrationsOverride: futureMigrations }),
      (err: any) => err instanceof MigrationChecksumMismatchError && err.version === '2026.11.003'
    );

    const integrity = await provider.queryOne<{ integrity_check: string }>('PRAGMA integrity_check;');
    assert.equal(integrity?.integrity_check, 'ok');
    const fkViolations = await provider.queryAll('PRAGMA foreign_key_check;');
    assert.equal(fkViolations.length, 0);
  } finally {
    await provider.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Existing SQLite DB smoothly reconciles legacy Phase-0 no-op baseline checksum & applies v2026.11.003 non-destructively', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-prov-'));
  const tmpDbPath = path.join(tmpDir, 'test.db');
  copySqliteWithWal(DB_PATH, tmpDbPath);
  const raw = new DatabaseSync(tmpDbPath);
  const provider = new SqliteDatabaseProvider(raw, tmpDbPath, true);

  try {
    const health = await provider.healthCheck();
    assert.equal(health.connected, true);
    assert.ok(health.tableCount >= 66);

    const assetCountBefore = (await provider.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM assets'))?.c ?? 0;

    const run1 = await runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'unit-test' });
    assert.ok(run1.totalApplied >= 3);
    assert.equal(await provider.tableExists('schema_migrations'), true);
    assert.equal(await provider.tableExists('asset_document_blobs'), true);
    assert.equal(await provider.indexExists('budget_forecast_items', 'idx_budget_items_fy'), true);

    // Existing business records untouched
    const assetCountAfter = (await provider.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM assets'))?.c ?? 0;
    assert.equal(assetCountAfter, assetCountBefore);

    // Second run must be 100% idempotent with verified checksums
    const run2 = await runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'unit-test' });
    assert.equal(run2.applied.length, 0);
    assert.equal(run2.reconciledLegacyChecksums.length, 0);

    const history = await getAppliedMigrations(provider);
    const baselineRec = history.find((h) => h.version === '2026.01.001');
    assert.equal(baselineRec?.checksum_sha256, computeMigrationChecksum(SQLITE_MIGRATIONS[0]));
  } finally {
    await provider.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Standalone SQL Server baseline migration DDL passes full structural T-SQL validation (no SQLite dependency)', () => {
  assert.equal(MSSQL_MIGRATIONS[0].version, '2026.01.001');
  assert.ok(MSSQL_BASELINE_UP_SQL.length > 300, 'Genuine baseline must contain all tables, FKs, and indexes');

  const fullScript = MSSQL_MIGRATIONS.flatMap((m) => m.upSql).join('\n');
  assert.equal(/COLLATE\s+NOCASE/i.test(fullScript), false, 'SQL Server DDL must not contain COLLATE NOCASE');
  assert.equal(/\bAUTOINCREMENT\b/i.test(fullScript), false, 'SQL Server DDL must not contain AUTOINCREMENT');
  assert.equal(/CHECK\s*\([^)]*\blength\s*\(/i.test(fullScript), false, 'SQL Server CHECK must use LEN(), not length()');
  assert.ok(fullScript.includes('COLLATE SQL_Latin1_General_CP1_CI_AS'), 'Must preserve case-insensitive collation');
  assert.ok(fullScript.includes('LEN(code)=3 AND code=UPPER(code)'), 'Must translate currency_codes CHECK');
  assert.ok(fullScript.includes('IDENTITY(1,1)'), 'Must define IDENTITY(1,1) PKs');
  assert.ok(fullScript.includes('[dbo].[asset_document_blobs]'), 'Must include blob table migration');
  assert.ok(fullScript.includes('[idx_budget_items_fy]'), 'Must include v2026.11.003 upgrade index');

  // Verify every baseline table has a CREATE TABLE statement in MSSQL baseline
  for (const tbl of BASELINE_TABLE_NAMES) {
    assert.ok(
      fullScript.includes(`CREATE TABLE [dbo].[${tbl}]`),
      `MSSQL baseline missing CREATE TABLE [dbo].[${tbl}]`
    );
  }
});

test('8. Dynamic read-only SQLite introspector discovers all tables + future-release synthetic table', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-introspect-'));
  const copyDbPath = path.join(tmpDir, 'inasset_future_release.db');
  copySqliteWithWal(DB_PATH, copyDbPath);

  try {
    const rw = new DatabaseSync(copyDbPath);
    const existingAssets = rw.prepare('SELECT COUNT(*) as c FROM assets').get() as { c: number };
    if (Number(existingAssets?.c || 0) < 2) {
      const now = '2026-11-20T00:00:00Z';
      rw.exec(`
        INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1);
        INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
        VALUES (1, 'admin', 'Admin', 'scrypt$00000000000000000000000000000000$00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000', 'Administrator', 1, '${now}', '${now}');
        INSERT OR IGNORE INTO companies (id, code, name, base_currency_code, is_active, created_at, updated_at)
        VALUES (9901, 'TEST-ESG', 'Isolated ESG Test Co', 'INR', 1, '${now}', '${now}');
        INSERT OR IGNORE INTO sites (id, company_id, code, name, is_active, created_at, updated_at)
        VALUES (9901, 9901, 'ESG-S1', 'ESG Site', 1, '${now}', '${now}');
        INSERT OR IGNORE INTO asset_categories (id, code, name, is_active, created_at, updated_at)
        VALUES (9901, 'ESG-CAT', 'ESG Category', 1, '${now}', '${now}');
        INSERT OR IGNORE INTO assets (
          id, company_id, asset_number, name, category_id, site_id, acquisition_cost, currency_code,
          capitalization_type, ownership_type, status, condition_code, created_at, created_by_user_id, updated_at, updated_by_user_id
        ) VALUES
          (9901, 9901, 'ESG-A-1', 'ESG Asset 1', 9901, 9901, '10000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', '${now}', 1, '${now}', 1),
          (9902, 9901, 'ESG-A-2', 'ESG Asset 2', 9901, 9901, '20000.00', 'INR', 'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD', '${now}', 1, '${now}', 1);
      `);
    }
    rw.exec(`
      CREATE TABLE future_esg_carbon_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        reporting_code TEXT NOT NULL UNIQUE CHECK (length(reporting_code) >= 3 AND reporting_code = upper(reporting_code)),
        co2_kg_minor INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX idx_future_esg_company ON future_esg_carbon_ledger(company_id, asset_id);
      INSERT INTO future_esg_carbon_ledger (company_id, asset_id, reporting_code, co2_kg_minor, recorded_at)
      SELECT company_id, id, 'ESG-' || id, 12500, '2026-11-20T00:00:00Z' FROM assets LIMIT 2;
    `);
    rw.close();

    const mtimeBefore = fs.statSync(copyDbPath).mtimeMs;
    const introspection = introspectSqliteDatabase(copyDbPath, DOCS_DIR);
    const mtimeAfter = fs.statSync(copyDbPath).mtimeMs;

    assert.equal(mtimeBefore, mtimeAfter);
    assert.equal(introspection.integrityCheckOk, true);
    assert.ok(introspection.tables.length >= 62);

    const futureTbl = introspection.tables.find((t) => t.name === 'future_esg_carbon_ledger');
    assert.ok(futureTbl);
    assert.equal(futureTbl.isSingleIntegerIdentity, true);
    assert.equal(futureTbl.foreignKeys.length, 2);
    assert.equal(futureTbl.rowCount, 2);
    assert.equal(futureTbl.financialSums.co2_kg_minor, 25000);

    const blueprint = generateTsqlMigrationBlueprint(introspection, {
      targetDatabaseName: 'InAssetFutureTest',
      documentStorageMode: 'mssql_blob',
    });

    const posCompanies = blueprint.topologicalOrder.indexOf('companies');
    const posAssets = blueprint.topologicalOrder.indexOf('assets');
    const posFuture = blueprint.topologicalOrder.indexOf('future_esg_carbon_ledger');
    assert.ok(posCompanies < posAssets && posAssets < posFuture);

    const futurePlan = blueprint.tablePlans.find((p) => p.tableName === 'future_esg_carbon_ledger')!;
    assert.ok(futurePlan.createTableSql.includes('IDENTITY(1,1)'));
    assert.ok(futurePlan.createTableSql.includes('BIGINT'));
    assert.ok(futurePlan.createTableSql.includes('LEN(reporting_code)'));
    assert.ok(futurePlan.createTableSql.includes('UPPER(reporting_code)'));
    assert.ok(blueprint.fullDdlScript.includes('[dbo].[asset_document_blobs]'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. Multiple cascade path detector & topological cycle handler work accurately', () => {
  const checkRes = translateCheckExpressionForTsql('length(code)=3 AND code=upper(code)');
  assert.equal(checkRes.wasModified, true);
  assert.equal(checkRes.translated, 'LEN(code)=3 AND code=UPPER(code)');
  assert.equal(checkRes.unsupportedReason, undefined);

  const fakeTables: any[] = [
    { name: 'A', foreignKeys: [] },
    { name: 'B', foreignKeys: [{ id: 0, seq: 0, refTable: 'A', fromColumn: 'a_id', toColumn: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION', isSelfReference: false }] },
    {
      name: 'C',
      foreignKeys: [
        { id: 0, seq: 0, refTable: 'A', fromColumn: 'a_id', toColumn: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION', isSelfReference: false },
        { id: 1, seq: 0, refTable: 'B', fromColumn: 'b_id', toColumn: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION', isSelfReference: false },
      ],
    },
  ];

  const downgraded = detectMultipleCascadePaths(fakeTables);
  assert.equal(downgraded.size, 1);

  const topo = computeTopologicalOrder(fakeTables);
  assert.deepEqual(topo.ordered, ['A', 'B', 'C']);
  assert.deepEqual(topo.cyclicTables, []);
});

test('10. End-to-end readiness, dry-run migration, checkpoint resume, reconciliation & CSV report', async () => {
  const tmpJobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-jobs-'));
  try {
    const { report } = await runReadinessAssessment({
      sourcePath: DB_PATH,
      docsDir: DOCS_DIR,
      targetDatabaseName: 'InAssetDryRunTest',
      documentStorageMode: 'mssql_blob',
      testTargetConnection: false,
    });

    assert.notEqual(report.overallStatus, 'BLOCKED');
    assert.equal(report.canStartDryRunVerification, true);
    assert.ok(report.summary.totalTables >= 61);

    const { job, promise } = startMigrationJob(
      {
        mode: 'dry_run_verify',
        batchSize: 50,
        documentStorageMode: 'mssql_blob',
        autoCreateDatabase: true,
        targetDatabaseName: 'InAssetDryRunTest',
        initiatedBy: 'test_admin',
      },
      null,
      tmpJobsDir
    );

    const completed = await promise;
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.progressPercent, 100);
    assert.equal(completed.reconciliation?.passed, true);
    assert.equal(completed.reconciliation?.tablesMismatched, 0);
    assert.equal(completed.reconciliation?.totalSourceRows, completed.reconciliation?.totalTargetRows);

    const simulatedPaused = getMigrationJob(job.jobId, tmpJobsDir)!;
    simulatedPaused.status = 'PAUSED';
    simulatedPaused.completedStages = ['VALIDATE_SOURCE', 'PREPARE_TARGET'];
    simulatedPaused.tableCheckpoints = simulatedPaused.tableCheckpoints.map((cp, idx) =>
      idx < 10 ? cp : { ...cp, status: 'PENDING', rowsTransferred: 0, batchesCompleted: 0 }
    );
    saveJobCheckpoint(simulatedPaused, tmpJobsDir);

    const resumed = await resumeMigrationJob(job.jobId, null, tmpJobsDir).promise;
    assert.equal(resumed.status, 'COMPLETED');
    assert.equal(resumed.resumedCount, 1);
    assert.equal(resumed.reconciliation?.passed, true);

    const reRecon = await reconcileMigration(resumed, null, tmpJobsDir);
    assert.equal(reRecon.passed, true);

    const csv = buildMigrationReportCsv(resumed);
    assert.ok(csv.includes('Table Name,Load Order'));
    assert.ok(csv.includes('companies,'));
  } finally {
    fs.rmSync(tmpJobsDir, { recursive: true, force: true });
  }
});

test('11. Dynamic T-SQL generator aligns with baselineSchema.ts (candidate keys before composite FKs, collation, singleton PKs, filtered indexes & security guards)', () => {
  const introspection = introspectSqliteDatabase(DB_PATH, DOCS_DIR);
  const blueprint = generateTsqlMigrationBlueprint(introspection, {
    targetDatabaseName: 'InAssetAlignedTest',
    documentStorageMode: 'mssql_blob',
  });

  // 1. Internal migration control tables MUST NOT pollute business tablePlans
  assert.equal(
    blueprint.tablePlans.some((p) => p.tableName === 'schema_migrations' || p.tableName === 'schema_migration_locks'),
    false,
    'schema_migrations and schema_migration_locks must be excluded from data-transfer tablePlans'
  );
  assert.ok(blueprint.schemaMigrationsTableSql.includes('[dbo].[schema_migrations]'));
  assert.ok(blueprint.schemaMigrationLocksTableSql.includes('[dbo].[schema_migration_locks]'));

  // 2. Zero BLOCKING compatibility findings (proving every FK target has a PK or UNIQUE candidate key)
  const blocking = blueprint.findings.filter((f) => f.severity === 'BLOCKING');
  assert.equal(blocking.length, 0, `Unexpected blocking findings: ${JSON.stringify(blocking)}`);

  // 3. Singleton & 1:1 profile tables MUST NOT use IDENTITY(1,1)
  for (const nonIdentityTable of ['system_security_settings', 'eam_asset_profiles', 'itam_hardware_profiles']) {
    const plan = blueprint.tablePlans.find((p) => p.tableName === nonIdentityTable);
    assert.ok(plan, `Expected table plan for ${nonIdentityTable}`);
    assert.equal(plan.isSingleIntegerIdentity, false, `${nonIdentityTable} must not be IDENTITY`);
    assert.equal(plan.createTableSql.includes('IDENTITY(1,1)'), false, `${nonIdentityTable} DDL must not contain IDENTITY(1,1)`);
  }

  // 4. Composite FK targets MUST have inline UNIQUE candidate keys in CREATE TABLE (prevents Error 1776)
  for (const compositeParent of ['sites', 'departments', 'employees', 'assets']) {
    const plan = blueprint.tablePlans.find((p) => p.tableName === compositeParent);
    assert.ok(plan, `Expected plan for ${compositeParent}`);
    assert.ok(
      /CONSTRAINT\s+\[UQ_[^\]]+\]\s+UNIQUE\s*\(\[company_id\],\s*\[id\]\)/i.test(plan.createTableSql),
      `${compositeParent} CREATE TABLE must emit inline UNIQUE ([company_id], [id]) candidate key before FKs`
    );
  }

  // 5. COLLATE NOCASE columns emit COLLATE SQL_Latin1_General_CP1_CI_AS
  const companiesPlan = blueprint.tablePlans.find((p) => p.tableName === 'companies')!;
  const usersPlan = blueprint.tablePlans.find((p) => p.tableName === 'users')!;
  assert.ok(companiesPlan.createTableSql.includes('COLLATE SQL_Latin1_General_CP1_CI_AS'));
  assert.ok(usersPlan.createTableSql.includes('COLLATE SQL_Latin1_General_CP1_CI_AS'));

  // 6. Partial unique indexes translate WHERE predicates faithfully (including <> N'')
  const assetsPlan = blueprint.tablePlans.find((p) => p.tableName === 'assets')!;
  const tagIdxSql = assetsPlan.indexSqls.find((s) => s.includes('[idx_assets_company_asset_tag]'));
  assert.ok(tagIdxSql, 'Expected idx_assets_company_asset_tag in assets indexSqls');
  assert.ok(tagIdxSql.includes("WHERE [asset_tag] IS NOT NULL AND [asset_tag] <> N''"), `Unexpected filter: ${tagIdxSql}`);
  const mfgSerialIdxSql = assetsPlan.indexSqls.find((s) => s.includes('[idx_assets_company_mfg_serial]'));
  assert.ok(mfgSerialIdxSql, 'Expected idx_assets_company_mfg_serial in assets indexSqls');
  assert.ok(
    mfgSerialIdxSql.includes("[serial_number] IS NOT NULL AND [serial_number] <> N''") &&
      mfgSerialIdxSql.includes("[manufacturer] IS NOT NULL AND [manufacturer] <> N''"),
    `Unexpected compound filter: ${mfgSerialIdxSql}`
  );

  // 7. Full DDL ordering: CREATE TABLE (with inline UNIQUEs) precedes FOREIGN KEY which precedes secondary indexes
  const posCreateSites = blueprint.fullDdlScript.indexOf('CREATE TABLE [dbo].[sites]');
  const posFkSection = blueprint.fullDdlScript.indexOf('-- 5. Foreign Key Constraints');
  const posIdxSection = blueprint.fullDdlScript.indexOf('-- 6. Secondary & Filtered Indexes');
  assert.ok(posCreateSites > 0 && posCreateSites < posFkSection && posFkSection < posIdxSection);

  // 8. Security guards: reject SQL injection in targetDatabaseName & path traversal in document keys
  assert.throws(() => assertSafeMssqlDatabaseName("InAsset']; DROP DATABASE master;--"));
  assert.throws(() => assertSafeMssqlDatabaseName(''));
  assert.equal(assertSafeMssqlDatabaseName('InAsset_Prod-01'), 'InAsset_Prod-01');
  assert.equal(resolveConfinedDocumentPath('/app/data/docs', '../../etc/passwd'), null);
  assert.equal(resolveConfinedDocumentPath('/app/data/docs', '../docs_evil/secret.pdf'), null);
  assert.ok(resolveConfinedDocumentPath('/app/data/docs', '2026/invoice_123.pdf')?.endsWith('invoice_123.pdf'));
});

test('12. Provider Registry Fail-Closed Isolation: unreachable SQL Server enters MSSQL_UNAVAILABLE, blocks silent SQLite fallback & requires explicit Admin rollback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-failclosed-'));
  const tmpCfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const unreachableProfile = {
    server: '127.0.0.1',
    port: 19998,
    database: 'InAssetUnreachableTest',
    authMode: 'sql' as const,
    username: 'inasset_svc',
    password: 'not-a-real-password',
    encrypt: false,
    trustServerCertificate: true,
    connectionTimeoutMs: 1500,
    requestTimeoutMs: 3000,
  };

  try {
    saveEncryptedMssqlProfile(unreachableProfile, undefined, tmpCfgPath);
    recordCutoverState({
      toProvider: 'mssql',
      databaseName: unreachableProfile.database,
      actorUsername: 'unit_test_admin',
      configPath: tmpCfgPath,
    });

    await initializeDatabaseProviderRegistry({
      configPath: tmpCfgPath,
      profileOverride: unreachableProfile,
    });

    assert.equal(getProviderStatus(), 'MSSQL_UNAVAILABLE');
    assert.equal(getActiveDialect(), 'mssql');
    assert.ok(getLastProviderInitError()?.includes('Silent SQLite fallback is disabled'));
    assert.throws(() => getActiveDb(), (err: any) => err instanceof DatabaseProviderUnavailableError);

    // Explicit Administrator rollback restores SQLite cleanly
    await rollbackToSqliteProvider({
      actorUsername: 'unit_test_admin',
      notes: 'Explicit rollback verified in Phase 2.5 test',
      configPath: tmpCfgPath,
    });
    assert.equal(getProviderStatus(), 'READY');
    assert.equal(getActiveDialect(), 'sqlite');
    assert.equal(getLastProviderInitError(), null);
    assert.equal(getActiveDb().dialect, 'sqlite');
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    await initializeDatabaseProviderRegistry().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. SQL Server Test Safety Guardrails: blocks production NODE_ENV, remote targets without opt-in, non-test DB drops & credential leaks', async () => {
  // 1. Rejects NODE_ENV=production
  assert.throws(
    () =>
      assertSafeMssqlTestEnvironment({
        NODE_ENV: 'production',
        MSSQL_TEST_SERVER: 'localhost',
        MSSQL_TEST_USER: 'inasset_test',
        MSSQL_TEST_PASSWORD: 'TestPassword!123',
      }),
    /NODE_ENV=production/
  );

  // 2. Rejects remote SQL Server host without explicit MSSQL_TEST_ALLOW_REMOTE=true
  assert.throws(
    () =>
      assertSafeMssqlTestEnvironment({
        NODE_ENV: 'development',
        MSSQL_TEST_SERVER: 'sql-prod.corp.local',
        MSSQL_TEST_USER: 'inasset_test',
        MSSQL_TEST_PASSWORD: 'TestPassword!123',
      }),
    /MSSQL_TEST_ALLOW_REMOTE=true/
  );

  // 3. Rejects explicit non-test or system database names
  assert.throws(
    () =>
      assertSafeMssqlTestEnvironment({
        NODE_ENV: 'development',
        MSSQL_TEST_SERVER: 'localhost',
        MSSQL_TEST_USER: 'inasset_test',
        MSSQL_TEST_PASSWORD: 'TestPassword!123',
        MSSQL_TEST_DATABASE: 'InAsset_Prod',
      }),
    /SAFETY BLOCK/
  );
  assert.throws(() => assertValidTestDatabaseName('master'), /SAFETY BLOCK/);
  assert.throws(() => assertValidTestDatabaseName('InAsset'), /SAFETY BLOCK/);

  // 4. Accepts local dev test config & generates uniquely prefixed InAsset_Test_* names
  const okSummary = assertSafeMssqlTestEnvironment({
    NODE_ENV: 'development',
    MSSQL_TEST_SERVER: 'localhost',
    MSSQL_TEST_INSTANCE: 'SQLEXPRESS',
    MSSQL_TEST_PORT: '1433',
    MSSQL_TEST_USER: 'inasset_test',
    MSSQL_TEST_PASSWORD: 'TestPassword!123',
  });
  assert.equal(okSummary.configured, true);
  assert.equal(okSummary.isLocalTarget, true);
  const generatedDb = generateUniqueTestDatabaseName('Guard');
  assert.ok(generatedDb.startsWith('InAsset_Test_Guard_'));

  // 5. Cleanup refuses to drop ANY untracked database (even with InAsset_Test_ prefix or production names)
  await assert.rejects(
    () =>
      safeDropTrackedTestDatabase({
        server: '127.0.0.1',
        port: 1433,
        database: 'InAsset_Prod',
        authMode: 'sql',
        username: 'inasset_test',
        password: 'TestPassword!123',
        encrypt: true,
        trustServerCertificate: true,
        connectionTimeoutMs: 5000,
        requestTimeoutMs: 10000,
      }),
    /SAFETY BLOCK/
  );
  await assert.rejects(
    () =>
      safeDropTrackedTestDatabase({
        server: '127.0.0.1',
        port: 1433,
        database: generatedDb,
        authMode: 'sql',
        username: 'inasset_test',
        password: 'TestPassword!123',
        encrypt: true,
        trustServerCertificate: true,
        connectionTimeoutMs: 5000,
        requestTimeoutMs: 10000,
      }),
    /not created and tracked/
  );

  // 6. Password redaction strips credentials from logs and error strings
  const redacted = redactMssqlSecrets(
    'Login failed using password=SuperSecret#99 and pwd=AnotherSecret!',
    'SuperSecret#99'
  );
  assert.equal(redacted.includes('SuperSecret#99'), false);
  assert.equal(redacted.includes('AnotherSecret!'), false);
  assert.ok(redacted.includes('***REDACTED***'));
});


