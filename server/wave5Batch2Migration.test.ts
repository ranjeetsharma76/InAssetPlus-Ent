/**
 * AssetPlus Enterprise Edition — Wave 5 Integration, Batch 2 of 3 Focused Isolated Tests
 *
 * Strictly bounded isolated checks (no mutation of data/inasset.db, no Inteva demo regeneration,
 * no simulated live SQL Server claims):
 *   Check 1 — Checkpointed transfer, crash-between-commit-and-checkpoint interruption,
 *             resume without duplicates, staging dry-run, populated-destination guard, and
 *             Batch 3 cutover gate preservation.
 *   Check 2 — Deterministic financial reconciliation (exact BigInt 4dp arithmetic, GL balance),
 *             security/identity preservation (password hashes, RBAC, external identities,
 *             excluded transient sessions/OIDC), attachment SHA-256 integrity, and rejection
 *             of financial tamper, GL imbalance, attachment tamper, and source drift.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { runPendingMigrations } from './database/versionedMigrations.ts';
import {
  assertEnterpriseCutoverGate,
  createEnterpriseMigrationJob,
  createEnterpriseRecoveryCheckpoint,
  detectAndMarkInterruptedMigrations,
  executeEnterpriseMigrationTransfer,
  getEnterpriseMigrationJob,
  MigrationGateError,
  parseDecimalToScaledBigInt,
  reconcileEnterpriseJob,
  runEnterpriseDryRun,
  validateAndAssessEnterpriseJob,
} from './migration/migrationEngine.ts';
import {
  acquireMigrationExecutionLock,
  registerRunningJobPromise,
  releaseMigrationExecutionLock,
  saveEnterpriseMigrationJob,
} from './migration/migrationJobStore.ts';

interface IsolatedFixture {
  tmpDir: string;
  controlDir: string;
  sourceDb: string;
  destDb: string;
  activeOpDb: string;
  sourceDocsDir: string;
  destDocsDir: string;
  doc1StorageKey: string;
  doc2StorageKey: string;
}

async function buildIsolatedEnterpriseFixture(prefix: string): Promise<IsolatedFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const controlDir = path.join(tmpDir, 'control');
  const sourceDb = path.join(tmpDir, 'source_isolated.db');
  const destDb = path.join(tmpDir, 'dest_isolated.db');
  const activeOpDb = path.join(tmpDir, 'active_operational.db');
  const sourceDocsDir = path.join(tmpDir, 'source_docs');
  const destDocsDir = path.join(tmpDir, 'dest_docs');
  fs.mkdirSync(sourceDocsDir, { recursive: true });

  // Provision full real AssetPlus SQLite schema using versioned migrations
  const raw = new DatabaseSync(sourceDb);
  const provider = new SqliteDatabaseProvider(raw, sourceDb, true);
  try {
    await runPendingMigrations(provider);
  } finally {
    await provider.close();
  }

  // Create two verified attachment files (including Unicode text + binary bytes)
  const doc1StorageKey = 'doc_unicode_spec.txt';
  const doc2StorageKey = 'doc_binary_cert.bin';
  const doc1Buf = Buffer.from('Inteva Products India — इंटेवा बेंगलुरु — CAD/CAE Spec v2.4\n', 'utf8');
  const doc2Buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f, 0xff]);
  fs.writeFileSync(path.join(sourceDocsDir, doc1StorageKey), doc1Buf);
  fs.writeFileSync(path.join(sourceDocsDir, doc2StorageKey), doc2Buf);
  const doc1Sha = crypto.createHash('sha256').update(doc1Buf).digest('hex');
  const doc2Sha = crypto.createHash('sha256').update(doc2Buf).digest('hex');

  const db = new DatabaseSync(sourceDb);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const now = '2026-04-15T10:30:00.000Z';

    // Currency
    db.prepare(
      `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
    ).run();

    // Company + 2 Sites
    db.prepare(
      `INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES (10, 'INTEVA-ISO', 'Inteva Isolated Test', 'Inteva Products India — परीक्षण', 'INR', 1, ?, ?)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO sites (id, company_id, code, name, city, country_code, is_active, created_at, updated_at)
       VALUES (101, 10, 'BLR-ITC', 'Bengaluru Tech Center — बेंगलुरु', 'Bengaluru', 'IN', 1, ?, ?),
              (102, 10, 'PUN-MFG', 'Chakan Plant Pune', 'Pune', 'IN', 1, ?, ?)`
    ).run(now, now, now, now);

    // Users with preserved password hashes (explicit IDs to verify identity preservation)
    const adminHash = 'scrypt$isolatedsalt001$9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const finHash = 'scrypt$isolatedsalt002$4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a';
    db.prepare(
      `INSERT INTO users (id, company_id, username, display_name, password_hash, role_code, is_active, failed_login_count, created_at, updated_at, auth_provider, is_emergency_admin)
       VALUES (501, 10, 'iso.admin', 'Isolated Admin', ?, 'Administrator', 1, 0, ?, ?, 'local', 1),
              (502, 10, 'iso.finance', 'Finance Controller — वित्त', ?, 'Finance', 1, 0, ?, ?, 'oidc', 0)`
    ).run(adminHash, now, now, finHash, now, now);

    // Ensure RBAC role + assignment + external identity mapping
    const roleRow = db.prepare(`SELECT id FROM rbac_roles ORDER BY id ASC LIMIT 1`).get() as { id?: number } | undefined;
    let roleId = roleRow?.id;
    if (!roleId) {
      db.prepare(
        `INSERT INTO rbac_roles (id, code, name, scope_level, is_system, is_protected, is_active, hierarchy_rank, max_delegation_rank, created_at, updated_at)
         VALUES (701, 'ISO_GLOBAL_ADMIN', 'Isolated Global Admin', 'GLOBAL', 1, 1, 1, 100, 90, ?, ?)`
      ).run(now, now);
      roleId = 701;
    }
    db.prepare(
      `INSERT INTO rbac_user_role_assignments (id, user_id, role_id, scope_type, company_id, is_active, assigned_by_user_id, assignment_reason, created_at, updated_at)
       VALUES (801, 501, ?, 'GLOBAL', NULL, 1, 501, 'Wave 5B/5C RBAC test', ?, ?)`
    ).run(roleId, now, now);

    db.prepare(
      `INSERT INTO user_external_identities (id, user_id, provider_id, issuer_or_tenant, external_subject, external_username, external_email, display_name, status, linked_at, linked_by_user_id, metadata_json)
       VALUES (901, 502, 'MICROSOFT_ENTRA_OIDC', 'https://login.microsoftonline.com/tenant-iso/v2.0', 'sub-oid-502', 'iso.finance@intevaproducts.com', 'iso.finance@intevaproducts.com', 'Finance Controller', 'ACTIVE', ?, 501, '{"amr":["mfa"]}')`
    ).run(now);

    // Asset Category
    db.prepare(
      `INSERT OR IGNORE INTO asset_categories (id, code, name, is_active, created_at, updated_at, eligible_for_buyback)
       VALUES (201, 'CAT-ISO', 'Precision Equipment', 1, ?, ?, 1)`
    ).run(now, now);

    // 5 Assets across 2 sites & 3 domains (GENERAL, ITAM, EAM) with exact 4dp decimals + Unicode
    const assetRows = [
      [1001, 10, 'AST-ISO-001', 'CNC Stamping Press — 日本語', 201, 101, '2025-04-01', 125000.1234, 'GENERAL', 'MACHINERY'],
      [1002, 10, 'AST-ISO-002', 'CAD Workstation — बेंगलुरु', 201, 101, '2025-05-10', 84500.2500, 'ITAM', 'WORKSTATION'],
      [1003, 10, 'AST-ISO-003', 'Robotic Weld Cell', 201, 102, '2025-06-15', 450000.5555, 'EAM', 'PRODUCTION_LINE'],
      [1004, 10, 'AST-ISO-004', 'Door Latch Test Rig Café', 201, 102, '2025-07-01', 0.1, 'EAM', 'TEST_RIG'],
      [1005, 10, 'AST-ISO-005', 'Calibration Sensor Pack', 201, 101, '2025-08-20', 0.2, 'ITAM', 'SENSOR'],
    ] as const;

    const insAsset = db.prepare(
      `INSERT INTO assets (
        id, company_id, asset_number, name, category_id, site_id, acquisition_date, acquisition_cost,
        currency_code, capitalization_type, ownership_type, status, condition_code,
        created_at, created_by_user_id, updated_at, updated_by_user_id, asset_domain, asset_sub_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPEX', 'OWNED', 'IN_SERVICE', 'GOOD', ?, 501, ?, 501, ?, ?)`
    );
    for (const a of assetRows) {
      insAsset.run(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], now, now, a[8], a[9]);
    }

    // Financial book + 5 Financial profiles
    db.prepare(
      `INSERT INTO financial_books (id, company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, created_at, updated_at, is_primary)
       VALUES (301, 10, 'STAT-INR', 'Statutory Companies Act Book', 'STATUTORY', 'INR', 4, 1, ?, ?, 1)`
    ).run(now, now);

    const insProfile = db.prepare(
      `INSERT INTO asset_financial_profiles (
        id, company_id, asset_id, financial_book_id, profile_revision, capitalization_date, capitalization_basis,
        depreciable_cost, currency_code, residual_value, useful_life_months, book_method,
        depreciation_start_convention, depreciation_rounding, effective_from, change_reason, created_by_user_id, created_at
      ) VALUES (?, 10, ?, 301, 1, ?, 'CAPITALIZED', ?, 'INR', ?, 60, 'SLM', 'EXACT_DATE', 'NEAREST_MINOR_UNIT', ?, 'Initial setup', 501, ?)`
    );
    insProfile.run(401, 1001, '2025-04-01', 120000.1234, 5000.0, '2025-04-01', now);
    insProfile.run(402, 1002, '2025-05-10', 80000.25, 4500.0, '2025-05-10', now);
    insProfile.run(403, 1003, '2025-06-15', 425000.5555, 25000.0, '2025-06-15', now);
    insProfile.run(404, 1004, '2025-07-01', 0.1, 0.0, '2025-07-01', now);
    insProfile.run(405, 1005, '2025-08-20', 0.2, 0.0, '2025-08-20', now);

    // Financial Year Close + Close Snapshot + Financial Adjustment
    db.prepare(
      `INSERT INTO financial_year_closes (id, company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number, status, prepared_by_user_id, created_at, updated_at)
       VALUES (501, 10, 301, '2025-04-01', '2026-03-31', 'FY2025-26', 1, 'APPROVED', 501, ?, ?)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO financial_close_snapshots (
        id, company_id, financial_book_id, close_id, period_start, period_end, asset_id, profile_id,
        method, engine_version, opening_cost, opening_nbv, period_depreciation, adjustment_amount,
        accumulated_depreciation, closing_nbv, currency_code, snapshot_hash, created_at
      ) VALUES (601, 10, 301, 501, '2025-04-01', '2026-03-31', 1001, 401, 'SLM', 'v2', 125000.1234, 125000.1234, 24000.0247, -500.0, 24000.0247, 100500.0987, 'INR', 'snap_hash_601', ?)`
    ).run(now);

    db.prepare(
      `INSERT INTO financial_adjustments (
        id, company_id, financial_book_id, close_id, asset_id, profile_id, adjustment_type, signed_amount,
        currency_code, status, reason, created_by_user_id, created_at
      ) VALUES (611, 10, 301, 501, 1001, 401, 'IMPAIRMENT', -500.0000, 'INR', 'APPROVED', 'Test impairment', 501, ?)`
    ).run(now);

    // Disposal + Disposal Book Entry
    db.prepare(
      `INSERT INTO asset_disposals (
        id, company_id, asset_id, disposal_number, disposal_type, disposal_date, gross_book_value,
        accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses, profit_loss_amount,
        currency_code, reason, status, recorded_by_user_id, created_at, updated_at
      ) VALUES (621, 10, 1002, 'DSP-ISO-001', 'SALE', '2026-03-15', 84500.25, 14500.25, 70000.0, 75000.5, 0.0, 5000.5, 'INR', 'Planned upgrade', 'APPROVED', 501, ?, ?)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO asset_disposal_book_entries (
        id, disposal_id, company_id, asset_id, financial_book_id, profile_id, gross_book_value,
        accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses, profit_loss_amount,
        currency_code, posting_status, created_at, updated_at
      ) VALUES (631, 621, 10, 1002, 301, 402, 84500.25, 14500.25, 70000.0, 75000.5, 0.0, 5000.5, 'INR', 'POSTED', ?, ?)`
    ).run(now, now);

    // Balanced GL Posting Batch + Posting Batch Lines (Debit === Credit === 24000.0247)
    db.prepare(
      `INSERT INTO posting_batches (id, company_id, financial_book_id, close_id, batch_number, revision_number, status, created_by_user_id, created_at)
       VALUES (641, 10, 301, 501, 'GL-ISO-001', 1, 'RECORDED', 501, ?)`
    ).run(now);

    db.prepare(
      `INSERT INTO posting_batch_lines (id, company_id, financial_book_id, close_id, posting_batch_id, line_number, asset_id, account_code, account_name, debit_amount, credit_amount, currency_code)
       VALUES (651, 10, 301, 501, 641, 1, 1001, '6100', 'Depreciation Expense', 24000.0247, 0, 'INR'),
              (652, 10, 301, 501, 641, 2, 1001, '1590', 'Accumulated Depreciation', 0, 24000.0247, 'INR')`
    ).run();

    // Asset Documents with verified SHA-256
    db.prepare(
      `INSERT INTO asset_documents (id, company_id, asset_id, document_category, original_filename, storage_key, content_type, file_size_bytes, sha256_hash, uploaded_by_user_id, uploaded_at)
       VALUES (701, 10, 1001, 'SPECIFICATION', 'spec_unicode.txt', ?, 'text/plain', ?, ?, 501, ?),
              (702, 10, 1003, 'CERTIFICATE', 'cert_binary.bin', ?, 'application/octet-stream', ?, ?, 501, ?)`
    ).run(doc1StorageKey, doc1Buf.length, doc1Sha, now, doc2StorageKey, doc2Buf.length, doc2Sha, now);

    // Historical audit log (MUST be preserved)
    db.prepare(
      `INSERT INTO audit_logs (id, company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
       VALUES (951, 10, 'ASSET', '1001', 'ASSET_CREATED', 501, ?, 'Historical audit trail must be migrated')`
    ).run(now);

    // Transient runtime artifacts (MUST be excluded and 0 rows on target!)
    db.prepare(
      `INSERT INTO user_sessions (id, user_id, session_token, created_at, last_seen_at, expires_at, auth_provider, is_emergency_session)
       VALUES (961, 501, 'transient-session-token-must-not-migrate', ?, ?, '2026-12-31T00:00:00.000Z', 'local', 0)`
    ).run(now, now);

    db.prepare(
      `INSERT INTO auth_oidc_transactions (state_hash, provider_id, nonce, redirect_uri, return_to, flow_mode, created_at, expires_at)
       VALUES ('transient_state_hash_001', 'MICROSOFT_ENTRA_OIDC', 'nonce-123', 'https://app.local/cb', '/', 'redirect', ?, '2026-12-31T00:00:00.000Z')`
    ).run(now);

    // Verify source fixture has 0 FK violations
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fkViolations.length, 0, `Isolated source fixture must have 0 FK violations, got: ${JSON.stringify(fkViolations)}`);
  } finally {
    db.close();
  }

  return {
    tmpDir,
    controlDir,
    sourceDb,
    destDb,
    activeOpDb,
    sourceDocsDir,
    destDocsDir,
    doc1StorageKey,
    doc2StorageKey,
  };
}

test('Check 1 — Checkpointed transfer, crash-between-commit-and-checkpoint interruption, resume without duplicates, dry-run & safety gates', async () => {
  const fx = await buildIsolatedEnterpriseFixture('w5b2-check1-');
  try {
    // 1a. Create job with small batchSize=2 to exercise multi-batch commits on 5 assets
    const draft = createEnterpriseMigrationJob(
      {
        pathway: 'SQLITE_TO_SQLITE_RELOCATE',
        source: { sqlitePath: fx.sourceDb, docsDir: fx.sourceDocsDir },
        destination: {
          sqlitePath: fx.destDb,
          documentStorageMode: 'filesystem',
          targetDocumentsDir: fx.destDocsDir,
        },
        batchSize: 2,
        initiatedBy: 'iso.admin',
        initiatedByUserId: 501,
        allowedSqliteRoots: [fx.tmpDir],
        activeOperationalDbPath: fx.activeOpDb,
      },
      fx.controlDir
    );
    assert.equal(draft.state, 'DRAFT');

    // 1b. Run Wave 5B assessment -> READY
    const ready = await validateAndAssessEnterpriseJob(
      draft.jobId,
      {
        actor: 'iso.admin',
        actorUserId: 501,
        allowedSqliteRoots: [fx.tmpDir],
        activeOperationalDbPath: fx.activeOpDb,
      },
      fx.controlDir
    );
    assert.equal(ready.state, 'READY');

    // 1c. Run isolated staging DRY_RUN -> returns cleanly to READY without touching destination
    const afterDryRun = await runEnterpriseDryRun(ready.jobId, {
      actor: 'iso.admin',
      actorUserId: 501,
      controlDir: fx.controlDir,
      activeOperationalDbPath: fx.activeOpDb,
    });
    assert.equal(afterDryRun.state, 'READY');
    assert.equal(afterDryRun.dryRunSummary?.passed, true);
    assert.equal(afterDryRun.dryRunSummary?.activeOperationalDbUntouched, true);
    assert.equal(fs.existsSync(fx.destDb), false, 'Dry-run must never create or mutate the real destination DB');

    // 1d. Create verified consistent recovery checkpoint -> CHECKPOINT_CREATED
    const checkpointed = await createEnterpriseRecoveryCheckpoint(ready.jobId, {
      actor: 'iso.admin',
      actorUserId: 501,
      controlDir: fx.controlDir,
      activeOperationalDbPath: fx.activeOpDb,
    });
    assert.equal(checkpointed.state, 'CHECKPOINT_CREATED');
    assert.ok(checkpointed.recoveryCheckpoint?.verifiedIntegrityOk);
    assert.equal(checkpointed.recoveryCheckpoint?.verifiedFkViolations, 0);
    assert.ok(fs.existsSync(checkpointed.recoveryCheckpoint!.snapshotFilePath));

    // 1e. Execute transfer with fault injection strictly AFTER batch #1 commit on "assets"
    //     and BEFORE durable checkpoint JSON persistence!
    let injectedCrash = false;
    await assert.rejects(
      () =>
        executeEnterpriseMigrationTransfer(ready.jobId, {
          actor: 'iso.admin',
          actorUserId: 501,
          controlDir: fx.controlDir,
          activeOperationalDbPath: fx.activeOpDb,
          hooks: {
            onAfterBatchCommitBeforeCheckpoint: ({ tableName, batchNumber }) => {
              if (tableName === 'assets' && batchNumber === 1 && !injectedCrash) {
                injectedCrash = true;
                throw new Error('SIMULATED_CRASH_AFTER_COMMIT_BEFORE_CHECKPOINT');
              }
            },
          },
        }),
      /SIMULATED_CRASH_AFTER_COMMIT_BEFORE_CHECKPOINT/
    );
    assert.equal(injectedCrash, true);

    // Verify commit-before-checkpoint invariant: destination already has 2 committed asset rows,
    // while durable checkpoint still records 0 rowsTransferred for assets!
    const failedJob = getEnterpriseMigrationJob(ready.jobId, fx.controlDir)!;
    assert.equal(failedJob.state, 'FAILED');
    const assetsCpBeforeResume = failedJob.tableCheckpoints.find((c) => c.tableName === 'assets')!;
    assert.equal(assetsCpBeforeResume.rowsTransferred, 0, 'Checkpoint must not advance before persistence');

    const destInspectMid = new DatabaseSync(fx.destDb, { readOnly: true });
    try {
      const midCount = (destInspectMid.prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }).c;
      assert.equal(midCount, 2, 'Destination batch #1 must already be committed prior to simulated crash');
    } finally {
      destInspectMid.close();
    }

    // 1f. Verify duplicate execution lock protection: if another active job holds the lock, resume is blocked
    let finishOtherJob!: () => void;
    const otherPromise = new Promise<any>((resolve) => {
      finishOtherJob = () => resolve(failedJob);
    });
    registerRunningJobPromise('other_running_job', otherPromise);
    acquireMigrationExecutionLock(
      { jobId: 'other_running_job', pathway: 'SQLITE_TO_SQLITE_RELOCATE', operation: 'MIGRATION' },
      fx.controlDir
    );
    await assert.rejects(
      () =>
        executeEnterpriseMigrationTransfer(ready.jobId, {
          actor: 'iso.admin',
          actorUserId: 501,
          controlDir: fx.controlDir,
          activeOperationalDbPath: fx.activeOpDb,
        }),
      /lock|already executing|in progress/i
    );
    finishOtherJob();
    await otherPromise;
    releaseMigrationExecutionLock('other_running_job', fx.controlDir);

    // 1g. Simulate hard process interruption detection (RECOVERY_REQUIRED) and verify clean resume
    failedJob.state = 'MIGRATING';
    saveEnterpriseMigrationJob(failedJob, fx.controlDir);
    const { interruptedJobs } = detectAndMarkInterruptedMigrations(fx.controlDir);
    assert.ok(interruptedJobs.some((j) => j.jobId === ready.jobId));
    assert.equal(getEnterpriseMigrationJob(ready.jobId, fx.controlDir)?.state, 'RECOVERY_REQUIRED');

    // Resume from RECOVERY_REQUIRED -> finishes MIGRATING -> RECONCILING -> CUTOVER_READY with 0 duplicates!
    const completed = await executeEnterpriseMigrationTransfer(ready.jobId, {
      actor: 'iso.admin',
      actorUserId: 501,
      controlDir: fx.controlDir,
      activeOperationalDbPath: fx.activeOpDb,
    });
    assert.equal(completed.state, 'CUTOVER_READY');
    assert.equal(completed.reconciliation?.passed, true);
    assert.equal(completed.reconciliation?.summary.unexpectedDiscrepanciesCount, 0);
    assert.ok(completed.resumedCount >= 1);

    // Confirm zero duplicates & preserved PKs/Unicode/decimals on destination
    const destFinal = new DatabaseSync(fx.destDb, { readOnly: true });
    try {
      const assets = destFinal.prepare('SELECT id, asset_number, name, acquisition_cost FROM assets ORDER BY id ASC').all() as Array<{
        id: number;
        asset_number: string;
        name: string;
        acquisition_cost: number;
      }>;
      assert.equal(assets.length, 5, 'Resumed transfer must produce exactly 5 assets with zero duplicates');
      assert.deepEqual(
        assets.map((a) => a.id),
        [1001, 1002, 1003, 1004, 1005],
        'Primary keys / identity values must be preserved exactly'
      );
      assert.equal(assets[0].name, 'CNC Stamping Press — 日本語');
      assert.equal(assets[1].name, 'CAD Workstation — बेंगलुरु');
      assert.equal(String(assets[0].acquisition_cost), '125000.1234');
    } finally {
      destFinal.close();
    }

    // 1h. Confirm Batch 3 cutover remains explicitly disabled (501 BATCH_3_SAFEGUARD_REQUIRED)
    assert.throws(
      () => assertEnterpriseCutoverGate(completed),
      (err: any) => err instanceof MigrationGateError && err.statusCode === 501 && err.gateCode === 'BATCH_3_SAFEGUARD_REQUIRED'
    );
  } finally {
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});

test('Check 2 — Deterministic financial reconciliation (exact BigInt), security/attachment integrity & mismatch rejection', async () => {
  // 2a. Exact decimal arithmetic check (0.1 + 0.2 === 0.3 with zero floating-point drift)
  assert.equal(
    parseDecimalToScaledBigInt('0.1') + parseDecimalToScaledBigInt('0.2'),
    parseDecimalToScaledBigInt('0.3')
  );
  assert.equal(parseDecimalToScaledBigInt('125000.1234'), 1250001234n);
  assert.equal(parseDecimalToScaledBigInt('-500.0000'), -5000000n);

  const fx = await buildIsolatedEnterpriseFixture('w5b2-check2-');
  try {
    const draft = createEnterpriseMigrationJob(
      {
        pathway: 'SQLITE_TO_SQLITE_RELOCATE',
        source: { sqlitePath: fx.sourceDb, docsDir: fx.sourceDocsDir },
        destination: {
          sqlitePath: fx.destDb,
          documentStorageMode: 'filesystem',
          targetDocumentsDir: fx.destDocsDir,
        },
        batchSize: 10,
        initiatedBy: 'iso.admin',
        initiatedByUserId: 501,
        allowedSqliteRoots: [fx.tmpDir],
        activeOperationalDbPath: fx.activeOpDb,
      },
      fx.controlDir
    );

    await validateAndAssessEnterpriseJob(
      draft.jobId,
      { actor: 'iso.admin', allowedSqliteRoots: [fx.tmpDir], activeOperationalDbPath: fx.activeOpDb },
      fx.controlDir
    );

    const migrated = await executeEnterpriseMigrationTransfer(draft.jobId, {
      actor: 'iso.admin',
      controlDir: fx.controlDir,
      activeOperationalDbPath: fx.activeOpDb,
    });

    // 2b. Verify passing Wave 5D reconciliation evidence
    assert.equal(migrated.state, 'CUTOVER_READY');
    const recon = migrated.reconciliation!;
    assert.equal(recon.passed, true);
    assert.equal(recon.summary.unexpectedDiscrepanciesCount, 0);
    assert.equal(recon.summary.fkIntegritySourceViolations, 0);
    assert.equal(recon.summary.fkIntegrityTargetViolations, 0);

    // Financial integrity (exact scaled BigInt across acquisition cost, profiles, snapshots, adjustments, disposals, GL)
    assert.equal(recon.financialIntegrity.passed, true);
    assert.equal(recon.financialIntegrity.glDebitCreditBalancedOnTarget, true);
    const acqMetric = recon.financialIntegrity.monetaryComparisons.find((m) => m.metric === 'Total Acquisition Cost')!;
    assert.ok(acqMetric && acqMetric.matched);
    // 125000.1234 + 84500.2500 + 450000.5555 + 0.1 + 0.2 = 659501.2289
    assert.equal(acqMetric.sourceMinorUnits, '6595012289');
    assert.equal(acqMetric.targetMinorUnits, '6595012289');
    assert.equal(recon.organizationalIntegrity.assetsByCompanyDomainMatch, true);

    // Security & identity preservation + runtime table exclusion separation
    assert.equal(recon.securityAndIdentityIntegrity.passed, true);
    assert.equal(recon.securityAndIdentityIntegrity.passwordHashesPreserved, true);
    assert.equal(recon.securityAndIdentityIntegrity.rbacAssignmentsMatch, true);
    assert.equal(recon.securityAndIdentityIntegrity.externalIdentityMappingsMatch, true);
    assert.equal(recon.securityAndIdentityIntegrity.activeSessionsExcludedOnTarget, true);
    assert.equal(recon.securityAndIdentityIntegrity.transientOidcExcludedOnTarget, true);

    // Expected exclusions explicitly separated from unexpected discrepancies
    const sessionExcl = recon.expectedExclusions.find((e) => e.tableName === 'user_sessions');
    const oidcExcl = recon.expectedExclusions.find((e) => e.tableName === 'auth_oidc_transactions');
    assert.ok(sessionExcl && sessionExcl.sourceRowCount === 1 && sessionExcl.targetRowCount === 0);
    assert.ok(oidcExcl && oidcExcl.sourceRowCount === 1 && oidcExcl.targetRowCount === 0);

    // Historical audit_logs preserved on target
    const destRo = new DatabaseSync(fx.destDb, { readOnly: true });
    try {
      const auditCnt = (destRo.prepare('SELECT COUNT(*) AS c FROM audit_logs').get() as { c: number }).c;
      const sessCnt = (destRo.prepare('SELECT COUNT(*) AS c FROM user_sessions').get() as { c: number }).c;
      assert.equal(auditCnt, 1, 'Historical audit_logs must be preserved');
      assert.equal(sessCnt, 0, 'Transient user_sessions must be strictly 0 rows on target');
    } finally {
      destRo.close();
    }

    // Attachment SHA-256 integrity
    assert.equal(recon.documentIntegrity.passed, true);
    assert.equal(recon.documentIntegrity.documentsChecked, 2);
    assert.equal(recon.documentIntegrity.documentsVerified, 2);
    assert.equal(recon.documentIntegrity.documentsMismatched, 0);

    // 2c. Tamper Test A — 0.0001 sub-cent financial discrepancy MUST fail reconciliation
    const tamperDb = new DatabaseSync(fx.destDb);
    try {
      tamperDb.prepare('UPDATE assets SET acquisition_cost = 125000.1235 WHERE id = 1001').run();
    } finally {
      tamperDb.close();
    }
    const afterFinTamper = await reconcileEnterpriseJob(draft.jobId, {
      actor: 'iso.admin',
      controlDir: fx.controlDir,
    });
    assert.equal(afterFinTamper.state, 'FAILED');
    assert.equal(afterFinTamper.reconciliation?.passed, false);
    assert.equal(afterFinTamper.reconciliation?.financialIntegrity.passed, false);

    // Restore asset cost & Tamper Test B — GL debit/credit imbalance MUST fail reconciliation
    const tamperGl = new DatabaseSync(fx.destDb);
    try {
      tamperGl.prepare('UPDATE assets SET acquisition_cost = 125000.1234 WHERE id = 1001').run();
      tamperGl.prepare('UPDATE posting_batch_lines SET debit_amount = 24000.0347 WHERE id = 651').run();
    } finally {
      tamperGl.close();
    }
    const afterGlTamper = await reconcileEnterpriseJob(draft.jobId, {
      actor: 'iso.admin',
      controlDir: fx.controlDir,
    });
    assert.equal(afterGlTamper.state, 'FAILED');
    assert.equal(afterGlTamper.reconciliation?.financialIntegrity.glDebitCreditBalancedOnTarget, false);

    // Restore GL line & Tamper Test C — corrupt 1 byte in destination attachment MUST fail SHA-256 check
    const restoreGl = new DatabaseSync(fx.destDb);
    try {
      restoreGl.prepare('UPDATE posting_batch_lines SET debit_amount = 24000.0247 WHERE id = 651').run();
    } finally {
      restoreGl.close();
    }
    const dstDocPath = path.join(fx.destDocsDir, fx.doc2StorageKey);
    const originalDocBytes = fs.readFileSync(dstDocPath);
    const corrupted = Buffer.from(originalDocBytes);
    corrupted[0] ^= 0xff;
    fs.writeFileSync(dstDocPath, corrupted);

    const afterDocTamper = await reconcileEnterpriseJob(draft.jobId, {
      actor: 'iso.admin',
      controlDir: fx.controlDir,
    });
    assert.equal(afterDocTamper.state, 'FAILED');
    assert.equal(afterDocTamper.reconciliation?.documentIntegrity.passed, false);
    assert.equal(afterDocTamper.reconciliation?.documentIntegrity.documentsMismatched, 1);

    // Restore attachment & verify clean re-reconciliation returns to CUTOVER_READY
    fs.writeFileSync(dstDocPath, originalDocBytes);
    const restoredClean = await reconcileEnterpriseJob(draft.jobId, {
      actor: 'iso.admin',
      controlDir: fx.controlDir,
    });
    assert.equal(restoredClean.state, 'CUTOVER_READY');
    assert.equal(restoredClean.reconciliation?.passed, true);

    // 2d. Tamper Test D — live source write after checkpoint MUST trigger source drift & block CUTOVER_READY
    const liveSrc = new DatabaseSync(fx.sourceDb);
    try {
      liveSrc
        .prepare(
          `INSERT INTO audit_logs (id, company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
           VALUES (999, 10, 'ASSET', '1001', 'POST_CHECKPOINT_WRITE', 501, '2026-04-16T00:00:00.000Z', 'Simulated drift')`
        )
        .run();
    } finally {
      liveSrc.close();
    }
    const afterDrift = await reconcileEnterpriseJob(draft.jobId, {
      actor: 'iso.admin',
      controlDir: fx.controlDir,
    });
    assert.equal(afterDrift.state, 'FAILED');
    assert.equal(afterDrift.reconciliation?.passed, false);
    assert.ok(
      afterDrift.reconciliation?.unexpectedDiscrepancies.some((d) => /drift|modified|changed/i.test(d)),
      'Source drift must be explicitly recorded in unexpectedDiscrepancies'
    );
  } finally {
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});
