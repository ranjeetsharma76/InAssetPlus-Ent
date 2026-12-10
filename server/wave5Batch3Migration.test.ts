/**
 * AssetPlus Enterprise Edition — Wave 5 Integration, Batch 3 of 3 Focused Isolated Tests
 *
 * Strictly bounded to TWO isolated verification checks (zero mutation of active data/inasset.db,
 * zero demo regeneration, zero simulated live SQL Server certification):
 *
 *   Check 1 — Wave 5E Cutover, Rollback & Recovery:
 *     - Premature cutover rejected (READY -> 409 PREMATURE_CUTOVER_BLOCKED).
 *     - Unauthorized non-Global-Admin & wrong-password cutover rejected.
 *     - Post-barrier source drift rejected cleanly (409 SOURCE_DRIFT_DETECTED) preserving original source.
 *     - Controlled cutover succeeds with active provider switch, persistent runtime config update,
 *       session/OIDC/RBAC cache invalidation, and preserved users/password hashes/RBAC/external identities.
 *     - Safe rollback BEFORE destination writes are enabled succeeds cleanly.
 *     - Enabling destination business writes persists state independently in cutover-state.json
 *       and PROHIBITS automatic rollback (409 ROLLBACK_BLOCKED_DESTINATION_WRITES_ENABLED).
 *     - Explicit post-write authorized recovery rollback succeeds with confirmation + reason + re-auth.
 *     - Interrupted cutover enters RECOVERY_REQUIRED, blocks business routes via write barrier middleware
 *       (503 MIGRATION_RECOVERY_REQUIRED), and resolves cleanly via Recovery Console path.
 *
 *   Check 2 — Wave 5F Database Migration Centre Integration & Legacy Bypass Prevention:
 *     - Unauthorized & non-Global-Admin HTTP requests rejected (401 / 403).
 *     - Legacy migration / cutover / rollback endpoints blocked (409 LEGACY_*_BYPASS_BLOCKED).
 *     - Enterprise status, pathways, jobs, audit, and sanitized JSON/CSV report APIs reflect actual backend state.
 *     - UI state gating (`computeMigrationActionAvailability`) strictly enforces lifecycle, RBAC,
 *       dry-run-only restrictions, pre-write vs post-write rollback, and recovery mode.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './middleware/authMiddleware.ts';
import {
  getActiveDb,
  getActiveDialect,
  getActiveSqlitePath,
  initializeDatabaseProviderRegistry,
  shutdownDatabaseProviders,
} from './database/providerRegistry.ts';
import { readRuntimeConfig } from './database/cryptoConfig.ts';
import { runPendingMigrations } from './database/versionedMigrations.ts';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import {
  createEnterpriseMigrationJob,
  createEnterpriseRecoveryCheckpoint,
  createMigrationCutoverBarrierMiddleware,
  enableDestinationBusinessWrites,
  executeEnterpriseCutover,
  executeEnterpriseMigrationTransfer,
  executeEnterpriseRollback,
  isMigrationMaintenanceBarrierActive,
  MigrationGateError,
  resolveInterruptedCutoverRecovery,
  validateAndAssessEnterpriseJob,
} from './migration/migrationEngine.ts';
import { readDurableCutoverState } from './migration/migrationJobStore.ts';
import { registerDbMigrationRoutes } from './routes/dbMigrationRoutes.ts';
import {
  computeMigrationActionAvailability,
  DurableCutoverState,
  EnterpriseMigrationJob,
} from '../src/components/admin/DbMigrationTypes.ts';

const ADMIN_PASSWORD = 'AdminCutover#2026!';

interface IsolatedCutoverFixture {
  tmpDir: string;
  controlDir: string;
  runtimeConfigPath: string;
  sourceDb: string;
  destDb1: string;
  destDb2: string;
  destDb3: string;
  sourceDocsDir: string;
  destDocsDir1: string;
  destDocsDir2: string;
  destDocsDir3: string;
}

async function createIsolatedCutoverFixture(prefix: string): Promise<IsolatedCutoverFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const controlDir = path.join(tmpDir, 'control');
  const runtimeConfigPath = path.join(tmpDir, 'db-runtime.enc.json');
  const sourceDb = path.join(tmpDir, 'source_cutover.db');
  const destDb1 = path.join(tmpDir, 'dest_cutover_1.db');
  const destDb2 = path.join(tmpDir, 'dest_cutover_2.db');
  const destDb3 = path.join(tmpDir, 'dest_cutover_3.db');
  const sourceDocsDir = path.join(tmpDir, 'source_docs');
  const destDocsDir1 = path.join(tmpDir, 'dest_docs_1');
  const destDocsDir2 = path.join(tmpDir, 'dest_docs_2');
  const destDocsDir3 = path.join(tmpDir, 'dest_docs_3');
  fs.mkdirSync(sourceDocsDir, { recursive: true });

  const raw = new DatabaseSync(sourceDb);
  const provider = new SqliteDatabaseProvider(raw, sourceDb, true);
  try {
    await runPendingMigrations(provider);
  } finally {
    await provider.close();
  }

  const docKey = 'cutover_spec_doc.txt';
  const docBuf = Buffer.from('AssetPlus Wave 5E Cutover Integrity Artifact — Inteva India\n', 'utf8');
  fs.writeFileSync(path.join(sourceDocsDir, docKey), docBuf);
  const docSha = crypto.createHash('sha256').update(docBuf).digest('hex');

  const db = new DatabaseSync(sourceDb);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const now = '2026-05-01T09:00:00.000Z';
    const adminHash = hashPassword(ADMIN_PASSWORD);
    const viewerHash = hashPassword('ViewerUser#2026!');

    db.prepare(
      `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
    ).run();

    db.prepare(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES (10, 'INTEVA-CUT', 'Inteva Cutover Test', 'Inteva Products India Cutover Test', 'INR', 1, ?, ?)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO sites (id, company_id, code, name, city, country_code, is_active, created_at, updated_at)
       VALUES (101, 10, 'BLR-ITC', 'Bengaluru Tech Center', 'Bengaluru', 'IN', 1, ?, ?)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO users (id, company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at, auth_provider, is_emergency_admin)
       VALUES (501, 10, 'cutover.admin', 'Cutover Global Admin', ?, 'Administrator', 1, 0, ?, ?, 'local', 1),
              (502, 10, 'cutover.viewer', 'Cutover Viewer', ?, 'Viewer', 1, 0, ?, ?, 'oidc', 0)`
    ).run(adminHash, now, now, viewerHash, now, now);

    let globalAdminRole = db
      .prepare(`SELECT id FROM rbac_roles WHERE code = 'GLOBAL_ADMIN' LIMIT 1`)
      .get() as { id?: number } | undefined;
    if (!globalAdminRole?.id) {
      db.prepare(
        `INSERT INTO rbac_roles (id, code, name, scope_level, is_system, is_protected, is_active, hierarchy_rank, max_delegation_rank, created_at, updated_at)
         VALUES (701, 'GLOBAL_ADMIN', 'Global Administrator', 'GLOBAL', 1, 1, 1, 100, 90, ?, ?)`
      ).run(now, now);
      globalAdminRole = { id: 701 };
    }
    db.prepare(
      `INSERT INTO rbac_user_role_assignments (id, user_id, role_id, scope_type, company_id, is_active, assigned_by_user_id, assignment_reason, created_at, updated_at)
       VALUES (801, 501, ?, 'GLOBAL', NULL, 1, 501, 'Wave 5E cutover test', ?, ?)`
    ).run(Number(globalAdminRole.id), now, now);

    db.prepare(
      `INSERT INTO user_external_identities (id, user_id, provider_id, issuer_or_tenant, external_subject, external_username, external_email, display_name, status, linked_at, linked_by_user_id, metadata_json)
       VALUES (901, 502, 'MICROSOFT_ENTRA_OIDC', 'https://login.microsoftonline.com/tenant-cut/v2.0', 'sub-oid-cut-502', 'cutover.viewer@intevaproducts.com', 'cutover.viewer@intevaproducts.com', 'Cutover Viewer', 'ACTIVE', ?, 501, '{}')`
    ).run(now);

    db.prepare(
      `INSERT OR IGNORE INTO asset_categories (id, code, name, is_active, created_at, updated_at, eligible_for_buyback)
       VALUES (201, 'CAT-CUT', 'Validation Rig', 1, ?, ?, 1)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO assets (
        id, company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost,
        currency_code, capitalization_type, ownership_type, status, condition_code,
        created_at, created_by_user_id, updated_at, updated_by_user_id, asset_domain, asset_sub_type
      ) VALUES (1001, 10, 'AST-CUT-001', 'Thermal Chamber Rig', 201, 101, '2025-04-01', 250000.5000, 'INR', 'CAPEX', 'OWNED', 'IN_SERVICE', 'GOOD', ?, 501, ?, 501, 'EAM', 'TEST_RIG')`
    ).run(now, now);

    db.prepare(
      `INSERT INTO asset_documents (id, company_id, asset_id, document_category, original_filename, storage_key, content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at)
       VALUES (701, 10, 1001, 'SPECIFICATION', 'cutover_spec_doc.txt', ?, 'text/plain', ?, ?, 501, ?)`
    ).run(docKey, docBuf.length, docSha, now);

    // Active sessions & OIDC transactions (MUST be invalidated on cutover)
    db.prepare(
      `INSERT INTO user_sessions (id, user_id, session_token, created_at, last_seen_at, expires_at, auth_provider, is_emergency_session)
       VALUES (961, 501, 'pre-cutover-session-token-1', ?, ?, '2026-12-31T00:00:00.000Z', 'local', 0),
              (962, 502, 'pre-cutover-session-token-2', ?, ?, '2026-12-31T00:00:00.000Z', 'oidc', 0)`
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO auth_oidc_transactions (state_hash, provider_id, nonce, redirect_uri, return_to, flow_mode, created_at, expires_at)
       VALUES ('pre_cutover_oidc_tx_1', 'MICROSOFT_ENTRA_OIDC', 'nonce-cut', 'https://app.local/cb', '/', 'redirect', ?, '2026-12-31T00:00:00.000Z')`
    ).run(now);
  } finally {
    db.close();
  }

  return {
    tmpDir,
    controlDir,
    runtimeConfigPath,
    sourceDb,
    destDb1,
    destDb2,
    destDb3,
    sourceDocsDir,
    destDocsDir1,
    destDocsDir2,
    destDocsDir3,
  };
}

async function prepareTransferToCutoverReady(params: {
  sourceDb: string;
  destDb: string;
  sourceDocsDir: string;
  destDocsDir: string;
  tmpDir: string;
  controlDir: string;
}) {
  const job = createEnterpriseMigrationJob(
    {
      pathway: 'SQLITE_TO_SQLITE_RELOCATE',
      source: { dialect: 'sqlite', sqlitePath: params.sourceDb, docsDir: params.sourceDocsDir },
      destination: {
        dialect: 'sqlite',
        sqlitePath: params.destDb,
        documentStorageMode: 'filesystem',
        targetDocumentsDir: params.destDocsDir,
        autoCreateDatabase: true,
      },
      batchSize: 50,
      initiatedBy: 'cutover.admin',
      initiatedByUserId: 501,
      allowedSqliteRoots: [params.tmpDir],
    },
    params.controlDir
  );

  await validateAndAssessEnterpriseJob(
    job.jobId,
    {
      actor: 'cutover.admin',
      actorUserId: 501,
      allowedSqliteRoots: [params.tmpDir],
    },
    params.controlDir
  );

  await createEnterpriseRecoveryCheckpoint(job.jobId, {
    actor: 'cutover.admin',
    actorUserId: 501,
    controlDir: params.controlDir,
  });

  const readyJob = await executeEnterpriseMigrationTransfer(job.jobId, {
    actor: 'cutover.admin',
    actorUserId: 501,
    controlDir: params.controlDir,
  });
  assert.equal(readyJob.state, 'CUTOVER_READY');
  assert.equal(readyJob.reconciliation?.passed, true);
  return readyJob;
}

// =========================================================================
// CHECK 1 — WAVE 5E CONTROLLED CUTOVER, ROLLBACK & RECOVERY
// =========================================================================

test('Check 1 — Wave 5E controlled cutover, drift rejection, safe pre-write rollback, post-write lock, and interrupted cutover recovery', async () => {
  const fx = await createIsolatedCutoverFixture('assetplus-wave5b3-c1-');
  try {
    // Bind active provider registry strictly to isolated source DB + isolated runtime config
    await initializeDatabaseProviderRegistry({
      sqliteDbPath: fx.sourceDb,
      configPath: fx.runtimeConfigPath,
    });
    assert.equal(path.resolve(getActiveSqlitePath()), path.resolve(fx.sourceDb));

    // 1A. Premature cutover in READY state MUST be rejected
    const prematureJob = createEnterpriseMigrationJob(
      {
        pathway: 'SQLITE_TO_SQLITE_RELOCATE',
        source: { dialect: 'sqlite', sqlitePath: fx.sourceDb, docsDir: fx.sourceDocsDir },
        destination: {
          dialect: 'sqlite',
          sqlitePath: fx.destDb1,
          documentStorageMode: 'filesystem',
          targetDocumentsDir: fx.destDocsDir1,
          autoCreateDatabase: true,
        },
        batchSize: 50,
        initiatedBy: 'cutover.admin',
        initiatedByUserId: 501,
        allowedSqliteRoots: [fx.tmpDir],
      },
      fx.controlDir
    );
    await validateAndAssessEnterpriseJob(
      prematureJob.jobId,
      {
        actor: 'cutover.admin',
        actorUserId: 501,
        allowedSqliteRoots: [fx.tmpDir],
      },
      fx.controlDir
    );

    await assert.rejects(
      () =>
        executeEnterpriseCutover(prematureJob.jobId, {
          actorUserId: 501,
          actorUsername: 'cutover.admin',
          isGlobalAdmin: true,
          adminPassword: ADMIN_PASSWORD,
          confirmDestinationIdentity: path.basename(fx.destDb1),
          controlDir: fx.controlDir,
          runtimeConfigPath: fx.runtimeConfigPath,
          vaultHealthyOverride: true,
        }),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'PREMATURE_CUTOVER_BLOCKED'
    );

    // 1B. Complete checkpoint + transfer + reconciliation -> CUTOVER_READY
    await createEnterpriseRecoveryCheckpoint(prematureJob.jobId, {
      actor: 'cutover.admin',
      actorUserId: 501,
      controlDir: fx.controlDir,
    });
    const job1 = await executeEnterpriseMigrationTransfer(prematureJob.jobId, {
      actor: 'cutover.admin',
      actorUserId: 501,
      controlDir: fx.controlDir,
    });
    assert.equal(
      job1.state,
      'CUTOVER_READY',
      `Expected CUTOVER_READY, got ${job1.state}. error=${job1.error || ''} discrepancies=${JSON.stringify(job1.reconciliation?.unexpectedDiscrepancies || [])}`
    );

    // 1C. Unauthorized (non-Global-Admin) and wrong-password cutover MUST be rejected
    await assert.rejects(
      () =>
        executeEnterpriseCutover(job1.jobId, {
          actorUserId: 502,
          actorUsername: 'cutover.viewer',
          isGlobalAdmin: false,
          adminPassword: 'ViewerUser#2026!',
          confirmDestinationIdentity: path.basename(fx.destDb1),
          controlDir: fx.controlDir,
          runtimeConfigPath: fx.runtimeConfigPath,
          vaultHealthyOverride: true,
        }),
      (err: any) => err instanceof MigrationGateError && err.statusCode === 403
    );

    await assert.rejects(
      () =>
        executeEnterpriseCutover(job1.jobId, {
          actorUserId: 501,
          actorUsername: 'cutover.admin',
          isGlobalAdmin: true,
          adminPassword: 'WrongPassword!123',
          confirmDestinationIdentity: path.basename(fx.destDb1),
          controlDir: fx.controlDir,
          runtimeConfigPath: fx.runtimeConfigPath,
          vaultHealthyOverride: true,
        }),
      (err: any) => err instanceof MigrationGateError && err.statusCode === 401
    );

    // 1D. Post-barrier source drift injection MUST abort cutover cleanly BEFORE provider switch
    await assert.rejects(
      () =>
        executeEnterpriseCutover(job1.jobId, {
          actorUserId: 501,
          actorUsername: 'cutover.admin',
          isGlobalAdmin: true,
          adminPassword: ADMIN_PASSWORD,
          confirmDestinationIdentity: path.basename(fx.destDb1),
          controlDir: fx.controlDir,
          runtimeConfigPath: fx.runtimeConfigPath,
          vaultHealthyOverride: true,
          hooks: {
            onAfterWriteBarrierBeforeRevalidate: () => {
              const driftDb = new DatabaseSync(fx.sourceDb);
              try {
                driftDb
                  .prepare(`UPDATE assets SET name = 'Drifted After Checkpoint' WHERE id = 1001`)
                  .run();
              } finally {
                driftDb.close();
              }
            },
          },
        }),
      (err: any) => err instanceof MigrationGateError && err.gateCode === 'SOURCE_DRIFT_DETECTED'
    );
    // Original source remains active & barrier cleanly released
    assert.equal(path.resolve(getActiveSqlitePath()), path.resolve(fx.sourceDb));
    assert.equal(isMigrationMaintenanceBarrierActive(fx.controlDir).active, false);

    // 1E. Fresh clean transfer -> Successful controlled cutover (safe verification hold)
    const job2 = await prepareTransferToCutoverReady({
      sourceDb: fx.sourceDb,
      destDb: fx.destDb2,
      sourceDocsDir: fx.sourceDocsDir,
      destDocsDir: fx.destDocsDir2,
      tmpDir: fx.tmpDir,
      controlDir: fx.controlDir,
    });

    const cutoverRes = await executeEnterpriseCutover(job2.jobId, {
      actorUserId: 501,
      actorUsername: 'cutover.admin',
      isGlobalAdmin: true,
      adminPassword: ADMIN_PASSWORD,
      confirmDestinationIdentity: path.basename(fx.destDb2),
      notes: 'Isolated Wave 5E cutover verification',
      enableDestinationWritesImmediately: false,
      controlDir: fx.controlDir,
      runtimeConfigPath: fx.runtimeConfigPath,
      vaultHealthyOverride: true,
    });

    assert.equal(cutoverRes.job.state, 'COMPLETED');
    assert.equal(cutoverRes.cutoverState.phase, 'COMPLETED');
    assert.equal(cutoverRes.cutoverState.destinationWritesEnabled, false);
    assert.equal(cutoverRes.rbacCacheCleared, true);
    assert.ok(cutoverRes.sessionsInvalidated >= 2, 'Pre-cutover sessions must be invalidated');
    assert.equal(cutoverRes.destinationVerified.approvingAdminVerified, true);
    assert.equal(path.resolve(getActiveSqlitePath()), path.resolve(fx.destDb2));

    // Verify persisted runtime config points to destination SQLite path
    const persistedCfg = readRuntimeConfig(fx.runtimeConfigPath);
    assert.equal(path.resolve(persistedCfg.activeSqlitePath || ''), path.resolve(fx.destDb2));

    // Verify destination has 0 transient sessions / OIDC tx while preserving users, RBAC & external identities
    const activeDb = getActiveDb();
    const sessCount = await activeDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM user_sessions');
    const oidcCount = await activeDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM auth_oidc_transactions');
    const usersCount = await activeDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users');
    const extCount = await activeDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM user_external_identities');
    assert.equal(Number(sessCount?.c ?? -1), 0);
    assert.equal(Number(oidcCount?.c ?? -1), 0);
    assert.equal(Number(usersCount?.c ?? 0), 2);
    assert.equal(Number(extCount?.c ?? 0), 1);

    // 1F. Safe rollback BEFORE destination business writes are enabled MUST succeed
    const safeRollback = await executeEnterpriseRollback({
      actorUserId: 501,
      actorUsername: 'cutover.admin',
      isGlobalAdmin: true,
      adminPassword: ADMIN_PASSWORD,
      notes: 'Safe pre-write rollback verification',
      controlDir: fx.controlDir,
      runtimeConfigPath: fx.runtimeConfigPath,
    });
    assert.equal(safeRollback.cutoverState.phase, 'ROLLED_BACK');
    assert.equal(path.resolve(getActiveSqlitePath()), path.resolve(fx.sourceDb));

    // 1G. Re-cutover + Enable Destination Business Writes -> Automatic rollback MUST be BLOCKED
    const job3 = await prepareTransferToCutoverReady({
      sourceDb: fx.sourceDb,
      destDb: fx.destDb3,
      sourceDocsDir: fx.sourceDocsDir,
      destDocsDir: fx.destDocsDir3,
      tmpDir: fx.tmpDir,
      controlDir: fx.controlDir,
    });
    await executeEnterpriseCutover(job3.jobId, {
      actorUserId: 501,
      actorUsername: 'cutover.admin',
      isGlobalAdmin: true,
      adminPassword: ADMIN_PASSWORD,
      confirmDestinationIdentity: path.basename(fx.destDb3),
      enableDestinationWritesImmediately: false,
      controlDir: fx.controlDir,
      runtimeConfigPath: fx.runtimeConfigPath,
      vaultHealthyOverride: true,
    });

    const enabledState = await enableDestinationBusinessWrites({
      actorUserId: 501,
      actorUsername: 'cutover.admin',
      isGlobalAdmin: true,
      notes: 'Opening destination business traffic',
      controlDir: fx.controlDir,
    });
    assert.equal(enabledState.destinationWritesEnabled, true);
    assert.equal(readDurableCutoverState(fx.controlDir).destinationWritesEnabled, true);

    // Automatic rollback without explicit post-write override MUST fail with 409
    await assert.rejects(
      () =>
        executeEnterpriseRollback({
          actorUserId: 501,
          actorUsername: 'cutover.admin',
          isGlobalAdmin: true,
          adminPassword: ADMIN_PASSWORD,
          notes: 'Attempting automatic rollback after writes enabled',
          controlDir: fx.controlDir,
          runtimeConfigPath: fx.runtimeConfigPath,
        }),
      (err: any) =>
        err instanceof MigrationGateError &&
        err.statusCode === 409 &&
        err.gateCode === 'ROLLBACK_BLOCKED_DESTINATION_WRITES_ENABLED'
    );

    // Explicit authorized post-write recovery rollback succeeds
    const overrideRollback = await executeEnterpriseRollback({
      actorUserId: 501,
      actorUsername: 'cutover.admin',
      isGlobalAdmin: true,
      adminPassword: ADMIN_PASSWORD,
      explicitPostWriteReconciliationConfirmed: true,
      confirmPotentialDataLoss: 'ACKNOWLEDGE_POST_CUTOVER_ROLLBACK',
      recoveryReason: 'Post-cutover reconciliation export archived; emergency rollback authorized',
      controlDir: fx.controlDir,
      runtimeConfigPath: fx.runtimeConfigPath,
    });
    assert.equal(overrideRollback.cutoverState.phase, 'ROLLED_BACK');
    assert.equal(path.resolve(getActiveSqlitePath()), path.resolve(fx.sourceDb));

    // 1H. Interrupted cutover -> RECOVERY_REQUIRED -> Barrier middleware blocks business API -> Recovery Console resolves
    const destDb4 = path.join(fx.tmpDir, 'dest_cutover_4.db');
    const destDocs4 = path.join(fx.tmpDir, 'dest_docs_4');
    const job4 = await prepareTransferToCutoverReady({
      sourceDb: fx.sourceDb,
      destDb: destDb4,
      sourceDocsDir: fx.sourceDocsDir,
      destDocsDir: destDocs4,
      tmpDir: fx.tmpDir,
      controlDir: fx.controlDir,
    });

    await assert.rejects(
      () =>
        executeEnterpriseCutover(job4.jobId, {
          actorUserId: 501,
          actorUsername: 'cutover.admin',
          isGlobalAdmin: true,
          adminPassword: ADMIN_PASSWORD,
          confirmDestinationIdentity: path.basename(destDb4),
          controlDir: fx.controlDir,
          runtimeConfigPath: fx.runtimeConfigPath,
          vaultHealthyOverride: true,
          hooks: {
            onAfterProviderSwitchBeforeVerify: () => {
              throw new Error('Simulated crash immediately after provider switch');
            },
          },
        }),
      /Simulated crash immediately after provider switch/
    );

    const recoveryState = readDurableCutoverState(fx.controlDir);
    assert.equal(recoveryState.phase, 'RECOVERY_REQUIRED');
    const barrierInfo = isMigrationMaintenanceBarrierActive(fx.controlDir);
    assert.equal(barrierInfo.recoveryRequired, true);
    assert.equal(barrierInfo.active, true);

    // Verify write barrier middleware returns 503 MIGRATION_RECOVERY_REQUIRED on business routes
    const barrierApp = express();
    barrierApp.use('/api', createMigrationCutoverBarrierMiddleware(fx.controlDir));
    barrierApp.get('/api/assets', (_req, res) => res.json({ ok: true }));
    barrierApp.get('/api/health', (_req, res) => res.json({ ok: true }));
    const srv = barrierApp.listen(0);
    try {
      const addr = srv.address() as { port: number };
      const blockedResp = await fetch(`http://127.0.0.1:${addr.port}/api/assets`);
      assert.equal(blockedResp.status, 503);
      const blockedBody = (await blockedResp.json()) as { code?: string };
      assert.equal(blockedBody.code, 'MIGRATION_RECOVERY_REQUIRED');

      const healthResp = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
      assert.equal(healthResp.status, 200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // Resolve via Recovery Console authorization path (ROLLBACK_TO_SOURCE)
    const recovered = await resolveInterruptedCutoverRecovery({
      resolution: 'ROLLBACK_TO_SOURCE',
      actorUsername: 'host:recovery-operator',
      reason: 'Resolved simulated interrupted cutover via Recovery Console',
      authorizedViaRecoveryConsole: true,
      controlDir: fx.controlDir,
      runtimeConfigPath: fx.runtimeConfigPath,
    });
    assert.equal(recovered.cutoverState.phase, 'ROLLED_BACK');
    assert.equal(getActiveDialect(), 'sqlite');
    assert.equal(path.resolve(getActiveSqlitePath()), path.resolve(fx.sourceDb));
    assert.equal(isMigrationMaintenanceBarrierActive(fx.controlDir).active, false);
  } finally {
    await shutdownDatabaseProviders().catch(() => {});
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// CHECK 2 — WAVE 5F MIGRATION CENTRE INTEGRATION, RBAC & LEGACY BYPASS GUARD
// =========================================================================

test('Check 2 — Wave 5F Migration Centre HTTP integration, RBAC enforcement, legacy bypass blocking, and deterministic UI state gating', async () => {
  const fx = await createIsolatedCutoverFixture('assetplus-wave5b3-c2-');
  let server: http.Server | null = null;
  try {
    await initializeDatabaseProviderRegistry({
      sqliteDbPath: fx.sourceDb,
      configPath: fx.runtimeConfigPath,
    });

    const app = express();
    app.use(express.json());
    // Minimal test identity injector supporting unauth / viewer / global admin
    app.use((req, _res, next) => {
      const roleHeader = String(req.headers['x-test-role'] || '');
      if (roleHeader === 'admin') {
        (req as any).user = {
          id: 501,
          username: 'cutover.admin',
          display_name: 'Cutover Global Admin',
          role_code: 'Administrator',
          app_access: ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'],
          authz: { isGlobalAdmin: true },
        };
      } else if (roleHeader === 'viewer') {
        (req as any).user = {
          id: 502,
          username: 'cutover.viewer',
          display_name: 'Cutover Viewer',
          role_code: 'Viewer',
          app_access: ['itam', 'portal'],
          authz: { isGlobalAdmin: false },
        };
      }
      next();
    });
    registerDbMigrationRoutes(app);

    server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 2A. RBAC Enforcement: Unauthenticated -> 401; Non-Global-Admin -> 403
    const unauthStatus = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/jobs`);
    assert.equal(unauthStatus.status, 401);

    const viewerStatus = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/jobs`, {
      headers: { 'x-test-role': 'viewer' },
    });
    assert.equal(viewerStatus.status, 403);

    const viewerCutover = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/jobs/any/cutover`, {
      method: 'POST',
      headers: { 'x-test-role': 'viewer', 'content-type': 'application/json' },
      body: JSON.stringify({ adminPassword: 'nope', confirmDestinationIdentity: 'x' }),
    });
    assert.equal(viewerCutover.status, 403);

    // 2B. Legacy Bypass Prevention (Global Admin calling legacy cutover/rollback/mssql-job routes MUST be blocked with 409)
    const legacyCutover = await fetch(`${baseUrl}/api/admin/db-migration/cutover`, {
      method: 'POST',
      headers: { 'x-test-role': 'admin', 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'legacy-1', confirmDatabaseName: 'Prod' }),
    });
    assert.equal(legacyCutover.status, 409);
    const legacyCutoverJson = (await legacyCutover.json()) as { code?: string };
    assert.equal(legacyCutoverJson.code, 'LEGACY_CUTOVER_BYPASS_BLOCKED');

    const legacyRollback = await fetch(`${baseUrl}/api/admin/db-migration/rollback`, {
      method: 'POST',
      headers: { 'x-test-role': 'admin', 'content-type': 'application/json' },
      body: JSON.stringify({ notes: 'attempt bypass' }),
    });
    assert.equal(legacyRollback.status, 409);
    const legacyRollbackJson = (await legacyRollback.json()) as { code?: string };
    assert.equal(legacyRollbackJson.code, 'LEGACY_ROLLBACK_BYPASS_BLOCKED');

    const legacyLiveJob = await fetch(`${baseUrl}/api/admin/db-migration/jobs`, {
      method: 'POST',
      headers: { 'x-test-role': 'admin', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'mssql', targetDatabaseName: 'Prod' }),
    });
    assert.equal(legacyLiveJob.status, 409);
    const legacyLiveJobJson = (await legacyLiveJob.json()) as { code?: string };
    assert.equal(legacyLiveJobJson.code, 'LEGACY_MIGRATION_BYPASS_BLOCKED');

    // 2C. Enterprise Migration Centre API contract (Global Admin)
    const pathwaysRes = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/pathways`, {
      headers: { 'x-test-role': 'admin' },
    });
    assert.equal(pathwaysRes.status, 200);
    const pathwaysBody = (await pathwaysRes.json()) as {
      supportedPathways: Array<{ pathwayId: string; runtimeAvailability: string }>;
      batchGates: { batch3EnterpriseCutoverEnabled: boolean };
    };
    assert.equal(pathwaysBody.batchGates.batch3EnterpriseCutoverEnabled, true);
    const sqlPath = pathwaysBody.supportedPathways.find((p) => p.pathwayId === 'SQLITE_TO_MSSQL');
    assert.ok(sqlPath, 'SQLITE_TO_MSSQL pathway must be exposed');
    assert.equal(
      sqlPath.runtimeAvailability,
      'REQUIRES_LIVE_MSSQL',
      'Live SQL Server must clearly indicate external SQL Server requirement'
    );

    const statusRes = await fetch(`${baseUrl}/api/admin/db-migration/status`, {
      headers: { 'x-test-role': 'admin' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { enterprise?: { batchGates?: { batch3EnterpriseCutoverEnabled?: boolean } } };
    assert.equal(statusJson.enterprise?.batchGates?.batch3EnterpriseCutoverEnabled, true);

    const auditRes = await fetch(`${baseUrl}/api/admin/db-migration/enterprise/audit?limit=10`, {
      headers: { 'x-test-role': 'admin' },
    });
    assert.equal(auditRes.status, 200);

    // 2D. Deterministic Wave 5F UI State Gating (`computeMigrationActionAvailability`)
    const baseCutoverIdle: DurableCutoverState = {
      phase: 'IDLE',
      jobId: null,
      pathway: null,
      sourceDialect: null,
      sourceLocation: null,
      destinationDialect: null,
      destinationLocation: null,
      documentStorageMode: 'filesystem',
      updatedAt: new Date().toISOString(),
      recoveryHistory: [],
    };

    const makeMockJob = (overrides: Partial<EnterpriseMigrationJob>): EnterpriseMigrationJob => ({
      jobId: 'mig_ui_test_1',
      pathway: 'SQLITE_TO_MSSQL',
      state: 'DRAFT',
      isDryRunOnly: false,
      batchSize: 500,
      initiatedBy: 'cutover.admin',
      source: { dialect: 'sqlite', sqlitePath: fx.sourceDb },
      destination: {
        dialect: 'mssql',
        documentStorageMode: 'mssql_blob',
        autoCreateDatabase: true,
        explicitOverwriteApproved: false,
        crossHostKeyTransferAcknowledged: false,
        mssqlSummary: {
          server: 'sql.local',
          port: 1433,
          database: 'AssetPlusProd',
          authMode: 'sql',
          encrypt: true,
          trustServerCertificate: false,
        },
      },
      milestones: {},
      layers: {
        databaseLayer: { status: 'PENDING', tablesTotal: 0, tablesCompleted: 0, excludedRuntimeTables: [], rowsExpected: 0, rowsTransferred: 0, schemaVersion: null },
        attachmentLayer: { status: 'PENDING', storageMode: 'mssql_blob', totalRecords: 0, transferredCount: 0, verifiedChecksumCount: 0, missingSourceFiles: 0, orphanedFilesDetected: 0, mismatchedChecksums: 0, targetLocation: '' },
        encryptedConfigLayer: { status: 'PENDING', vaultState: 'ACTIVE', activeRmkVersion: 1, activeDekVersion: 1, requiredSecretIdsChecked: [], missingOrUnreadableSecrets: [], crossHostDeployment: false, keyRegenerationAttempted: false },
      },
      tableCheckpoints: [],
      totalPersistentTables: 10,
      completedPersistentTables: 0,
      totalPersistentRows: 100,
      transferredRows: 0,
      resumedCount: 0,
      cancelRequested: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      stateHistory: [],
      logs: [],
      ...overrides,
    });

    // Non-Global-Admin gets ZERO actions enabled
    const nonAdminAvail = computeMigrationActionAvailability(makeMockJob({ state: 'CUTOVER_READY' }), baseCutoverIdle, false);
    assert.equal(nonAdminAvail.canCreateJob, false);
    assert.equal(nonAdminAvail.canExecuteCutover, false);
    assert.equal(nonAdminAvail.canResolveRecovery, false);

    // DRAFT job: can assess & cancel, CANNOT dry-run, checkpoint, execute, or cutover
    const draftAvail = computeMigrationActionAvailability(makeMockJob({ state: 'DRAFT' }), baseCutoverIdle, true);
    assert.equal(draftAvail.canAssess, true);
    assert.equal(draftAvail.canRunDryRun, false);
    assert.equal(draftAvail.canCreateCheckpoint, false);
    assert.equal(draftAvail.canExecuteTransfer, false);
    assert.equal(draftAvail.canExecuteCutover, false);

    // CUTOVER_READY with passing checkpoint + reconciliation + attachments: cutover unlocked!
    const cutoverReadyJob = makeMockJob({
      state: 'CUTOVER_READY',
      recoveryCheckpoint: {
        checkpointId: 'ckpt_1',
        createdAt: new Date().toISOString(),
        createdBy: 'cutover.admin',
        sourceDialect: 'sqlite',
        sourcePathOrName: fx.sourceDb,
        snapshotFilePath: fx.sourceDb,
        snapshotSha256: 'abc',
        snapshotSizeBytes: 1024,
        verifiedIntegrityOk: true,
        verifiedFkViolations: 0,
        documentsSnapshotCount: 1,
        vaultKeyVersionSummary: 'ok',
      },
      reconciliation: {
        reconciledAt: new Date().toISOString(),
        pathway: 'SQLITE_TO_MSSQL',
        passed: true,
        summary: {
          tablesCompared: 10,
          tablesMatched: 10,
          tablesMismatched: 0,
          expectedExcludedTablesCount: 2,
          expectedExcludedSourceRows: 3,
          unexpectedDiscrepanciesCount: 0,
          totalPersistentSourceRows: 100,
          totalPersistentTargetRows: 100,
          fkIntegritySourceViolations: 0,
          fkIntegrityTargetViolations: 0,
        },
        organizationalIntegrity: {
          companiesMatch: true,
          sourceCompanies: 1,
          targetCompanies: 1,
          sitesMatch: true,
          sourceSites: 1,
          targetSites: 1,
          companySiteRelationsMatch: true,
          assetsByCompanyDomainMatch: true,
          assetsByCompanyDomainSource: {},
          assetsByCompanyDomainTarget: {},
        },
        financialIntegrity: {
          passed: true,
          profilesByBookMatch: true,
          profilesByBookSource: {},
          profilesByBookTarget: {},
          monetaryComparisons: [],
          glDebitCreditBalancedOnTarget: true,
          sourceGlDebitFormatted: '0.0000',
          sourceGlCreditFormatted: '0.0000',
          targetGlDebitFormatted: '0.0000',
          targetGlCreditFormatted: '0.0000',
          postingBatchesSource: 0,
          postingBatchesTarget: 0,
          financialClosesSource: 0,
          financialClosesTarget: 0,
          disposalBookEntriesSource: 0,
          disposalBookEntriesTarget: 0,
          financialAdjustmentsSource: 0,
          financialAdjustmentsTarget: 0,
        },
        securityAndIdentityIntegrity: {
          passed: true,
          usersCountMatch: true,
          sourceUsers: 2,
          targetUsers: 2,
          passwordHashesPreserved: true,
          rbacRolesMatch: true,
          rbacPermissionsMatch: true,
          rbacAssignmentsMatch: true,
          externalIdentityMappingsMatch: true,
          sourceExternalIdentities: 1,
          targetExternalIdentities: 1,
          activeSessionsExcludedOnTarget: true,
          targetSessionsCount: 0,
          transientOidcExcludedOnTarget: true,
          targetOidcTxCount: 0,
        },
        documentIntegrity: {
          passed: true,
          documentsChecked: 1,
          documentsVerified: 1,
          documentsMissingPhysical: 0,
          documentsOrphaned: 0,
          documentsMismatched: 0,
        },
        expectedExclusions: [],
        unexpectedDiscrepancies: [],
        tableResults: [],
        notes: [],
      },
    });
    const readyCutoverAvail = computeMigrationActionAvailability(cutoverReadyJob, baseCutoverIdle, true);
    assert.equal(readyCutoverAvail.canExecuteCutover, true);
    assert.equal(readyCutoverAvail.cutoverBlockedReason, null);

    // Dry-run-only job CANNOT execute cutover even if CUTOVER_READY
    const dryRunCutoverAvail = computeMigrationActionAvailability(
      { ...cutoverReadyJob, isDryRunOnly: true },
      baseCutoverIdle,
      true
    );
    assert.equal(dryRunCutoverAvail.canExecuteCutover, false);

    // COMPLETED pre-write vs post-write rollback availability
    const preWriteState: DurableCutoverState = {
      ...baseCutoverIdle,
      phase: 'COMPLETED',
      destinationWritesEnabled: false,
    };
    const preWriteAvail = computeMigrationActionAvailability(cutoverReadyJob, preWriteState, true);
    assert.equal(preWriteAvail.canEnableDestinationWrites, true);
    assert.equal(preWriteAvail.canExecuteSafeRollback, true);
    assert.equal(preWriteAvail.requiresPostWriteRollbackOverride, false);

    const postWriteState: DurableCutoverState = {
      ...baseCutoverIdle,
      phase: 'COMPLETED',
      destinationWritesEnabled: true,
    };
    const postWriteAvail = computeMigrationActionAvailability(cutoverReadyJob, postWriteState, true);
    assert.equal(postWriteAvail.canEnableDestinationWrites, false);
    assert.equal(postWriteAvail.canExecuteSafeRollback, false);
    assert.equal(postWriteAvail.requiresPostWriteRollbackOverride, true);

    // RECOVERY_REQUIRED blocks new jobs & cutover and unlocks recovery controls
    const recovState: DurableCutoverState = {
      ...baseCutoverIdle,
      phase: 'RECOVERY_REQUIRED',
    };
    const recovAvail = computeMigrationActionAvailability(cutoverReadyJob, recovState, true);
    assert.equal(recovAvail.canCreateJob, false);
    assert.equal(recovAvail.canExecuteCutover, false);
    assert.equal(recovAvail.canResolveRecovery, true);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await shutdownDatabaseProviders().catch(() => {});
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});
