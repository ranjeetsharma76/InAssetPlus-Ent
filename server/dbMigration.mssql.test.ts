/**
 * Real Microsoft SQL Server End-to-End Integration Test Harness
 *
 * Executes a complete SQLite -> Live Microsoft SQL Server migration against a REAL
 * SQL Server instance (zero mocks), verifying:
 *  1. Real connection & privilege testing (testMssqlConnection)
 *  2. Fresh target database creation + dynamic T-SQL DDL execution (all tables, PKs, FKs, indexes)
 *  3. Batched IDENTITY_INSERT data transfer + DBCC CHECKIDENT reseeding
 *  4. VARBINARY(MAX) document transfer + SHA-256 checksum verification
 *  5. Full source-vs-destination reconciliation (row counts, PK min/max, financial sums, DBCC CHECKCONSTRAINTS)
 *  6. Live CRUD + transaction + pagination queries through SqlServerDatabaseProvider
 *
 * Activation:
 *   Set MSSQL_TEST_SERVER, MSSQL_TEST_USER, MSSQL_TEST_PASSWORD (and optional MSSQL_TEST_PORT,
 *   MSSQL_TEST_ENCRYPT, MSSQL_TEST_TRUST_SERVER_CERT) and run:
 *     npx tsx --test server/dbMigration.mssql.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SqlServerDatabaseProvider,
  testMssqlConnection,
} from './database/mssqlProvider.ts';
import {
  buildMssqlTestConfig,
  generateUniqueTestDatabaseName,
  getLiveMssqlSkipReason,
  redactMssqlSecrets,
  safeDropTrackedTestDatabase,
  trackCreatedTestDatabase,
} from './database/mssqlTestSafety.ts';
import { getAppliedMigrations } from './database/versionedMigrations.ts';
import { DB_PATH, DOCS_DIR } from './db.ts';
import { startMigrationJob } from './migration/migrationEngine.ts';

const SKIP_REASON = getLiveMssqlSkipReason();

test(
  'Live Microsoft SQL Server End-to-End Migration, Reconciliation & Provider Parity',
  { skip: SKIP_REASON },
  async () => {
    const testDbName = generateUniqueTestDatabaseName('MigE2E');
    const cfg = buildMssqlTestConfig(testDbName, {
      connectionTimeoutMs: 20000,
      requestTimeoutMs: 120000,
    });
    const tmpJobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-mssql-live-'));

    try {
      // 1. Live Connection & Privilege Test
      const connRes = await testMssqlConnection(cfg);
      assert.equal(connRes.success, true, `Live SQL Server connection failed: ${redactMssqlSecrets(connRes.error || '')}`);
      assert.equal(connRes.canCreateDatabase, true, 'Test SQL Server login must have CREATE DATABASE permission');
      console.log(`[MSSQL E2E] Version: ${connRes.serverVersion?.split('\n')[0]} | Edition: ${connRes.edition}`);

      // 2. Execute Complete Live Migration (Schema + Data + IDENTITY_INSERT + FKs + Indexes + Blobs + Reconciliation)
      trackCreatedTestDatabase(testDbName);
      const { promise } = startMigrationJob(
        {
          mode: 'mssql',
          batchSize: 500,
          documentStorageMode: 'mssql_blob',
          autoCreateDatabase: true,
          sourcePath: DB_PATH,
          docsDir: DOCS_DIR,
          targetDatabaseName: testDbName,
          initiatedBy: 'mssql_live_test_harness',
        },
        cfg,
        tmpJobsDir
      );

      const completed = await promise;
      assert.equal(completed.status, 'COMPLETED', `Live migration failed: ${redactMssqlSecrets(completed.error || '')}`);
      assert.equal(completed.reconciliation?.passed, true, 'Live reconciliation must pass 100%');
      assert.equal(completed.reconciliation?.tablesMismatched, 0);
      assert.equal(completed.reconciliation?.fkConstraintViolations, 0);
      assert.equal(completed.reconciliation?.documentsMismatched, 0);

      // 3. Verify Live Queries, Transactions & Pagination via SqlServerDatabaseProvider
      const provider = new SqlServerDatabaseProvider(cfg);
      try {
        const health = await provider.healthCheck();
        assert.equal(health.connected, true);
        assert.ok(health.tableCount >= 61);

        const appliedMigs = await getAppliedMigrations(provider);
        assert.ok(appliedMigs.length >= 2);

        const topCompanies = await provider.queryAll<any>(
          'SELECT id, code, name FROM companies ORDER BY id ASC LIMIT ?',
          [5]
        );
        assert.ok(topCompanies.length > 0);

        // Verify transaction rollback leaves zero trace
        await assert.rejects(async () => {
          await provider.withTransaction(async (tx) => {
            await tx.execute(
              `INSERT INTO audit_logs (company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
               VALUES (?, 'SYSTEM', 0, 'MSSQL_TX_ROLLBACK_TEST', 1, ?, 'Should rollback')`,
              [topCompanies[0].id, new Date().toISOString()]
            );
            throw new Error('Intentional rollback test');
          });
        });

        const rolledBackRow = await provider.queryOne<any>(
          "SELECT id FROM audit_logs WHERE event_type = 'MSSQL_TX_ROLLBACK_TEST'"
        );
        assert.equal(rolledBackRow, undefined, 'Rolled-back transaction must leave no rows in SQL Server');
      } finally {
        await provider.close();
      }
    } finally {
      // Cleanup ONLY the uniquely named tracked test database created by this run
      await safeDropTrackedTestDatabase(cfg).catch(() => {});
      fs.rmSync(tmpJobsDir, { recursive: true, force: true });
    }
  }
);
