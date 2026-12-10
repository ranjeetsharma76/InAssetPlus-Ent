import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  getActiveDb,
  getActiveDialect,
  getLastProviderInitError,
  getProviderStatus,
  initializeDatabaseProviderRegistry,
  isSqliteProviderInitialized,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { isSqliteConnectionOpen } from './database/sqliteConnection.ts';
import { DatabaseProviderUnavailableError, IDatabaseProvider, ITransactionContext } from './database/types.ts';
import { recordCutoverState, saveEncryptedMssqlProfile } from './database/cryptoConfig.ts';

function createMockHealthyMssql(): IDatabaseProvider & { connect: () => Promise<void>; closed: boolean } {
  const obj = {
    closed: false,
    name: 'mock-mssql-phase4a',
    dialect: 'mssql' as const,
    connect: async () => {},
    close: async () => {
      obj.closed = true;
    },
    tableExists: async () => true,
    columnExists: async () => true,
    indexExists: async () => true,
    listTables: async () => [],
    healthCheck: async () => ({
      dialect: 'mssql' as const,
      connected: true,
      version: 'SQL Server 2022 (Mock)',
      databaseName: 'AssetPlus_Mock4A',
      latencyMs: 1,
      tableCount: 66,
    }),
    queryAll: async <T = any>() => [] as T[],
    queryOne: async <T = any>() => undefined as T | undefined,
    execute: async () => ({ rowsAffected: 0 }),
    executeInsert: async () => 1,
    execBatch: async () => {},
    withTransaction: async <T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T> => fn(obj),
  };
  return obj;
}

