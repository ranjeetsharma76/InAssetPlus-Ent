/**
 * Live Microsoft SQL Server Integration Test Suite (Phase 2.5)
 * Supports SQL Server 2017+ Express, Standard, Enterprise, Developer, and Azure SQL.
 *
 * Requires a REAL Microsoft SQL Server instance configured via environment variables
 * (never hardcode or commit credentials):
 *   MSSQL_TEST_SERVER     (e.g. localhost or sql-dev.corp.local)
 *   MSSQL_TEST_PORT       (default: 1433)
 *   MSSQL_TEST_INSTANCE   (optional named instance, e.g. SQLEXPRESS)
 *   MSSQL_TEST_USER       (e.g. sa or dedicated test login with CREATE DATABASE / db_owner)
 *   MSSQL_TEST_PASSWORD   (SQL login password)
 *   MSSQL_TEST_ENCRYPT    (default: true; set "false" for unencrypted local dev instances)
 *   MSSQL_TEST_TRUST_CERT (default: true for dev self-signed certs; alias MSSQL_TEST_TRUST_SERVER_CERT)
 *
 * Run with:
 *   MSSQL_TEST_SERVER=... MSSQL_TEST_USER=... MSSQL_TEST_PASSWORD=... \
 *     npx tsx --test server/mssqlIntegration.test.ts
 *
 * When MSSQL_TEST_SERVER / MSSQL_TEST_USER are unset, every live test is explicitly
 * skipped (NEVER mocked or reported as passed).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BASELINE_TABLE_NAMES } from './database/baselineSchema.ts';
import { recordCutoverState, saveEncryptedMssqlProfile } from './database/cryptoConfig.ts';
import {
  buildUpsertSql,
  concatStrings,
  dateAddDays,
  dateDiffDays,
  greatestExpr,
  leastExpr,
  paginateQuery,
  sqlParam,
  stringAgg,
  utcNowIso,
  yearMonthBucket,
} from './database/dialectSql.ts';
import {
  SqlServerDatabaseProvider,
  testMssqlConnection,
} from './database/mssqlProvider.ts';
import {
  buildMssqlTestConfig,
  createTrackedTestDatabase,
  generateUniqueTestDatabaseName,
  getLiveMssqlSkipReason,
  redactMssqlSecrets,
  safeDropTrackedTestDatabase,
  trackCreatedTestDatabase,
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
import {
  DatabaseProviderUnavailableError,
  MigrationChecksumMismatchError,
  MssqlConnectionConfig,
  SchemaMigrationDefinition,
} from './database/types.ts';
import {
  getAppliedMigrations,
  MSSQL_MIGRATIONS,
  runPendingMigrations,
  verifyAppliedMigrationChecksums,
} from './database/versionedMigrations.ts';
import { DB_PATH, DOCS_DIR } from './db.ts';
import { startMigrationJob } from './migration/migrationEngine.ts';

const SKIP_REASON = getLiveMssqlSkipReason();

// ---------------------------------------------------------------------------
// 1. Fresh Independent SQL Server Installation & Authoritative Schema Inventory
// ---------------------------------------------------------------------------
test(
  '1. Live MSSQL Fresh Installation: standalone baseline (zero SQLite), sp_getapplock concurrency, inventory & DBCC CHECKCONSTRAINTS',
  { skip: SKIP_REASON },
  async () => {
    const dbName = generateUniqueTestDatabaseName('Fresh');
    const cfg = buildMssqlTestConfig(dbName);
    let provider: SqlServerDatabaseProvider | null = null;

    try {
      const connTest = await testMssqlConnection(cfg);
      assert.equal(connTest.success, true, `SQL Server connection failed: ${redactMssqlSecrets(connTest.error || '')}`);
      assert.ok(connTest.serverVersion, 'Expected SQL Server @@VERSION');
      assert.ok(connTest.edition, 'Expected SQL Server SERVERPROPERTY(Edition)');
      console.log(`[MSSQL Live] Version: ${connTest.serverVersion.split('\n')[0]} | Edition: ${connTest.edition}`);

      const created = await createTrackedTestDatabase(cfg);
      assert.equal(created.created, true, 'Fresh ephemeral database must be created');

      provider = new SqlServerDatabaseProvider(cfg);
      await provider.connect();
      const health = await provider.healthCheck();
      assert.equal(health.connected, true);
      assert.ok(health.edition);

      // Run 3 concurrent migration runners simultaneously to exercise sp_getapplock + schema_migration_locks
      const concurrent = await Promise.all([
        runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'fresh-inst-1' }),
        runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'fresh-inst-2' }),
        runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'fresh-inst-3' }),
      ]);
      const appliedCount = concurrent.reduce((sum, r) => sum + r.applied.length, 0);
      assert.equal(appliedCount, MSSQL_MIGRATIONS.length, 'Each migration must apply exactly once across concurrent instances');

      // Authoritative schema inventory check (all 66 baseline tables + blobs + migration control tables)
      const tables = await provider.listTables();
      for (const expectedTable of BASELINE_TABLE_NAMES) {
        assert.ok(tables.includes(expectedTable), `Fresh MSSQL baseline missing table: ${expectedTable}`);
      }
      assert.equal(await provider.tableExists('asset_document_blobs'), true);
      assert.equal(await provider.tableExists('schema_migrations'), true);
      assert.equal(await provider.tableExists('schema_migration_locks'), true);

      // Verify foreign keys, unique candidate keys, composite & filtered indexes exist in SQL Server catalogs
      const fkCountRow = await provider.queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM sys.foreign_keys'
      );
      assert.ok((fkCountRow?.cnt ?? 0) >= 208, `Expected >= 208 FKs, found ${fkCountRow?.cnt}`);

      const uqCountRow = await provider.queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM sys.key_constraints WHERE type = 'UQ'"
      );
      assert.ok((uqCountRow?.cnt ?? 0) >= 35, `Expected candidate UNIQUE constraints, found ${uqCountRow?.cnt}`);

      // Verify filtered unique index predicate exists on assets.asset_tag
      const filteredIdx = await provider.queryOne<{ has_filter: boolean; filter_definition: string }>(
        `SELECT has_filter, filter_definition
         FROM sys.indexes
         WHERE name = N'idx_assets_company_asset_tag' AND object_id = OBJECT_ID(N'[dbo].[assets]')`
      );
      assert.equal(Boolean(filteredIdx?.has_filter), true);
      assert.ok(filteredIdx?.filter_definition?.includes('IS NOT NULL'));

      // Verify v2026.11.003 composite indexes
      assert.equal(await provider.indexExists('budget_forecast_items', 'idx_budget_items_fy'), true);
      assert.equal(await provider.indexExists('contracts', 'idx_contracts_site_dept'), true);
      assert.equal(await provider.indexExists('assets', 'idx_assets_company_serial'), true);

      // Verify migration records & checksums
      const applied = await getAppliedMigrations(provider);
      assert.deepEqual(
        applied.map((a) => a.version),
        MSSQL_MIGRATIONS.map((m) => m.version)
      );
      const checksumCheck = await verifyAppliedMigrationChecksums(provider);
      assert.equal(checksumCheck.valid, true);

      // Verify zero constraint violations on fresh schema
      const violations = await provider.queryAll('DBCC CHECKCONSTRAINTS WITH ALL_CONSTRAINTS');
      assert.equal(violations.length, 0);
    } finally {
      if (provider) await provider.close().catch(() => {});
      await safeDropTrackedTestDatabase(cfg).catch(() => {});
    }
  }
);

// ---------------------------------------------------------------------------
// 2. Data Types, Typed NULLs, Identity Insert/Reseed, MERGE Concurrency,
//    Transactions/Savepoints, Document Blobs, Pooling & Reconnect
// ---------------------------------------------------------------------------
test(
  '2. Live MSSQL Provider Features: types, typed NULLs, identity insert/reseed, MERGE concurrency, tx/savepoints, VARBINARY blobs & pooling',
  { skip: SKIP_REASON },
  async () => {
    const dbName = generateUniqueTestDatabaseName('Features');
    const cfg = buildMssqlTestConfig(dbName);
    let provider: SqlServerDatabaseProvider | null = null;

    try {
      await createTrackedTestDatabase(cfg);
      provider = new SqlServerDatabaseProvider(cfg);
      await provider.connect();
      await runPendingMigrations(provider, { allowDestructive: false, appliedBy: 'feature-test' });

      const now = new Date().toISOString();

      // 2a. Singleton CHECK (id = 1) insert without IDENTITY_INSERT
      await provider.execute(
        `INSERT INTO system_security_settings
           (id, session_timeout_minutes, min_password_length, require_special_char, max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [1, 60, 10, 1, 5, 15, 0, now]
      );
      const secRow = await provider.queryOne<{ id: number; min_password_length: number }>(
        'SELECT id, min_password_length FROM system_security_settings WHERE id = ?',
        [1]
      );
      assert.equal(secRow?.min_password_length, 10);

      // 2b. Primary keys, case-insensitive UNIQUE collation & composite FKs
      await provider.execute(
        'INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES (?, ?, ?, ?)',
        ['INR', 'Indian Rupee', 2, 1]
      );
      const companyId = await provider.executeInsert(
        `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['INBAN', 'Inteva Production Pvt. Ltd.', null, 'INR', 1, now, now]
      );
      assert.ok(companyId && companyId > 0);

      // Case-insensitive UNIQUE rejection ('inban' duplicates 'INBAN')
      await assert.rejects(() =>
        provider!.executeInsert(
          `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          ['inban', 'Duplicate CI', 'INR', 1, now, now]
        )
      );

      // Composite FK validation: sites(company_id, id) -> employees(company_id, site_id)
      const siteId = await provider.executeInsert(
        `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [companyId, 'BLR-01', 'Bangalore Plant', 1, now, now]
      );
      assert.ok(siteId && siteId > 0);

      // Orphan composite FK on employees(company_id, site_id) must be rejected
      await assert.rejects(() =>
        provider!.executeInsert(
          `INSERT INTO employees (company_id, employee_number, first_name, display_name, site_id, employment_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [companyId, 'EMP-BAD', 'Orphan', 'Orphan User', 999999, 'ACTIVE', now, now]
        )
      );

      // 2c. Identity Insert & Reseed
      await provider.withIdentityInsert('sites', async (tx) => {
        await tx.execute(
          `INSERT INTO sites (id, company_id, code, name, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [500, companyId, 'BLR-500', 'Explicit Identity Site', 1, now, now]
        );
      });
      const nextSiteId = await provider.executeInsert(
        `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [companyId, 'BLR-501', 'Reseeded Next Site', 1, now, now]
      );
      assert.equal(nextSiteId, 501, 'Auto-reseed after withIdentityInsert must advance IDENTITY to 501');

      // 2d. BIGINT (>32-bit), DECIMAL(18,4), BIT, DATETIME2, VARBINARY(MAX) & Typed/Untyped NULLs
      await provider.execBatch(`
        IF OBJECT_ID(N'[dbo].[phase25_types_test]', N'U') IS NULL
        CREATE TABLE [dbo].[phase25_types_test] (
          [id] INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
          [label] NVARCHAR(100) NOT NULL,
          [big_val] BIGINT NULL,
          [dec_val] DECIMAL(18,4) NULL,
          [bit_val] BIT NULL,
          [dt_val] DATETIME2 NULL,
          [bin_val] VARBINARY(MAX) NULL
        );
      `);
      const untypedNullId = await provider.executeInsert(
        'INSERT INTO phase25_types_test (label, big_val, dec_val, bit_val, dt_val, bin_val) VALUES (?, ?, ?, ?, ?, ?)',
        ['untyped-nulls', null, null, null, null, null]
      );
      assert.ok(untypedNullId && untypedNullId > 0);

      const typedNullId = await provider.executeInsert(
        'INSERT INTO phase25_types_test (label, big_val, dec_val, bit_val, dt_val, bin_val) VALUES (?, ?, ?, ?, ?, ?)',
        [
          'typed-nulls',
          sqlParam.bigint(null),
          sqlParam.decimal(null, 18, 4),
          sqlParam.bit(null),
          sqlParam.datetime(null),
          sqlParam.binary(null),
        ]
      );
      assert.ok(typedNullId && typedNullId > untypedNullId);

      const binPayload = crypto.randomBytes(4096);
      const typedValuesId = await provider.executeInsert(
        'INSERT INTO phase25_types_test (label, big_val, dec_val, bit_val, dt_val, bin_val) VALUES (?, ?, ?, ?, ?, ?)',
        [
          'typed-values',
          sqlParam.bigint('9000000000123'),
          sqlParam.decimal(123456.7891, 18, 4),
          sqlParam.bit(true),
          sqlParam.datetime('2026-11-23T00:00:00.000Z'),
          sqlParam.binary(binPayload),
        ]
      );
      const readBack = await provider.queryOne<{
        big_val: string | number;
        dec_val: number;
        bit_val: boolean | number;
        bin_val: Buffer;
      }>('SELECT big_val, dec_val, bit_val, bin_val FROM phase25_types_test WHERE id = ?', [typedValuesId]);
      assert.equal(String(readBack?.big_val), '9000000000123');
      assert.ok(Math.abs(Number(readBack?.dec_val) - 123456.7891) < 0.0001);
      assert.equal(Boolean(readBack?.bit_val), true);
      assert.equal(Buffer.compare(readBack!.bin_val, binPayload), 0);

      // 2e. MERGE WITH (HOLDLOCK) Upsert Concurrency (10 parallel upserts on same composite key)
      const upsert = buildUpsertSql('mssql', {
        table: 'asset_number_sequences',
        columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
        conflictColumns: ['company_id', 'sequence_name'],
      });
      await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          provider!.execute(
            upsert.sql,
            upsert.buildParams({
              company_id: companyId,
              sequence_name: 'CONCURRENT_SEQ',
              last_value: idx + 1,
              updated_at: now,
            })
          )
        )
      );
      const seqCount = await provider.queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM asset_number_sequences WHERE company_id = ? AND sequence_name = ?',
        [companyId, 'CONCURRENT_SEQ']
      );
      assert.equal(seqCount?.cnt, 1, 'Concurrent MERGE upserts must produce exactly 1 row without duplicates');

      // 2f. Transaction Commit, Rollback & Nested SAVE TRANSACTION Savepoints
      await assert.rejects(() =>
        provider!.withTransaction(async (tx) => {
          await tx.execute(
            'INSERT INTO phase25_types_test (label, big_val) VALUES (?, ?)',
            ['tx-rollback-row', 1]
          );
          throw new Error('force-rollback');
        })
      );
      assert.equal(
        await provider.queryOne('SELECT id FROM phase25_types_test WHERE label = ?', ['tx-rollback-row']),
        undefined
      );

      await provider.withTransaction(async (tx) => {
        await tx.execute('INSERT INTO phase25_types_test (label, big_val) VALUES (?, ?)', ['tx-outer-ok', 10]);
        try {
          await tx.withTransaction(async (sp) => {
            await sp.execute('INSERT INTO phase25_types_test (label, big_val) VALUES (?, ?)', ['tx-inner-sp-fail', 99]);
            throw new Error('force-savepoint-rollback');
          });
        } catch {
          // expected inner savepoint rollback
        }
      });
      assert.ok(await provider.queryOne('SELECT id FROM phase25_types_test WHERE label = ?', ['tx-outer-ok']));
      assert.equal(
        await provider.queryOne('SELECT id FROM phase25_types_test WHERE label = ?', ['tx-inner-sp-fail']),
        undefined
      );

      // 2g. Document Blob Insertion, Retrieval & SHA-256 Checksum Verification
      const adminUserId = await provider.executeInsert(
        `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, 'phase25_admin', 'Phase 2.5 Test Admin', 'scrypt$test$hash', 'Administrator', 1, now, now]
      );
      const catId = await provider.executeInsert(
        `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        ['IT-LAP', 'Laptops', 1, now, now]
      );
      const assetId = await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, asset_tag, name, category_id, site_id, status, currency_code, acquisition_cost, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, 'AST-0001', '', 'ThinkPad X1', catId, siteId, 'IN_STOCK', 'INR', '120000.00', now, adminUserId, now, adminUserId]
      );
      // Filtered unique index idx_assets_company_asset_tag must allow a second asset with empty/NULL asset_tag
      const asset2Id = await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, asset_tag, name, category_id, site_id, status, currency_code, acquisition_cost, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, 'AST-0002', null, 'ThinkPad X2', catId, siteId, 'IN_STOCK', 'INR', '125000.00', now, adminUserId, now, adminUserId]
      );
      assert.ok(asset2Id && asset2Id > assetId!);

      const docBytes = crypto.randomBytes(16384);
      const expectedSha = crypto.createHash('sha256').update(docBytes).digest('hex');
      const docId = await provider.executeInsert(
        `INSERT INTO asset_documents (company_id, asset_id, document_category, original_filename, storage_key, content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, assetId, 'INVOICE', 'invoice.pdf', 'phase25-invoice.pdf', 'application/pdf', docBytes.length, expectedSha, adminUserId, now]
      );
      await provider.execute(
        `INSERT INTO asset_document_blobs (document_id, storage_key, content_type, file_size_bytes, sha256_hash, blob_content, migrated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [docId, 'phase25-invoice.pdf', 'application/pdf', sqlParam.bigint(docBytes.length), expectedSha, sqlParam.binary(docBytes), now]
      );
      const blobRow = await provider.queryOne<{ sha256_hash: string; blob_content: Buffer }>(
        'SELECT sha256_hash, blob_content FROM asset_document_blobs WHERE document_id = ?',
        [docId]
      );
      assert.ok(blobRow?.blob_content);
      const actualSha = crypto.createHash('sha256').update(blobRow!.blob_content).digest('hex');
      assert.equal(actualSha, expectedSha);

      // 2h. Dialect Helpers (LIMIT 0, SELECT DISTINCT, Pagination, STRING_AGG, CONCAT, Date Math, Min/Max)
      assert.equal((await provider.queryAll('SELECT id FROM phase25_types_test ORDER BY id ASC LIMIT 0')).length, 0);
      assert.equal((await provider.queryAll('SELECT DISTINCT label FROM phase25_types_test LIMIT 2')).length, 2);
      const paged = paginateQuery('mssql', 'SELECT id, label FROM phase25_types_test', {
        orderBy: 'id ASC',
        limit: 2,
        offset: 1,
      });
      assert.equal((await provider.queryAll(paged.sql, paged.params)).length, 2);

      const dialectRow = await provider.queryOne<{
        agg: string;
        cat: string;
        nowVal: string;
        plus5: string;
        diff: number;
        ym: string;
        gt: number;
        lt: number;
      }>(`
        SELECT
          ${stringAgg('mssql', '[label]', '|', '[id] ASC')} AS agg,
          ${concatStrings('mssql', "N'A'", "N'-'", "N'B'")} AS cat,
          ${utcNowIso('mssql')} AS nowVal,
          ${dateAddDays('mssql', "N'2026-01-10'", 5)} AS plus5,
          ${dateDiffDays('mssql', "N'2026-01-10'", "N'2026-01-20'")} AS diff,
          ${yearMonthBucket('mssql', "N'2026-01-10'")} AS ym,
          ${greatestExpr('mssql', '5', '12')} AS gt,
          ${leastExpr('mssql', '5', '12')} AS lt
        FROM [dbo].[phase25_types_test]
      `);
      assert.ok(dialectRow?.agg.includes('untyped-nulls|typed-nulls'));
      assert.equal(dialectRow?.cat, 'A-B');
      assert.equal(dialectRow?.plus5, '2026-01-15');
      assert.equal(dialectRow?.diff, 10);
      assert.equal(dialectRow?.ym, '2026-01');
      assert.equal(dialectRow?.gt, 12);
      assert.equal(dialectRow?.lt, 5);

      // 2i. Connection Pooling Concurrency, Graceful Shutdown & Reconnect
      const parallelReads = await Promise.all(
        Array.from({ length: 12 }, () => provider!.queryOne<{ ok: number }>('SELECT 1 AS ok'))
      );
      assert.equal(parallelReads.every((r) => r?.ok === 1), true);
      await provider.close();
      await provider.connect();
      const postReconnect = await provider.healthCheck();
      assert.equal(postReconnect.connected, true);
    } finally {
      if (provider) await provider.close().catch(() => {});
      await safeDropTrackedTestDatabase(cfg).catch(() => {});
    }
  }
);

// ---------------------------------------------------------------------------
// 3. Versioned Schema Upgrade, Data/ID Preservation, Failed Migration Rollback & Checksums
// ---------------------------------------------------------------------------
test(
  '3. Live MSSQL Schema Upgrades: earlier version -> current + future upgrade, data/ID preservation, failed migration atomicity & checksum guard',
  { skip: SKIP_REASON },
  async () => {
    const dbName = generateUniqueTestDatabaseName('Upgrade');
    const cfg = buildMssqlTestConfig(dbName);
    let provider: SqlServerDatabaseProvider | null = null;

    try {
      await createTrackedTestDatabase(cfg);
      provider = new SqlServerDatabaseProvider(cfg);
      await provider.connect();

      // Step A: Install ONLY earlier supported schema versions (2026.01.001 + 2026.11.002)
      const earlierVersions = MSSQL_MIGRATIONS.filter((m) => m.version !== '2026.11.003');
      const initRun = await runPendingMigrations(provider, {
        allowDestructive: false,
        appliedBy: 'earlier-release',
        migrationsOverride: earlierVersions,
      });
      assert.deepEqual(initRun.applied, ['2026.01.001', '2026.11.002']);
      assert.equal(await provider.indexExists('budget_forecast_items', 'idx_budget_items_fy'), false);

      // Seed existing records with linked FKs before upgrade
      const now = new Date().toISOString();
      await provider.execute(
        'INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES (?, ?, ?, ?)',
        ['INR', 'Indian Rupee', 2, 1]
      );
      const companyId = await provider.executeInsert(
        `INSERT INTO companies (code, name, base_currency_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ['UPGCO', 'Upgrade Preservation Corp', 'INR', 1, now, now]
      );
      const siteId = await provider.executeInsert(
        `INSERT INTO sites (company_id, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [companyId, 'UPG-SITE', 'Upgrade Site', 1, now, now]
      );
      const upgUserId = await provider.executeInsert(
        `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, 'upgrade_admin', 'Upgrade Admin', 'scrypt$test$hash', 'Administrator', 1, now, now]
      );
      const catId = await provider.executeInsert(
        `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        ['UPG-CAT', 'Upgrade Category', 1, now, now]
      );
      const assetId = await provider.executeInsert(
        `INSERT INTO assets (company_id, asset_number, serial_number, name, category_id, site_id, status, currency_code, acquisition_cost, created_at, created_by_user_id, updated_at, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, 'UPG-AST-1', 'SN-UPG-001', 'Preserved Server', catId, siteId, 'IN_STOCK', 'INR', '50000.00', now, upgUserId, now, upgUserId]
      );

      // Step B: Run concurrent upgrade to current (2026.11.003) + simulated future release (2026.12.004)
      const targetMigrations: SchemaMigrationDefinition[] = [
        ...MSSQL_MIGRATIONS,
        {
          version: '2026.12.004',
          name: 'add_company_cost_center_and_tags_table',
          provider: 'mssql',
          destructive: false,
          upSql: [
            `IF COL_LENGTH(N'[dbo].[companies]', N'cost_center_code') IS NULL
            BEGIN
              ALTER TABLE [dbo].[companies] ADD [cost_center_code] NVARCHAR(64) NULL;
            END;`,
            `IF OBJECT_ID(N'[dbo].[company_tags]', N'U') IS NULL
            BEGIN
              CREATE TABLE [dbo].[company_tags] (
                [id] INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
                [company_id] INT NOT NULL,
                [tag_name] NVARCHAR(128) NOT NULL,
                CONSTRAINT [UQ_company_tags] UNIQUE ([company_id], [tag_name]),
                CONSTRAINT [FK_company_tags_company] FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]) ON DELETE CASCADE
              );
            END;`,
          ],
        },
      ];

      const upgradeRuns = await Promise.all([
        runPendingMigrations(provider, {
          allowDestructive: false,
          appliedBy: 'upgrade-node-1',
          migrationsOverride: targetMigrations,
        }),
        runPendingMigrations(provider, {
          allowDestructive: false,
          appliedBy: 'upgrade-node-2',
          migrationsOverride: targetMigrations,
        }),
      ]);
      const appliedUpgrades = upgradeRuns.flatMap((r) => r.applied).sort();
      assert.deepEqual(appliedUpgrades, ['2026.11.003', '2026.12.004']);

      // Verify existing data, IDs, relationships, indexes & columns
      const preservedAsset = await provider.queryOne<{ id: number; company_id: number; serial_number: string }>(
        'SELECT id, company_id, serial_number FROM assets WHERE id = ?',
        [assetId]
      );
      assert.equal(preservedAsset?.id, assetId);
      assert.equal(preservedAsset?.company_id, companyId);
      assert.equal(preservedAsset?.serial_number, 'SN-UPG-001');
      assert.equal(await provider.indexExists('budget_forecast_items', 'idx_budget_items_fy'), true);
      assert.equal(await provider.indexExists('contracts', 'idx_contracts_site_dept'), true);
      assert.equal(await provider.indexExists('assets', 'idx_assets_company_serial'), true);
      assert.equal(await provider.columnExists('companies', 'cost_center_code'), true);
      assert.equal(await provider.tableExists('company_tags'), true);

      // Step C: Failed migration must roll back atomically (no partial DDL, no schema_migrations entry)
      const failingMigrations: SchemaMigrationDefinition[] = [
        ...targetMigrations,
        {
          version: '2026.12.005',
          name: 'intentional_failing_migration_rollback_test',
          provider: 'mssql',
          destructive: false,
          upSql: [
            `CREATE TABLE [dbo].[partial_should_rollback] ([id] INT NOT NULL PRIMARY KEY);`,
            `RAISERROR(N'Simulated migration failure mid-script', 16, 1);`,
          ],
        },
      ];
      await assert.rejects(() =>
        runPendingMigrations(provider!, {
          allowDestructive: false,
          appliedBy: 'fail-test',
          migrationsOverride: failingMigrations,
        })
      );
      assert.equal(await provider.tableExists('partial_should_rollback'), false, 'Failed migration DDL must roll back cleanly');
      const appliedAfterFail = await getAppliedMigrations(provider);
      assert.equal(appliedAfterFail.some((m) => m.version === '2026.12.005'), false);

      // Step D: Checksum verification & tamper rejection
      const validCheck = await verifyAppliedMigrationChecksums(provider, targetMigrations);
      assert.equal(validCheck.valid, true);
      await provider.execute(
        `UPDATE schema_migrations SET checksum_sha256 = N'deadbeef' WHERE version = N'2026.11.003'`
      );
      await assert.rejects(
        () => runPendingMigrations(provider!, { allowDestructive: false, migrationsOverride: targetMigrations }),
        (err: any) => err instanceof MigrationChecksumMismatchError && err.version === '2026.11.003'
      );
    } finally {
      if (provider) await provider.close().catch(() => {});
      await safeDropTrackedTestDatabase(cfg).catch(() => {});
    }
  }
);

// ---------------------------------------------------------------------------
// 4. Dynamic SQLite-to-SQL Server Generator & Full Migration Validation
// ---------------------------------------------------------------------------
test(
  '4. Live MSSQL Dynamic Generator Validation: SQLite -> SQL Server full migration, candidate keys before composite FKs, blobs & reconciliation',
  { skip: SKIP_REASON },
  async () => {
    const dbName = generateUniqueTestDatabaseName('DynMig');
    const cfg = buildMssqlTestConfig(dbName);
    const tmpJobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p25-dynmig-'));

    try {
      trackCreatedTestDatabase(dbName);
      const { promise } = startMigrationJob(
        {
          mode: 'mssql',
          batchSize: 500,
          documentStorageMode: 'mssql_blob',
          autoCreateDatabase: true,
          sourcePath: DB_PATH,
          docsDir: DOCS_DIR,
          targetDatabaseName: dbName,
          initiatedBy: 'phase25_live_validator',
        },
        cfg,
        tmpJobsDir
      );

      const completed = await promise;
      assert.equal(
        completed.status,
        'COMPLETED',
        `Dynamic SQLite->MSSQL migration failed: ${redactMssqlSecrets(completed.error || '')}`
      );
      assert.equal(completed.reconciliation?.passed, true, 'Live dynamic migration reconciliation must pass 100%');
      assert.equal(completed.reconciliation?.tablesMismatched, 0);
      assert.equal(completed.reconciliation?.fkConstraintViolations, 0);
      assert.equal(completed.reconciliation?.documentsMismatched, 0);
    } finally {
      await safeDropTrackedTestDatabase(cfg).catch(() => {});
      fs.rmSync(tmpJobsDir, { recursive: true, force: true });
    }
  }
);

// ---------------------------------------------------------------------------
// 5. Provider Failure (MSSQL_UNAVAILABLE), Zero Silent Fallback, Recovery & Explicit Rollback
// ---------------------------------------------------------------------------
test(
  '5. Live MSSQL Provider Failure & Recovery: MSSQL_UNAVAILABLE blocks writes, recovers cleanly on reconnect, explicit admin rollback to SQLite',
  { skip: SKIP_REASON },
  async () => {
    const dbName = generateUniqueTestDatabaseName('Recovery');
    const liveCfg = buildMssqlTestConfig(dbName);
    const unreachableCfg = buildMssqlTestConfig(dbName, {
      server: '127.0.0.1',
      port: 19999,
      instanceName: undefined,
      connectionTimeoutMs: 2500,
    });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p25-provrec-'));
    const tmpCfgPath = path.join(tmpDir, 'db-runtime.enc.json');

    try {
      await createTrackedTestDatabase(liveCfg);

      // Persist cutover state pointing to MSSQL in isolated temp runtime config
      saveEncryptedMssqlProfile(unreachableCfg, undefined, tmpCfgPath);
      recordCutoverState({
        toProvider: 'mssql',
        databaseName: dbName,
        actorUsername: 'phase25-test',
        configPath: tmpCfgPath,
      });

      // Step A: Unreachable SQL Server MUST enter MSSQL_UNAVAILABLE (NEVER silently fall back to SQLite)
      await initializeDatabaseProviderRegistry({ configPath: tmpCfgPath, profileOverride: unreachableCfg });
      assert.equal(getProviderStatus(), 'MSSQL_UNAVAILABLE');
      assert.equal(getActiveDialect(), 'mssql');
      assert.ok(getLastProviderInitError());
      assert.throws(() => getActiveDb(), (err: any) => err instanceof DatabaseProviderUnavailableError);

      // Step B: Restore connectivity -> provider recovers cleanly to READY on live SQL Server
      await initializeDatabaseProviderRegistry({ configPath: tmpCfgPath, profileOverride: liveCfg });
      assert.equal(getProviderStatus(), 'READY');
      assert.equal(getActiveDialect(), 'mssql');
      assert.equal(getLastProviderInitError(), null);
      const activeHealth = await getActiveDb().healthCheck();
      assert.equal(activeHealth.connected, true);
      assert.equal(activeHealth.dialect, 'mssql');

      // Step C: Explicit Administrator rollback switches back to SQLite cleanly
      await rollbackToSqliteProvider({
        actorUsername: 'phase25-admin',
        notes: 'Phase 2.5 recovery verification rollback',
        configPath: tmpCfgPath,
      });
      assert.equal(getProviderStatus(), 'READY');
      assert.equal(getActiveDialect(), 'sqlite');
    } finally {
      await shutdownDatabaseProviders().catch(() => {});
      await initializeDatabaseProviderRegistry().catch(() => {});
      await safeDropTrackedTestDatabase(liveCfg).catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
