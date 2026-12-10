/**
 * Phase 4C Startup, Schema & Bootstrap Decoupling + Isolated Authenticated HTTP Smoke Tests
 *
 * Covers all 11 required startup/bootstrap scenarios using strictly isolated temporary
 * directories (NEVER touching operational `data/inasset.db` or active secret vault files):
 *   1. Importing `server.ts` does NOT open or create SQLite.
 *   2. Fresh SQLite installation (baseline migrations + provider-neutral required seed).
 *   3. Existing SQLite database upgrade (applies pending migrations without data loss).
 *   4. Repeated application restart (idempotent, zero duplicate seed records).
 *   5. Existing business-data preservation across restarts/upgrades.
 *   6. Missing or invalid provider configuration (fails closed).
 *   7. Failed SQL Server connection (DEGRADED_MSSQL_UNAVAILABLE, fails closed, zero SQLite open).
 *   8. Locked vault / unavailable key material under MSSQL (fails closed, zero SQLite open).
 *   9. Migration failure / corrupt checksum (fails closed, readiness gate stays blocked).
 *  10. Concurrent initialization calls (safely serialized via single in-flight promise).
 *  11. SQL Server-selected startup using safe mocked IDatabaseProvider (runs MSSQL migrations
 *      + provider-neutral bootstrap seed, zero SQLite open or file created) + Request readiness
 *      gate verification (HTTP 503 before ready / while degraded).
 *  12. Isolated authenticated HTTP smoke verification across Master Data, Assets & Card,
 *      Verification, Disposal & Buyback, Asset Import Preview & CSV Execution, Admin Backup
 *      Status, and Financial/Valuation endpoints.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

import {
  bootstrapApplicationDatabase,
  createStartupReadinessMiddleware,
  getStartupState,
  isStartupReady,
  resetStartupStateForTests,
} from './database/startupBootstrap.ts';
import {
  getActiveDb,
  getActiveDialect,
  getProviderStatus,
  isSqliteProviderInitialized,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { isSqliteConnectionOpen } from './database/sqliteConnection.ts';
import { recordCutoverState, saveEncryptedMssqlProfile } from './database/cryptoConfig.ts';
import { IDatabaseProvider, ITransactionContext } from './database/types.ts';
import { SQLITE_MIGRATIONS, computeMigrationChecksum } from './database/versionedMigrations.ts';

function createStatefulMockMssqlProvider() {
  const executedSql: string[] = [];
  const appliedMigrations: Array<{
    version: string;
    provider: string;
    name: string;
    checksum_sha256: string;
    applied_at: string;
    execution_ms: number;
    applied_by: string;
  }> = [];
  const counts: Record<string, number> = {
    currency_codes: 0,
    companies: 0,
    financial_books: 0,
    sites: 0,
    departments: 0,
    asset_categories: 0,
    asset_classes: 0,
    users: 0,
  };
  let hasSecuritySettings = false;
  let companyIdCounter = 0;

  const provider: IDatabaseProvider & {
    connect: () => Promise<void>;
    closed: boolean;
    executedSql: string[];
    appliedMigrations: typeof appliedMigrations;
    counts: typeof counts;
  } = {
    closed: false,
    executedSql,
    appliedMigrations,
    counts,
    name: 'mock-mssql-startup-4c',
    dialect: 'mssql',
    connect: async () => {},
    close: async () => {
      provider.closed = true;
    },
    tableExists: async () => true,
    columnExists: async () => true,
    indexExists: async () => true,
    listTables: async () => [],
    healthCheck: async () => ({
      dialect: 'mssql',
      connected: true,
      version: 'SQL Server 2022 (Mock 4C)',
      databaseName: 'AssetPlus_Mock4C',
      latencyMs: 1,
      tableCount: 66,
    }),
    queryAll: async <T = any>(sql: string): Promise<T[]> => {
      executedSql.push(sql);
      if (/FROM\s+schema_migrations/i.test(sql)) {
        return [...appliedMigrations] as unknown as T[];
      }
      return [] as T[];
    },
    queryOne: async <T = any>(sql: string, params: any[] = []): Promise<T | undefined> => {
      executedSql.push(sql);
      if (/sp_getapplock/i.test(sql)) {
        return { lockResult: 0 } as unknown as T;
      }
      if (/FROM\s+schema_migration_locks/i.test(sql)) {
        return undefined;
      }
      if (/FROM\s+system_security_settings/i.test(sql)) {
        return hasSecuritySettings ? ({ id: 1 } as unknown as T) : undefined;
      }
      if (/SELECT\s+id\s+FROM\s+companies/i.test(sql)) {
        return counts.companies > 0 ? ({ id: 1 } as unknown as T) : undefined;
      }
      if (/SELECT\s+id\s+FROM\s+financial_books/i.test(sql)) {
        return counts.financial_books > 0 ? ({ id: 1 } as unknown as T) : undefined;
      }
      if (/SELECT\s+id\s+FROM\s+rbac_roles/i.test(sql)) {
        return { id: 1 } as unknown as T;
      }
      if (/SELECT\s+id\s+FROM\s+rbac_permissions/i.test(sql)) {
        return { id: 1 } as unknown as T;
      }
      const countMatch = sql.match(/SELECT\s+COUNT\(\*\)\s+AS\s+count\s+FROM\s+([a-zA-Z0-9_]+)/i);
      if (countMatch) {
        const tbl = countMatch[1];
        return { count: counts[tbl] ?? 0 } as unknown as T;
      }
      void params;
      return undefined;
    },
    execute: async (sql: string, params: any[] = []) => {
      executedSql.push(sql);
      if (/INSERT\s+INTO\s+schema_migrations/i.test(sql)) {
        appliedMigrations.push({
          version: String(params[0]),
          provider: String(params[1]),
          name: String(params[2]),
          checksum_sha256: String(params[3]),
          applied_at: String(params[4]),
          execution_ms: Number(params[5] ?? 0),
          applied_by: String(params[6] ?? 'startup'),
        });
        return { rowsAffected: 1 };
      }
      if (/MERGE\s+\[dbo\]\.\[currency_codes\]/i.test(sql)) {
        counts.currency_codes++;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+system_security_settings/i.test(sql)) {
        hasSecuritySettings = true;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+financial_books/i.test(sql)) {
        counts.financial_books++;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+sites/i.test(sql)) {
        counts.sites++;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+departments/i.test(sql)) {
        counts.departments++;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+asset_categories/i.test(sql)) {
        counts.asset_categories++;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+asset_classes/i.test(sql)) {
        counts.asset_classes++;
        return { rowsAffected: 1 };
      }
      if (/INSERT\s+INTO\s+users/i.test(sql)) {
        counts.users++;
        return { rowsAffected: 1 };
      }
      return { rowsAffected: 1 };
    },
    executeInsert: async (sql: string) => {
      executedSql.push(sql);
      if (/INSERT\s+INTO\s+companies/i.test(sql)) {
        counts.companies++;
        companyIdCounter++;
        return companyIdCounter;
      }
      if (/INSERT\s+INTO\s+users/i.test(sql)) {
        counts.users++;
        return counts.users;
      }
      return 1;
    },
    execBatch: async (sql: string) => {
      executedSql.push(sql);
    },
    withTransaction: async <T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T> => {
      return fn(provider);
    },
  };
  return provider;
}

function httpRequestJson(
  port: number,
  method: string,
  reqPath: string,
  options?: { body?: any; headers?: Record<string, string> }
): Promise<{ status: number; json: any; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload).toString(),
              }
            : {}),
          ...(options?.headers || {}),
        },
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

test('Phase 4C.1 server.ts import isolation: importing server.ts never opens or creates SQLite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4c-import-'));
  const expectedDbPath = path.join(tmpDir, 'inasset.db');
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
  try {
    const out = execFileSync(
      tsxBin,
      [
        '-e',
        `
        import './server.ts';
        import { isSqliteConnectionOpen } from './server/database/sqliteConnection.ts';
        import { isSqliteProviderInitialized, getProviderStatus } from './server/database/providerRegistry.ts';
        import { getStartupState, isStartupReady } from './server/database/startupBootstrap.ts';
        console.log(JSON.stringify({
          sqliteOpen: isSqliteConnectionOpen(),
          sqliteInit: isSqliteProviderInitialized(),
          providerStatus: getProviderStatus(),
          startupState: getStartupState(),
          startupReady: isStartupReady(),
        }));
        `,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          INASSET_DATA_DIR: tmpDir,
          INASSET_SKIP_AUTO_START: 'true',
          INASSET_DISABLE_VITE: 'true',
        },
        encoding: 'utf8',
      }
    );
    const parsed = JSON.parse(out.trim().split('\n').pop()!);
    assert.equal(parsed.sqliteOpen, false, 'Importing server.ts must NOT open SQLite');
    assert.equal(parsed.sqliteInit, false);
    assert.equal(parsed.providerStatus, 'UNINITIALIZED');
    assert.equal(parsed.startupState, 'UNINITIALIZED');
    assert.equal(parsed.startupReady, false);
    assert.equal(fs.existsSync(expectedDbPath), false, 'Importing server.ts must NOT create inasset.db');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4C.2-5 fresh SQLite unprovisioned default, predictable password rejection, explicit provisioning, repeated restarts, existing DB upgrade & business-data preservation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4c-sqlite-'));
  const cfgPath = path.join(tmpDir, 'db-runtime.enc.json');
  const unprovisionedDbPath = path.join(tmpDir, 'unprovisioned.db');
  const weakPassDbPath = path.join(tmpDir, 'weakpass.db');
  const freshDbPath = path.join(tmpDir, 'fresh.db');
  const upgradeDbPath = path.join(tmpDir, 'upgrade.db');
  const strongAdminPass = 'StrongEnterpriseAdmin#2026!';

  try {
    // 0. Default fresh SQLite installation (NO initialAdminPassword, NO seedStarterOrganization):
    //    Must ONLY seed mandatory system reference data (currency_codes) & security settings.
    //    Must NEVER create synthetic demo companies or predictable/default admin accounts.
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const unprovisionedBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: unprovisionedDbPath,
      skipSecretInit: true,
    });
    assert.equal(unprovisionedBoot.state, 'READY');
    assert.equal(unprovisionedBoot.dialect, 'sqlite');
    assert.equal(unprovisionedBoot.installationMode, 'PROVISIONING_REQUIRED');
    assert.ok(unprovisionedBoot.seedSummary);
    assert.equal(unprovisionedBoot.seedSummary.seededCurrencies, 4);
    assert.equal(unprovisionedBoot.seedSummary.seededSecuritySettings, true);
    assert.equal(unprovisionedBoot.seedSummary.seededCompany, false, 'Production fresh install must NOT auto-create demo companies');
    assert.equal(unprovisionedBoot.seedSummary.seededInitialAdmin, false, 'Production fresh install must NOT auto-create predictable admin');
    assert.equal(unprovisionedBoot.seedSummary.initialAdminProvisioningRequired, true);
    assert.equal(unprovisionedBoot.seedSummary.organizationSetupRequired, true);
    const unprovDb = getActiveDb();
    assert.equal(Number((await unprovDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c), 0);
    assert.equal(Number((await unprovDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM companies'))?.c), 0);
    assert.equal(Number((await unprovDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM currency_codes'))?.c), 4);
    assert.equal(Number((await unprovDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM system_security_settings'))?.c), 1);

    // 0b. Predictable / weak initial administrator passwords MUST be rejected (fail closed)
    for (const badPass of ['InAsset@2026', 'admin123', 'password', 'short']) {
      await shutdownDatabaseProviders();
      resetStartupStateForTests();
      await assert.rejects(
        () =>
          bootstrapApplicationDatabase({
            configPath: cfgPath,
            sqliteDbPath: weakPassDbPath,
            initialAdminPassword: badPass,
            skipSecretInit: true,
          }),
        /predictable\/demonstration password|at least 15 characters/i,
        `Weak/predictable password '${badPass}' must be rejected`
      );
      assert.equal(getStartupState(), 'FAILED');
      assert.equal(isStartupReady(), false);
    }

    // 1. Fresh SQLite installation with explicit strong admin password + explicit starter organization opt-in
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const firstBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: freshDbPath,
      initialAdminPassword: strongAdminPass,
      seedStarterOrganization: true,
      skipSecretInit: true,
    });
    assert.equal(firstBoot.state, 'READY');
    assert.equal(firstBoot.dialect, 'sqlite');
    assert.equal(firstBoot.installationMode, 'FRESH_PROVISIONED');
    assert.equal(firstBoot.legacySqliteUpgradeExecuted, false);
    assert.ok(firstBoot.seedSummary);
    assert.equal(firstBoot.seedSummary.seededCurrencies, 4);
    assert.equal(firstBoot.seedSummary.seededCompany, true);
    assert.equal(firstBoot.seedSummary.seededInitialAdmin, true);
    assert.equal(firstBoot.seedSummary.initialAdminProvisioningRequired, false);
    assert.equal(firstBoot.seedSummary.organizationSetupRequired, false);
    assert.equal(isStartupReady(), true);

    const activeDb = getActiveDb();
    const firstUserCount = await activeDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users');
    const firstCompanyCount = await activeDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM companies');
    assert.equal(Number(firstUserCount?.c), 1);
    assert.equal(Number(firstCompanyCount?.c), 1);
    const adminRow = await activeDb.queryOne<{ username: string; password_hash: string; role_code: string }>(
      "SELECT username, password_hash, role_code FROM users WHERE username = 'admin'"
    );
    assert.ok(adminRow);
    assert.equal(adminRow.role_code, 'Administrator');
    assert.ok(adminRow.password_hash.startsWith('scrypt$'), 'Initial admin password must use salted scrypt hash');
    assert.ok(!adminRow.password_hash.includes(strongAdminPass), 'Plaintext password must never be stored');

    // Insert custom business record to verify preservation across restarts
    await activeDb.execute(
      `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
      [1, 'VND-KEEP', 'Preserved Enterprise Vendor', new Date().toISOString(), new Date().toISOString()]
    );

    // 2. Repeated restart on same DB -> idempotent, EXISTING_PROVISIONED, zero duplicate seeds, business data preserved
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const secondBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: freshDbPath,
      skipSecretInit: true,
    });
    assert.equal(secondBoot.state, 'READY');
    assert.equal(secondBoot.installationMode, 'EXISTING_PROVISIONED');
    assert.equal(secondBoot.seedSummary?.alreadyInitialized, true);
    assert.equal(secondBoot.seedSummary?.seededInitialAdmin, false);
    assert.equal(secondBoot.seedSummary?.seededCurrencies, 0);
    assert.equal(secondBoot.seedSummary?.initialAdminProvisioningRequired, false);
    assert.equal(secondBoot.seedSummary?.organizationSetupRequired, false);

    const dbAfterRestart = getActiveDb();
    assert.equal(Number((await dbAfterRestart.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c), 1);
    assert.equal(Number((await dbAfterRestart.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM companies'))?.c), 1);
    const preservedVendor = await dbAfterRestart.queryOne<{ name: string }>(
      "SELECT name FROM vendors WHERE vendor_code = 'VND-KEEP'"
    );
    assert.equal(preservedVendor?.name, 'Preserved Enterprise Vendor');

    // 3. Existing SQLite DB upgrade: pre-populate with baseline (2026.01.001) + custom data, missing 2026.11.002 & 2026.11.003
    //    Must classify as EXISTING_PROVISIONED (never unconfigured) and preserve existing admin/company intact.
    await shutdownDatabaseProviders();
    resetStartupStateForTests();

    const raw = new DatabaseSync(upgradeDbPath);
    const baseline = SQLITE_MIGRATIONS[0];
    raw.exec('PRAGMA foreign_keys = OFF;');
    for (const stmt of baseline.upSql) raw.exec(stmt);
    raw.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        execution_ms INTEGER NOT NULL DEFAULT 0,
        applied_by TEXT NOT NULL DEFAULT 'system'
      );
    `);
    const now = new Date().toISOString();
    raw
      .prepare(
        `INSERT INTO schema_migrations (version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        baseline.version,
        'sqlite',
        baseline.name,
        computeMigrationChecksum(baseline),
        now,
        10,
        'legacy_install'
      );
    raw.prepare("INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)").run();
    raw
      .prepare("INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at) VALUES ('EXIST', 'Existing Co', 'INR', 1, ?, ?)")
      .run(now, now);
    raw
      .prepare("INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at) VALUES (1, 'existing_admin', 'Existing Admin', 'scrypt$00$00', 'Administrator', 1, ?, ?)")
      .run(now, now);
    raw.close();

    const upgradeBoot = await bootstrapApplicationDatabase({
      configPath: cfgPath,
      sqliteDbPath: upgradeDbPath,
      initialAdminPassword: strongAdminPass,
      seedStarterOrganization: true,
      skipSecretInit: true,
    });
    assert.equal(upgradeBoot.state, 'READY');
    assert.equal(upgradeBoot.installationMode, 'EXISTING_PROVISIONED', 'Legacy populated DB must be recognized as EXISTING_PROVISIONED');
    assert.equal(upgradeBoot.seedSummary?.seededCompany, false, 'Must NOT overwrite existing company');
    assert.equal(upgradeBoot.seedSummary?.seededInitialAdmin, false, 'Must NOT add new admin when users exist');
    assert.equal(upgradeBoot.seedSummary?.initialAdminProvisioningRequired, false);
    assert.equal(upgradeBoot.seedSummary?.organizationSetupRequired, false);

    const upgradedDb = getActiveDb();
    assert.equal(await upgradedDb.tableExists('asset_document_blobs'), true, 'Upgrade must apply migration 2026.11.002');
    assert.equal(await upgradedDb.indexExists('assets', 'idx_assets_company_serial'), true, 'Upgrade must apply migration 2026.11.003');
    const existingCo = await upgradedDb.queryOne<{ name: string }>("SELECT name FROM companies WHERE code = 'EXIST'");
    assert.equal(existingCo?.name, 'Existing Co');
    const existingUser = await upgradedDb.queryOne<{ username: string }>('SELECT username FROM users');
    assert.equal(existingUser?.username, 'existing_admin');
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4C.6-10 fail-closed invalid config, failed MSSQL, locked vault, migration checksum failure, concurrent init & mocked MSSQL startup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4c-guards-'));
  const neverSqlitePath = path.join(tmpDir, 'must-never-exist.db');
  const strongAdminPass = 'StrongEnterpriseAdmin#2026!';

  const testProfile = {
    server: '127.0.0.1',
    port: 19995,
    database: 'AssetPlus_Mock4C',
    authMode: 'sql' as const,
    username: 'svc_test',
    password: 'ephemeral-not-real-password',
    encrypt: false,
    trustServerCertificate: true,
    connectionTimeoutMs: 1000,
    requestTimeoutMs: 2000,
  };

  try {
    // 6. Invalid provider configuration -> fails closed
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const invalidCfgPath = path.join(tmpDir, 'invalid-runtime.json');
    fs.writeFileSync(invalidCfgPath, JSON.stringify({ activeProvider: 'oracle' }), 'utf8');
    await assert.rejects(
      () =>
        bootstrapApplicationDatabase({
          configPath: invalidCfgPath,
          sqliteDbPath: neverSqlitePath,
          skipSecretInit: true,
        }),
      /Invalid activeProvider/i
    );
    assert.equal(getStartupState(), 'FAILED');
    assert.equal(isStartupReady(), false);
    assert.equal(isSqliteConnectionOpen(), false);
    assert.equal(fs.existsSync(neverSqlitePath), false);

    // 7. Failed MSSQL connection -> DEGRADED_MSSQL_UNAVAILABLE, fails closed, ZERO SQLite open
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const mssqlCfgPath = path.join(tmpDir, 'mssql-runtime.enc.json');
    saveEncryptedMssqlProfile(testProfile, undefined, mssqlCfgPath);
    recordCutoverState({
      toProvider: 'mssql',
      databaseName: testProfile.database,
      actorUsername: 'test_admin',
      configPath: mssqlCfgPath,
    });

    const failingMssql = createStatefulMockMssqlProvider();
    failingMssql.connect = async () => {
      throw new Error('ECONNREFUSED simulated SQL Server outage');
    };
    const degradedReport = await bootstrapApplicationDatabase({
      configPath: mssqlCfgPath,
      sqliteDbPath: neverSqlitePath,
      profileOverride: testProfile,
      mssqlProviderFactory: () => failingMssql,
      skipSecretInit: true,
    });
    assert.equal(degradedReport.state, 'DEGRADED_MSSQL_UNAVAILABLE');
    assert.equal(degradedReport.installationMode, 'UNAVAILABLE');
    assert.equal(isStartupReady(), false);
    assert.equal(getProviderStatus(), 'MSSQL_UNAVAILABLE');
    assert.equal(isSqliteConnectionOpen(), false);
    assert.equal(fs.existsSync(neverSqlitePath), false);

    // 8. Locked vault / missing credentials when MSSQL configured -> DEGRADED_MSSQL_UNAVAILABLE, ZERO SQLite open
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const lockedCfgPath = path.join(tmpDir, 'locked-mssql-runtime.enc.json');
    fs.writeFileSync(
      lockedCfgPath,
      JSON.stringify({
        version: 1,
        activeProvider: 'mssql',
        documentStorageMode: 'database',
        encryptedMssqlProfile: {
          alg: 'aes-256-gcm',
          iv: '000000000000000000000000',
          authTag: '00000000000000000000000000000000',
          ciphertext: 'deadbeef',
        },
        cutoverHistory: [],
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );
    const lockedReport = await bootstrapApplicationDatabase({
      configPath: lockedCfgPath,
      sqliteDbPath: neverSqlitePath,
      skipSecretInit: true,
    });
    assert.equal(lockedReport.state, 'DEGRADED_MSSQL_UNAVAILABLE');
    assert.equal(lockedReport.installationMode, 'UNAVAILABLE');
    assert.equal(isStartupReady(), false);
    assert.equal(isSqliteConnectionOpen(), false);
    assert.equal(fs.existsSync(neverSqlitePath), false);

    // 9. Migration failure (corrupt checksum) -> fails closed, readiness gate stays false
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const corruptDbPath = path.join(tmpDir, 'corrupt-checksum.db');
    const rawCorrupt = new DatabaseSync(corruptDbPath);
    rawCorrupt.exec(`
      CREATE TABLE schema_migrations (
        version TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        execution_ms INTEGER NOT NULL DEFAULT 0,
        applied_by TEXT NOT NULL DEFAULT 'system'
      );
      INSERT INTO schema_migrations (version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by)
      VALUES ('2026.01.001', 'sqlite', 'baseline_inasset_core_and_itam_eam', 'tampered_bad_checksum', '2026-01-01T00:00:00Z', 1, 'tamper');
    `);
    rawCorrupt.close();

    const sqliteCfgPath = path.join(tmpDir, 'sqlite-runtime.enc.json');
    const corruptReport = await bootstrapApplicationDatabase({
      configPath: sqliteCfgPath,
      sqliteDbPath: corruptDbPath,
      skipSecretInit: true,
    });
    assert.equal(corruptReport.businessApiReady, false);
    assert.equal(corruptReport.installationLifecycleState, 'RECOVERY_REQUIRED_INCOMPATIBLE_SCHEMA');
    assert.match(corruptReport.error || '', /checksum mismatch/i);
    assert.equal(getStartupState(), 'RECOVERY_REQUIRED');
    assert.equal(isStartupReady(), false);

    // 10. Concurrent initialization calls safely share a single execution without race/duplicate seeds
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const concurrentDbPath = path.join(tmpDir, 'concurrent.db');
    const [r1, r2, r3] = await Promise.all([
      bootstrapApplicationDatabase({
        configPath: sqliteCfgPath,
        sqliteDbPath: concurrentDbPath,
        initialAdminPassword: strongAdminPass,
        seedStarterOrganization: true,
        skipSecretInit: true,
      }),
      bootstrapApplicationDatabase({
        configPath: sqliteCfgPath,
        sqliteDbPath: concurrentDbPath,
        initialAdminPassword: strongAdminPass,
        seedStarterOrganization: true,
        skipSecretInit: true,
      }),
      bootstrapApplicationDatabase({
        configPath: sqliteCfgPath,
        sqliteDbPath: concurrentDbPath,
        initialAdminPassword: strongAdminPass,
        seedStarterOrganization: true,
        skipSecretInit: true,
      }),
    ]);
    assert.equal(r1, r2);
    assert.equal(r2, r3);
    assert.equal(r1.state, 'READY');
    assert.equal(r1.installationMode, 'FRESH_PROVISIONED');
    const concDb = getActiveDb();
    assert.equal(Number((await concDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users'))?.c), 1);
    assert.equal(Number((await concDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM companies'))?.c), 1);

    // 11a. SQL Server-selected startup (default unprovisioned mode) -> mandatory baseline only, ZERO demo companies, ZERO default admin
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const mockMssqlUnprov = createStatefulMockMssqlProvider();
    const mssqlUnprovBoot = await bootstrapApplicationDatabase({
      configPath: mssqlCfgPath,
      sqliteDbPath: neverSqlitePath,
      profileOverride: testProfile,
      mssqlProviderFactory: () => mockMssqlUnprov,
      skipSecretInit: true,
    });
    assert.equal(mssqlUnprovBoot.state, 'READY');
    assert.equal(mssqlUnprovBoot.installationMode, 'PROVISIONING_REQUIRED');
    assert.equal(mssqlUnprovBoot.seedSummary?.seededCurrencies, 4);
    assert.equal(mssqlUnprovBoot.seedSummary?.seededCompany, false);
    assert.equal(mssqlUnprovBoot.seedSummary?.seededInitialAdmin, false);
    assert.equal(mockMssqlUnprov.counts.users, 0);
    assert.equal(mockMssqlUnprov.counts.companies, 0);

    // 11b. SQL Server-selected startup with explicit admin + starter org -> runs MSSQL migrations + bootstrap seed with ZERO SQLite
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    const mockMssql = createStatefulMockMssqlProvider();
    const mssqlBoot = await bootstrapApplicationDatabase({
      configPath: mssqlCfgPath,
      sqliteDbPath: neverSqlitePath,
      profileOverride: testProfile,
      mssqlProviderFactory: () => mockMssql,
      initialAdminPassword: strongAdminPass,
      seedStarterOrganization: true,
      skipSecretInit: true,
    });
    assert.equal(mssqlBoot.state, 'READY');
    assert.equal(mssqlBoot.dialect, 'mssql');
    assert.equal(mssqlBoot.installationMode, 'FRESH_PROVISIONED');
    assert.equal(getActiveDialect(), 'mssql');
    assert.equal(isSqliteConnectionOpen(), false, 'Mocked MSSQL startup must NEVER open SQLite');
    assert.equal(isSqliteProviderInitialized(), false);
    assert.equal(fs.existsSync(neverSqlitePath), false, 'Mocked MSSQL startup must NEVER create SQLite file');
    assert.equal(mockMssql.appliedMigrations.length, 8, 'All 8 MSSQL migrations (including 2026.11.005–2026.11.008) must execute');
    assert.equal(mssqlBoot.seedSummary?.dialect, 'mssql');
    assert.equal(mssqlBoot.seedSummary?.seededCurrencies, 4);
    assert.equal(mssqlBoot.seedSummary?.seededCompany, true);
    assert.equal(mssqlBoot.seedSummary?.seededInitialAdmin, true);
    assert.equal(mockMssql.counts.users, 1);

    // Repeat mocked MSSQL startup -> idempotent, EXISTING_PROVISIONED, zero duplicate users
    resetStartupStateForTests();
    const mssqlReboot = await bootstrapApplicationDatabase({
      configPath: mssqlCfgPath,
      sqliteDbPath: neverSqlitePath,
      profileOverride: testProfile,
      mssqlProviderFactory: () => mockMssql,
      skipSecretInit: true,
    });
    assert.equal(mssqlReboot.state, 'READY');
    assert.equal(mssqlReboot.installationMode, 'EXISTING_PROVISIONED');
    assert.equal(mssqlReboot.seedSummary?.alreadyInitialized, true);
    assert.equal(mockMssql.counts.users, 1);
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4C.11 request readiness gate blocks ordinary business endpoints with HTTP 503 until READY', async () => {
  await shutdownDatabaseProviders();
  resetStartupStateForTests();

  const app = express();
  app.get('/api/health', (_req, res) => {
    res.status(isStartupReady() ? 200 : 503).json({ ready: isStartupReady(), state: getStartupState() });
  });
  app.use('/api', createStartupReadinessMiddleware());
  app.get('/api/assets', (_req, res) => {
    res.json({ assets: [] });
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4c-gate-'));

  try {
    // Before bootstrap: /api/assets blocked with 503 DATABASE_INITIALIZING
    const before = await httpRequestJson(port, 'GET', '/api/assets');
    assert.equal(before.status, 503);
    assert.equal(before.json?.code, 'DATABASE_INITIALIZING');

    // Health endpoint still responds without touching DB
    const healthBefore = await httpRequestJson(port, 'GET', '/api/health');
    assert.equal(healthBefore.status, 503);
    assert.equal(healthBefore.json?.ready, false);

    // Unprovisioned fresh DB: DB startup is READY, but business API remains gated (HTTP 503 PROVISIONING_REQUIRED)
    await bootstrapApplicationDatabase({
      configPath: path.join(tmpDir, 'cfg.json'),
      sqliteDbPath: path.join(tmpDir, 'gate.db'),
      skipSecretInit: true,
    });

    const unprovAfter = await httpRequestJson(port, 'GET', '/api/assets');
    assert.equal(unprovAfter.status, 503);
    assert.equal(unprovAfter.json?.code, 'PROVISIONING_REQUIRED');

    // Provision the DB with explicit strong admin password -> readiness gate opens for business APIs
    await shutdownDatabaseProviders();
    resetStartupStateForTests();
    await bootstrapApplicationDatabase({
      configPath: path.join(tmpDir, 'cfg.json'),
      sqliteDbPath: path.join(tmpDir, 'gate.db'),
      initialAdminPassword: 'GateStrongAdminPass#2026!',
      skipSecretInit: true,
    });

    const after = await httpRequestJson(port, 'GET', '/api/assets');
    assert.equal(after.status, 200);
    assert.deepEqual(after.json, { assets: [] });

    const healthAfter = await httpRequestJson(port, 'GET', '/api/health');
    assert.equal(healthAfter.status, 200);
    assert.equal(healthAfter.json?.ready, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdownDatabaseProviders().catch(() => {});
    resetStartupStateForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 3 & 4C isolated authenticated HTTP smoke suite across all 7 domain surfaces + admin security hardening (fresh temp DB, zero operational DB touch)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p4c-http-smoke-'));
  const port = 34000 + Math.floor(Math.random() * 10000);
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
  const testAdminPass = 'SmokeTestAdmin@2026!';

  const child = spawn(tsxBin, ['server.ts', '--port', String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      INASSET_DATA_DIR: tmpDir,
      INASSET_DISABLE_VITE: 'true',
      INDOZUKI_INITIAL_ADMIN_PASSWORD: testAdminPass,
      INDOZUKI_SEED_STARTER_ORG: 'true',
      INDOZUKI_MASTER_KEY: crypto.randomBytes(32).toString('hex'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString();
  });

  try {
    // Poll /api/health until READY
    const deadline = Date.now() + 20_000;
    let ready = false;
    let healthJson: any = null;
    while (Date.now() < deadline) {
      try {
        const health = await httpRequestJson(port, 'GET', '/api/health');
        if (health.status === 200 && health.json?.ready === true) {
          ready = true;
          healthJson = health.json;
          break;
        }
      } catch {
        // Server still binding
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(ready, true, `Isolated server failed to become READY. stderr: ${stderrBuf}`);
    assert.equal(healthJson?.installationMode, 'FRESH_PROVISIONED');
    assert.equal(healthJson?.initialAdminProvisioningRequired, false);
    assert.equal(healthJson?.organizationSetupRequired, false);
    assert.ok(!JSON.stringify(healthJson).includes(testAdminPass), '/api/health must never expose credentials');

    // Unauthenticated request must be rejected with 401
    const unauthRes = await httpRequestJson(port, 'GET', '/api/assets');
    assert.equal(unauthRes.status, 401);

    // Unauthenticated caller must NEVER be able to create admin accounts
    const unauthCreateUser = await httpRequestJson(port, 'POST', '/api/master/users', {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'rogue_admin', display_name: 'Rogue', role_code: 'Administrator', password: 'RoguePassword@2026!' },
    });
    assert.equal(unauthCreateUser.status, 401);

    // Authenticate as freshly bootstrapped admin
    const loginRes = await httpRequestJson(port, 'POST', '/api/auth/login', {
      body: { username: 'admin', password: testAdminPass },
    });
    assert.equal(loginRes.status, 200, `Login failed: ${loginRes.text}`);
    const token = loginRes.json?.sessionToken || loginRes.json?.token;
    assert.ok(token, 'Expected session token from /api/auth/login');
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-Requested-With': 'XMLHttpRequest',
    };

    // Security check: legacy /api/auth/switch-user must remain permanently disabled (HTTP 403)
    const switchRes = await httpRequestJson(port, 'POST', '/api/auth/switch-user', {
      headers: authHeaders,
      body: { username: 'admin' },
    });
    assert.equal(switchRes.status, 403, 'Unauthenticated/legacy switch-user must remain disabled');

    // Security check: POST /api/master/users must reject LOCAL user creation without explicit strong password
    const missingPassRes = await httpRequestJson(port, 'POST', '/api/master/users', {
      headers: authHeaders,
      body: { username: 'nopass_user', display_name: 'No Pass User', role_code: 'Viewer' },
    });
    assert.equal(missingPassRes.status, 400, `Expected 400 when LOCAL password omitted, got ${missingPassRes.status}: ${missingPassRes.text}`);

    const shortPassRes = await httpRequestJson(port, 'POST', '/api/master/users', {
      headers: authHeaders,
      body: { username: 'shortpass_user', display_name: 'Short Pass', role_code: 'Viewer', password: 'short' },
    });
    assert.equal(shortPassRes.status, 400, `Expected 400 when LOCAL password too short, got ${shortPassRes.status}`);

    // Creating a Viewer with an explicit strong password succeeds (HTTP 201), and that Viewer cannot create users (HTTP 403)
    const viewerPass = 'ViewerStrongPass#2026!';
    const createViewerRes = await httpRequestJson(port, 'POST', '/api/master/users', {
      headers: authHeaders,
      body: { username: 'smoke_viewer', display_name: 'Smoke Viewer', role_code: 'Viewer', company_id: 1, password: viewerPass },
    });
    assert.equal(createViewerRes.status, 201, `Expected 201 creating Viewer: ${createViewerRes.text}`);
    const viewerLogin = await httpRequestJson(port, 'POST', '/api/auth/login', {
      body: { username: 'smoke_viewer', password: viewerPass },
    });
    assert.equal(viewerLogin.status, 200);
    const viewerEscalation = await httpRequestJson(port, 'POST', '/api/master/users', {
      headers: {
        Authorization: `Bearer ${viewerLogin.json?.sessionToken || viewerLogin.json?.token}`,
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: { username: 'escalated_admin', display_name: 'Escalated', role_code: 'Administrator', password: 'EscPassword@2026!' },
    });
    assert.equal(viewerEscalation.status, 403, 'Non-admin user must be blocked from creating accounts');

    // 1. Master Data
    const companies = await httpRequestJson(port, 'GET', '/api/master/companies', { headers: authHeaders });
    assert.equal(companies.status, 200, companies.text);
    assert.ok(Array.isArray(companies.json) && companies.json.length >= 1);

    const sites = await httpRequestJson(port, 'GET', '/api/master/sites', { headers: authHeaders });
    assert.equal(sites.status, 200, sites.text);
    assert.ok(Array.isArray(sites.json) && sites.json.length >= 1);

    const categories = await httpRequestJson(port, 'GET', '/api/master/categories', { headers: authHeaders });
    assert.equal(categories.status, 200, categories.text);
    assert.ok(Array.isArray(categories.json) && categories.json.length >= 1);

    // 2. Asset Import Preview & Execution (creates a real asset via active provider)
    const csvContent = [
      'AssetName,Level1Category,AssetClass,Branch,DepartmentName,PurchasedDate,PurchasedPrice,CapitalizationType,BookMethod,UsefulLifeMonths,MainLocation,SubLocation',
      'Smoke Test Precision Laptop,LAPTOP,CLS-IT-COMP,HQ-MAIN,IT-OPS,2025-04-01,120000,CAPITALIZED,SLM,36,HQ Tower,Floor 3',
    ].join('\n');

    const preview = await httpRequestJson(port, 'POST', '/api/assets/import-preview', {
      headers: authHeaders,
      body: { csv_content: csvContent, company_id: companies.json[0].id },
    });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json?.summary?.validNewCount, 1, preview.text);
    assert.equal(preview.json?.summary?.errorCount, 0, preview.text);

    const execImport = await httpRequestJson(port, 'POST', '/api/assets/import-csv', {
      headers: authHeaders,
      body: { csv_content: csvContent, company_id: companies.json[0].id },
    });
    assert.equal(execImport.status, 200, execImport.text);
    assert.ok(execImport.json?.imported >= 1 || execImport.json?.importedCount >= 1 || execImport.json?.success === true);

    // 3. Assets & Asset Card (hydrated valuation)
    const assetsRes = await httpRequestJson(port, 'GET', '/api/assets', { headers: authHeaders });
    assert.equal(assetsRes.status, 200, assetsRes.text);
    const assetList = Array.isArray(assetsRes.json) ? assetsRes.json : assetsRes.json?.assets;
    assert.ok(Array.isArray(assetList) && assetList.length === 1);
    const createdAssetId = assetList[0].id;

    const cardRes = await httpRequestJson(port, 'GET', `/api/assets/${createdAssetId}/card`, {
      headers: authHeaders,
    });
    assert.equal(cardRes.status, 200, cardRes.text);
    assert.equal(cardRes.json?.asset?.id, createdAssetId);

    // 4. Verification
    const verPolicies = await httpRequestJson(port, 'GET', '/api/verification/policies', { headers: authHeaders });
    assert.equal(verPolicies.status, 200, verPolicies.text);
    const verCampaigns = await httpRequestJson(port, 'GET', '/api/verification/campaigns', { headers: authHeaders });
    assert.equal(verCampaigns.status, 200, verCampaigns.text);

    // 5. Disposal & Buyback
    const disposals = await httpRequestJson(port, 'GET', '/api/disposals', { headers: authHeaders });
    assert.equal(disposals.status, 200, disposals.text);
    const buybackEligible = await httpRequestJson(port, 'GET', '/api/buyback/eligible-assets', {
      headers: authHeaders,
    });
    assert.equal(buybackEligible.status, 200, buybackEligible.text);
    const buybackEval = await httpRequestJson(port, 'GET', `/api/buyback/evaluate/${createdAssetId}`, {
      headers: authHeaders,
    });
    assert.equal(buybackEval.status, 200, buybackEval.text);
    assert.ok(buybackEval.json?.buyback);

    // 6. Backup & Security Status
    const backups = await httpRequestJson(port, 'GET', '/api/admin/backups', { headers: authHeaders });
    assert.equal(backups.status, 200, backups.text);
    const secSettings = await httpRequestJson(port, 'GET', '/api/admin/security/settings', { headers: authHeaders });
    assert.equal(secSettings.status, 200, secSettings.text);

    // 7. Financial & Valuation
    const finSummary = await httpRequestJson(port, 'GET', '/api/financials/depreciation-summary', {
      headers: authHeaders,
    });
    assert.equal(finSummary.status, 200, finSummary.text);
    const finCalc = await httpRequestJson(port, 'GET', `/api/financials/asset/${createdAssetId}/calculation`, {
      headers: authHeaders,
    });
    assert.equal(finCalc.status, 200, finCalc.text);
    assert.ok(finCalc.json);
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
