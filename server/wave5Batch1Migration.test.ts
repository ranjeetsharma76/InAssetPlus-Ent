/**
 * AssetPlus Enterprise Edition — Wave 5 Batch 1 Focused Integration Test
 * Covers Wave 5A Runtime Integration & Wave 5B Source/Destination Config + Assessment.
 * Strictly uses isolated temp directories and synthetic SQLite fixtures (never mutates data/inasset.db).
 *
 * Run with: npx tsx --test server/wave5Batch1Migration.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { runPendingMigrations } from './database/versionedMigrations.ts';
import {
  assertEnterpriseCutoverGate,
  assertEnterpriseExecutionGate,
  cancelEnterpriseMigrationJob,
  createEnterpriseMigrationJob,
  detectAndMarkInterruptedMigrations,
  getEnterpriseMigrationControlSummary,
  getEnterpriseMigrationJob,
  MigrationGateError,
  resolveAuthorizedSqliteFilePath,
  runEnterpriseMigrationAssessment,
  startMigrationJob,
  validateAndAssessEnterpriseJob,
} from './migration/migrationEngine.ts';
import {
  acquireMigrationExecutionLock,
  listOutOfBandMigrationAuditEvents,
  releaseMigrationExecutionLock,
  saveEnterpriseMigrationJob,
  transitionMigrationJobState,
  writeDurableCutoverState,
} from './migration/migrationJobStore.ts';
import { assertValidMigrationTransition } from './migration/migrationTypes.ts';
import { registerDbMigrationRoutes } from './routes/dbMigrationRoutes.ts';

async function createIsolatedProvisionedSqlite(dbFile: string): Promise<void> {
  const raw = new DatabaseSync(dbFile);
  const provider = new SqliteDatabaseProvider(raw, dbFile, true);
  try {
    await runPendingMigrations(provider);
  } finally {
    await provider.close();
  }
}

test('1. Wave 5B SQLite path confinement blocks traversal, outside paths, and disallowed extensions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w5b1-paths-'));
  try {
    const validPath = path.join(tmpDir, 'valid_target.db');
    const resolved = resolveAuthorizedSqliteFilePath(validPath, { allowedRoots: [tmpDir] });
    assert.equal(resolved, path.resolve(validPath));

    assert.throws(
      () => resolveAuthorizedSqliteFilePath('/etc/passwd', { allowedRoots: [tmpDir] }),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'INVALID_SQLITE_EXTENSION'
    );
    assert.throws(
      () => resolveAuthorizedSqliteFilePath('/tmp/outside_untrusted.db', { allowedRoots: [tmpDir] }),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'SQLITE_PATH_OUTSIDE_AUTHORIZED_ROOT'
    );
    assert.throws(
      () => resolveAuthorizedSqliteFilePath(path.join(tmpDir, '..', 'escape.db'), { allowedRoots: [tmpDir] }),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'SQLITE_PATH_OUTSIDE_AUTHORIZED_ROOT'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. Wave 5A/5B prevents overlap, populated-destination overwrite, and unsupported schema migration', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w5b1-safety-'));
  const controlDir = path.join(tmpDir, 'control');
  const sourceDb = path.join(tmpDir, 'source.db');
  const populatedDestDb = path.join(tmpDir, 'populated_dest.db');
  const unmanagedSourceDb = path.join(tmpDir, 'unmanaged_source.db');
  const futureSchemaDb = path.join(tmpDir, 'future_schema.db');
  const cleanDestDb = path.join(tmpDir, 'clean_dest.db');

  try {
    await createIsolatedProvisionedSqlite(sourceDb);
    await createIsolatedProvisionedSqlite(populatedDestDb);
    await createIsolatedProvisionedSqlite(futureSchemaDb);

    // Seed a synthetic row in populatedDestDb
    const popRaw = new DatabaseSync(populatedDestDb);
    popRaw.exec(
      `INSERT INTO audit_logs (target_type, target_id, event_type, occurred_at, reason)
       VALUES ('SYSTEM', 1, 'POPULATED_FIXTURE', '2026-12-03T00:00:00Z', 'Populated destination fixture');`
    );
    popRaw.close();

    // Create unmanaged SQLite DB without schema_migrations
    const unmRaw = new DatabaseSync(unmanagedSourceDb);
    unmRaw.exec(`CREATE TABLE random_legacy (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO random_legacy VALUES (1, 'x');`);
    unmRaw.close();

    // Inject unsupported future schema version into futureSchemaDb
    const futRaw = new DatabaseSync(futureSchemaDb);
    futRaw.exec(
      `INSERT INTO schema_migrations (version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by)
       VALUES ('2099.01.999', 'sqlite', 'Future unsupported schema', 'deadbeef', '2099-01-01T00:00:00Z', 1, 'test')`
    );
    futRaw.close();

    // 2a. Unsupported pathway rejected
    assert.throws(
      () =>
        createEnterpriseMigrationJob(
          {
            pathway: 'SQLITE_TO_ORACLE' as any,
            source: { sqlitePath: sourceDb },
            destination: { sqlitePath: cleanDestDb },
            initiatedBy: 'test_admin',
            allowedSqliteRoots: [tmpDir],
            activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
          },
          controlDir
        ),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'UNSUPPORTED_MIGRATION_PATHWAY'
    );

    // 2b. Source/destination overlap rejected
    assert.throws(
      () =>
        createEnterpriseMigrationJob(
          {
            pathway: 'SQLITE_TO_SQLITE_RELOCATE',
            source: { sqlitePath: sourceDb },
            destination: { sqlitePath: sourceDb },
            initiatedBy: 'test_admin',
            allowedSqliteRoots: [tmpDir],
            activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
          },
          controlDir
        ),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'UNSAFE_MIGRATION_DESTINATION'
    );

    // 2c. Populated destination overwrite rejected
    assert.throws(
      () =>
        createEnterpriseMigrationJob(
          {
            pathway: 'SQLITE_TO_SQLITE_RELOCATE',
            source: { sqlitePath: sourceDb },
            destination: { sqlitePath: populatedDestDb },
            initiatedBy: 'test_admin',
            allowedSqliteRoots: [tmpDir],
            activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
          },
          controlDir
        ),
      (err: any) => err instanceof MigrationGateError && /Populated-destination overwrite/i.test(err.message)
    );

    // 2d. Missing schema_migrations ledger blocked during assessment
    const unmanagedAssess = await runEnterpriseMigrationAssessment({
      pathway: 'SQLITE_TO_SQLITE_RELOCATE',
      source: { sqlitePath: unmanagedSourceDb, docsDir: path.join(tmpDir, 'docs') },
      destination: { sqlitePath: cleanDestDb },
      allowedSqliteRoots: [tmpDir],
      activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
    });
    assert.equal(unmanagedAssess.report.overallStatus, 'BLOCKED');
    assert.ok(
      unmanagedAssess.report.findings.some((f) => f.category === 'SCHEMA_VERSION' && f.severity === 'BLOCKING')
    );

    // 2e. Unknown future schema version blocked during assessment
    const futureAssess = await runEnterpriseMigrationAssessment({
      pathway: 'SQLITE_TO_SQLITE_RELOCATE',
      source: { sqlitePath: futureSchemaDb, docsDir: path.join(tmpDir, 'docs') },
      destination: { sqlitePath: cleanDestDb },
      allowedSqliteRoots: [tmpDir],
      activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
    });
    assert.equal(futureAssess.report.overallStatus, 'BLOCKED');
    assert.ok(
      futureAssess.report.findings.some(
        (f) => f.category === 'SCHEMA_VERSION' && f.severity === 'BLOCKING' && f.summary.includes('2099.01.999')
      )
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Wave 5A durable lifecycle transitions, checkpoints, policy exclusions, audit trail & Batch 2/3 gates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w5b1-lifecycle-'));
  const controlDir = path.join(tmpDir, 'control');
  const sourceDb = path.join(tmpDir, 'source.db');
  const cleanDestDb = path.join(tmpDir, 'clean_dest.db');
  const docsDir = path.join(tmpDir, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });

  try {
    await createIsolatedProvisionedSqlite(sourceDb);

    // Create DRAFT job (persisted out-of-band)
    const draft = createEnterpriseMigrationJob(
      {
        pathway: 'SQLITE_TO_SQLITE_RELOCATE',
        source: { sqlitePath: sourceDb, docsDir },
        destination: { sqlitePath: cleanDestDb },
        batchSize: 250,
        initiatedBy: 'test_global_admin',
        initiatedByUserId: 1,
        allowedSqliteRoots: [tmpDir],
        activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
      },
      controlDir
    );
    assert.equal(draft.state, 'DRAFT');
    assert.equal(getEnterpriseMigrationJob(draft.jobId, controlDir)?.state, 'DRAFT');

    // Illegal state jump rejected
    assert.throws(() => assertValidMigrationTransition('DRAFT', 'COMPLETED'));
    assert.throws(() => assertValidMigrationTransition('READY', 'CUTOVER_IN_PROGRESS'));

    // Run Wave 5B assessment -> DRAFT -> VALIDATING -> READY
    const ready = await validateAndAssessEnterpriseJob(
      draft.jobId,
      {
        actor: 'test_global_admin',
        actorUserId: 1,
        allowedSqliteRoots: [tmpDir],
        activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
      },
      controlDir
    );
    assert.equal(ready.state, 'READY');
    assert.ok(ready.assessment);
    assert.notEqual(ready.assessment?.overallStatus, 'BLOCKED');
    assert.ok(ready.stateHistory.some((h) => h.to === 'VALIDATING'));
    assert.ok(ready.stateHistory.some((h) => h.to === 'READY'));

    // Verify excluded runtime tables marked SKIPPED_BY_POLICY in persisted checkpoints
    const sessionCp = ready.tableCheckpoints.find((c) => c.tableName === 'user_sessions');
    assert.ok(sessionCp);
    assert.equal(sessionCp.status, 'SKIPPED_BY_POLICY');
    const companyCp = ready.tableCheckpoints.find((c) => c.tableName === 'companies');
    assert.ok(companyCp);
    assert.equal(companyCp.status, 'PENDING');

    // Verify Batch 2/3 gates explicitly block unfinished execution and cutover
    assert.throws(
      () => assertEnterpriseExecutionGate(ready),
      (err: any) => err instanceof MigrationGateError && err.statusCode === 501 && err.gateCode === 'BATCH_2_SAFEGUARD_REQUIRED'
    );
    assert.throws(
      () => assertEnterpriseCutoverGate(ready),
      (err: any) => err instanceof MigrationGateError && err.statusCode === 501 && err.gateCode === 'BATCH_3_SAFEGUARD_REQUIRED'
    );

    // Safe cancellation -> CANCELLED (terminal)
    const cancelled = cancelEnterpriseMigrationJob(draft.jobId, 'test_global_admin', 'Done testing', controlDir);
    assert.equal(cancelled.state, 'CANCELLED');
    assert.throws(() => transitionMigrationJobState(cancelled, 'READY', 'test_global_admin', 'Illegal revive', controlDir));

    // Verify out-of-band audit trail captured all events without secrets
    const auditEvents = listOutOfBandMigrationAuditEvents(20, controlDir);
    assert.ok(auditEvents.length >= 3);
    assert.ok(auditEvents.some((e) => e.action === 'ENTERPRISE_JOB_CREATED'));
    assert.ok(auditEvents.some((e) => e.action === 'ENTERPRISE_ASSESSMENT_READY'));
    assert.ok(auditEvents.some((e) => e.action === 'ENTERPRISE_JOB_CANCELLED'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Wave 5A duplicate execution prevention & interruption detection mark orphaned jobs RECOVERY_REQUIRED', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w5b1-interruption-'));
  const controlDir = path.join(tmpDir, 'control');
  const sourceDb = path.join(tmpDir, 'source.db');
  const docsDir = path.join(tmpDir, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });

  try {
    await createIsolatedProvisionedSqlite(sourceDb);

    // Simulate duplicate concurrent execution guard on startMigrationJob
    const run1 = startMigrationJob(
      {
        mode: 'dry_run_verify',
        batchSize: 50,
        documentStorageMode: 'mssql_blob',
        autoCreateDatabase: true,
        sourcePath: sourceDb,
        docsDir,
        targetDatabaseName: 'InAssetDupTest',
        initiatedBy: 'test_admin',
      },
      null,
      controlDir
    );
    assert.throws(
      () =>
        startMigrationJob(
          {
            mode: 'dry_run_verify',
            batchSize: 50,
            documentStorageMode: 'mssql_blob',
            autoCreateDatabase: true,
            sourcePath: sourceDb,
            docsDir,
            targetDatabaseName: 'InAssetDupTest2',
            initiatedBy: 'test_admin',
          },
          null,
          controlDir
        ),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'DUPLICATE_MIGRATION_EXECUTION'
    );
    await run1.promise;

    // Simulate orphaned in-flight MIGRATING job + CUTOVER_IN_PROGRESS state from crashed process
    const orphanJob = createEnterpriseMigrationJob(
      {
        pathway: 'SQLITE_TO_SQLITE_RELOCATE',
        source: { sqlitePath: sourceDb, docsDir },
        destination: { sqlitePath: path.join(tmpDir, 'dest.db') },
        initiatedBy: 'test_admin',
        allowedSqliteRoots: [tmpDir],
        activeOperationalDbPath: path.join(tmpDir, 'active_runtime.db'),
      },
      controlDir
    );
    orphanJob.state = 'MIGRATING';
    saveEnterpriseMigrationJob(orphanJob, controlDir);
    acquireMigrationExecutionLock({ jobId: orphanJob.jobId, pathway: 'SQLITE_TO_SQLITE_RELOCATE', operation: 'MIGRATION' }, controlDir);
    writeDurableCutoverState(
      {
        phase: 'CUTOVER_IN_PROGRESS',
        jobId: orphanJob.jobId,
        pathway: 'SQLITE_TO_SQLITE_RELOCATE',
        sourceDialect: 'sqlite',
        sourceLocation: sourceDb,
        destinationDialect: 'sqlite',
        destinationLocation: path.join(tmpDir, 'dest.db'),
        documentStorageMode: 'filesystem',
        updatedAt: new Date().toISOString(),
        recoveryHistory: [],
      },
      controlDir
    );

    const summary = getEnterpriseMigrationControlSummary(controlDir);
    assert.equal(summary.interruptedJobsCount, 1);
    assert.equal(summary.interruptedJobIds[0], orphanJob.jobId);
    assert.equal(summary.cutoverState.phase, 'RECOVERY_REQUIRED');
    assert.equal(getEnterpriseMigrationJob(orphanJob.jobId, controlDir)?.state, 'RECOVERY_REQUIRED');
    releaseMigrationExecutionLock(orphanJob.jobId, controlDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Route authorization enforces Global Admin RBAC & exposes gated Wave 5A/5B endpoints cleanly', async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const roleHeader = req.headers['x-test-role'];
    if (roleHeader === 'GLOBAL_ADMIN') {
      (req as any).user = {
        id: 1,
        username: 'admin',
        display_name: 'Administrator',
        role_code: 'Administrator',
        allowed_apps: ['admin', 'operations', 'finance', 'itam', 'eam'],
        authz: {
          isGlobalAdmin: true,
          roles: ['GLOBAL_ADMIN'],
          permissions: ['admin.migration.manage'],
        },
      };
    } else if (roleHeader === 'NON_ADMIN') {
      (req as any).user = {
        id: 2,
        username: 'demo.viewer',
        display_name: 'Viewer',
        role_code: 'Viewer',
        allowed_apps: ['operations'],
        authz: {
          isGlobalAdmin: false,
          roles: ['AUDITOR_READONLY'],
          permissions: [],
        },
      };
    }
    next();
  });
  registerDbMigrationRoutes(app);

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/pathways`);
    assert.equal(unauth.status, 401);

    // Non-Global-Admin -> 403
    const forbidden = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/pathways`, {
      headers: { 'x-test-role': 'NON_ADMIN' },
    });
    assert.equal(forbidden.status, 403);

    // Global Admin -> 200 pathways with Batch 1/2/3 gate flags
    const pathwaysRes = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/pathways`, {
      headers: { 'x-test-role': 'GLOBAL_ADMIN' },
    });
    assert.equal(pathwaysRes.status, 200);
    const pathwaysBody: any = await pathwaysRes.json();
    assert.equal(pathwaysBody.batchGates.batch1ConfigAndAssessmentReady, true);
    assert.equal(pathwaysBody.batchGates.batch2TransferAndReconciliationEnabled, true);
    assert.equal(pathwaysBody.batchGates.batch3EnterpriseCutoverEnabled, true);
    assert.equal(pathwaysBody.supportedPathways.length, 3);

    // Global Admin -> unsupported pathway rejected with 400
    const badPathway = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'GLOBAL_ADMIN' },
      body: JSON.stringify({ pathway: 'POSTGRES_TO_MYSQL' }),
    });
    assert.equal(badPathway.status, 400);
    const badBody: any = await badPathway.json();
    assert.equal(badBody.code, 'UNSUPPORTED_MIGRATION_PATHWAY');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