test('Phase 4A import isolation: importing paths, cryptoConfig, secretManagementService & providerRegistry never creates or opens SQLite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4a-import-'));
  const expectedDbPath = path.join(tmpDir, 'inasset.db');
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
  try {
    const out = execFileSync(
      tsxBin,
      [
        '-e',
        `
        import { DB_PATH, DB_DIR, DOCS_DIR, BACKUPS_DIR } from './server/database/paths.ts';
        import { isSqliteConnectionOpen } from './server/database/sqliteConnection.ts';
        import { getProviderStatus, isSqliteProviderInitialized } from './server/database/providerRegistry.ts';
        import './server/database/cryptoConfig.ts';
        import './server/secrets/secretManagementService.ts';
        console.log(JSON.stringify({
          dbPath: DB_PATH,
          dbDir: DB_DIR,
          docsDir: DOCS_DIR,
          backupsDir: BACKUPS_DIR,
          sqliteOpen: isSqliteConnectionOpen(),
          sqliteInit: isSqliteProviderInitialized(),
          status: getProviderStatus(),
        }));
        `,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, INASSET_DATA_DIR: tmpDir },
        encoding: 'utf8',
      }
    );
    const parsed = JSON.parse(out.trim().split('\n').pop()!);
    assert.equal(parsed.dbPath, expectedDbPath);
    assert.equal(parsed.sqliteOpen, false);
    assert.equal(parsed.sqliteInit, false);
    assert.equal(parsed.status, 'UNINITIALIZED');
    assert.equal(fs.existsSync(expectedDbPath), false, 'Importing registry/paths must NOT create inasset.db');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4A provider selection, MSSQL fail-closed without SQLite open, mocked MSSQL activation, and clean shutdown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4a-select-'));
  const tmpCfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const tmpSqlitePath = path.join(tmpDir, 'never-created.db');

  const testProfile = {
    server: '127.0.0.1',
    port: 19997,
    database: 'AssetPlus_Mock4A',
    authMode: 'sql' as const,
    username: 'svc_test',
    password: 'ephemeral-not-real-password',
    encrypt: false,
    trustServerCertificate: true,
    connectionTimeoutMs: 1000,
    requestTimeoutMs: 2000,
  };

  try {
    await shutdownDatabaseProviders();
    assert.equal(getProviderStatus(), 'UNINITIALIZED');
    assert.equal(isSqliteConnectionOpen(), false);
    assert.throws(() => getActiveDb(), (err: any) => err instanceof DatabaseProviderUnavailableError);

    // 1. Configure MSSQL and activate with mocked healthy provider -> SQLite must NEVER be opened or created
    saveEncryptedMssqlProfile(testProfile, undefined, tmpCfgPath);
    recordCutoverState({
      toProvider: 'mssql',
      databaseName: testProfile.database,
      actorUsername: 'test_admin',
      configPath: tmpCfgPath,
    });

    const mockMssql = createMockHealthyMssql();
    const active = await initializeDatabaseProviderRegistry({
      configPath: tmpCfgPath,
      profileOverride: testProfile,
      sqliteDbPath: tmpSqlitePath,
      mssqlProviderFactory: () => mockMssql,
      skipMigrations: true,
    });
    assert.ok(active);
    assert.equal(getProviderStatus(), 'READY');
    assert.equal(getActiveDialect(), 'mssql');
    assert.equal(getActiveDb().dialect, 'mssql');
    assert.equal(isSqliteConnectionOpen(), false, 'MSSQL startup must not open SQLite');
    assert.equal(isSqliteProviderInitialized(), false);
    assert.equal(fs.existsSync(tmpSqlitePath), false, 'MSSQL startup must not create a SQLite DB file');

    // 2. Shutdown closes mocked MSSQL pool cleanly
    await shutdownDatabaseProviders();
    assert.equal(mockMssql.closed, true, 'shutdownDatabaseProviders must close active MSSQL provider');
    assert.equal(getProviderStatus(), 'UNINITIALIZED');

    // 3. Failed MSSQL activation enters MSSQL_UNAVAILABLE and STILL does NOT open SQLite
    const failingMssql = createMockHealthyMssql();
    failingMssql.connect = async () => {
      throw new Error('Simulated SQL Server unreachable');
    };
    const failedRes = await initializeDatabaseProviderRegistry({
      configPath: tmpCfgPath,
      profileOverride: testProfile,
      sqliteDbPath: tmpSqlitePath,
      mssqlProviderFactory: () => failingMssql,
      skipMigrations: true,
    });
    assert.equal(failedRes, null);
    assert.equal(getProviderStatus(), 'MSSQL_UNAVAILABLE');
    assert.equal(getActiveDialect(), 'mssql');
    assert.ok(getLastProviderInitError()?.includes('Simulated SQL Server unreachable'));
    assert.equal(isSqliteConnectionOpen(), false, 'Failed MSSQL activation must NOT silently open SQLite');
    assert.equal(fs.existsSync(tmpSqlitePath), false);
    assert.throws(() => getActiveDb(), (err: any) => err instanceof DatabaseProviderUnavailableError);

    // 4. Selecting SQLite explicitly lazily opens and initializes isolated SQLite DB, then closes cleanly
    const sqliteCfgPath = path.join(tmpDir, 'sqlite-runtime.enc.json');
    const isolatedSqlitePath = path.join(tmpDir, 'lazy-sqlite.db');
    const sqliteProv = await initializeDatabaseProviderRegistry({
      configPath: sqliteCfgPath,
      sqliteDbPath: isolatedSqlitePath,
    });
    assert.ok(sqliteProv);
    assert.equal(getProviderStatus(), 'READY');
    assert.equal(getActiveDialect(), 'sqlite');
    assert.equal(isSqliteConnectionOpen(), true);
    assert.equal(fs.existsSync(isolatedSqlitePath), true);

    await shutdownDatabaseProviders();
    assert.equal(isSqliteConnectionOpen(), false);
    assert.equal(getProviderStatus(), 'UNINITIALIZED');
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4B valuation service import isolation: importing valuationService never opens or creates SQLite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4b-import-'));
  const expectedDbPath = path.join(tmpDir, 'inasset.db');
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
  try {
    const out = execFileSync(
      tsxBin,
      [
        '-e',
        `
        import './server/valuationService.ts';
        import './server/routes/disposalBuybackRoutes.ts';
        import './server/routes/assetRoutes.ts';
        import './server/routes/financialRoutes.ts';
        import './server/routes/yearCloseRoutes.ts';
        import './server/verificationRoutes.ts';
        import { isSqliteConnectionOpen } from './server/database/sqliteConnection.ts';
        import { isSqliteProviderInitialized } from './server/database/providerRegistry.ts';
        console.log(JSON.stringify({
          sqliteOpen: isSqliteConnectionOpen(),
          sqliteInit: isSqliteProviderInitialized(),
        }));
        `,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, INASSET_DATA_DIR: tmpDir },
        encoding: 'utf8',
      }
    );
    const parsed = JSON.parse(out.trim().split('\n').pop()!);
    assert.equal(parsed.sqliteOpen, false, 'Importing valuationService and domain routes must NOT open SQLite');
    assert.equal(parsed.sqliteInit, false);
    assert.equal(fs.existsSync(expectedDbPath), false, 'Importing valuationService must NOT create inasset.db');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4B valuation service fail-closed guard under MSSQL & companyId tenant scoping', async () => {
  const {
    loadValuationContextForAssets,
    loadValuationContextForAssetsAsync,
    resolveAssetValuationAsOf,
    resolveCloseAssetSnapshotValuation,
  } = await import('./valuationService.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4b-guard-'));
  const tmpCfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const tmpSqlitePath = path.join(tmpDir, 'must-not-open.db');

  const testProfile = {
    server: '127.0.0.1',
    port: 19996,
    database: 'AssetPlus_Mock4B',
    authMode: 'sql' as const,
    username: 'svc_test',
    password: 'ephemeral-not-real-password',
    encrypt: false,
    trustServerCertificate: true,
    connectionTimeoutMs: 1000,
    requestTimeoutMs: 2000,
  };

  try {
    await shutdownDatabaseProviders();
    saveEncryptedMssqlProfile(testProfile, undefined, tmpCfgPath);
    recordCutoverState({
      toProvider: 'mssql',
      databaseName: testProfile.database,
      actorUsername: 'test_admin',
      configPath: tmpCfgPath,
    });

    const recordedQueries: Array<{ sql: string; params: any[] }> = [];
    const mockMssql = createMockHealthyMssql();
    mockMssql.queryAll = async <T = any>(sql: string, params: any[] = []): Promise<T[]> => {
      recordedQueries.push({ sql, params });
      return [] as T[];
    };

    await initializeDatabaseProviderRegistry({
      configPath: tmpCfgPath,
      profileOverride: testProfile,
      sqliteDbPath: tmpSqlitePath,
      mssqlProviderFactory: () => mockMssql,
      skipMigrations: true,
    });

    assert.equal(getActiveDialect(), 'mssql');
    assert.equal(isSqliteConnectionOpen(), false);

    // 1. Legacy synchronous loader fails closed under MSSQL without opening SQLite
    assert.throws(
      () => loadValuationContextForAssets([101]),
      (err: any) => err instanceof DatabaseProviderUnavailableError
    );

    // 2. Unhydrated resolveAssetValuationAsOf() fails closed under MSSQL (missing profiles/disposal/adjustments)
    assert.throws(
      () => resolveAssetValuationAsOf({ id: 101, acquisition_cost: 50000 }, '2026-06-30'),
      (err: any) => err instanceof DatabaseProviderUnavailableError
    );

    // 3. Unhydrated resolveCloseAssetSnapshotValuation() fails closed under MSSQL
    assert.throws(
      () =>
        resolveCloseAssetSnapshotValuation({
          asset: { id: 101, acquisition_cost: 50000 },
          periodStart: '2025-04-01',
          periodEnd: '2026-03-31',
        }),
      (err: any) => err instanceof DatabaseProviderUnavailableError
    );

    // 4. Hydrated resolveAssetValuationAsOf() succeeds completely in memory without opening SQLite
    const hydrated = resolveAssetValuationAsOf(
      {
        id: 101,
        acquisition_cost: 120000,
        capitalization_date: '2025-01-01',
        useful_life_months: 36,
        book_method: 'SLM',
      },
      '2025-12-31',
      {
        profiles: [
          {
            id: 1,
            asset_id: 101,
            profile_revision: 1,
            effective_from: '2025-01-01',
            capitalization_date: '2025-01-01',
            depreciable_cost: 120000,
            residual_value: 0,
            useful_life_months: 36,
            book_method: 'SLM',
            depreciation_start_convention: 'NEXT_MONTH',
            depreciation_rounding: 'PER_PERIOD',
          },
        ],
        disposal: null,
        adjustments: [],
      }
    );
    assert.equal(hydrated.acquisitionCost, 120000);
    assert.equal(hydrated.accumulatedDepreciation, 36666.63);
    assert.equal(hydrated.netBookValue, 83333.37);

    // 5. Async loader with optional companyId appends tenant filter across all 3 queries
    await loadValuationContextForAssetsAsync([101, 102], mockMssql, { companyId: 7 });
    assert.equal(recordedQueries.length, 3, 'Should query profiles, disposals, and adjustments');
    for (const q of recordedQueries) {
      assert.match(q.sql, /company_id = \?/i, `Expected company_id scope in SQL: ${q.sql}`);
      assert.ok(q.params.includes(7), 'Expected companyId parameter 7');
    }

    assert.equal(isSqliteConnectionOpen(), false, 'SQLite must remain completely closed throughout MSSQL valuation');
    assert.equal(fs.existsSync(tmpSqlitePath), false, 'SQLite file must never be created during MSSQL valuation');
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

