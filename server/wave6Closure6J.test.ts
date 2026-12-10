/**
 * AssetPlus Enterprise Edition — Wave 6 Closure (Wave 6J)
 * Two Targeted Cross-Module Functional Verification Batches
 *
 * Strictly isolated temporary SQLite fixtures — NEVER touches `data/inasset.db`
 * and NEVER regenerates Inteva demonstration data.
 *
 * - Verification Batch 1 (6A + 6B + 6C + 6F + 6G + 6H):
 *   Full migration chain (2026.01.001 -> 2026.12.005) + SHA-256 checksum & MSSQL parity,
 *   Enterprise Master Data governance + legacy normalization exceptions,
 *   Multi-Year CAPEX Plan + Governed Budget Target/Revision -> PR/PO/GRN 3-Way Match ->
 *   Controlled Capitalization + Balanced GL + Actualized Budget Commitment + Indian IT Act WDV,
 *   Stage-2 Bulk Asset Import (.xlsx template + opening-balance zero-double-depreciation) ->
 *   Controlled Transfer, Custody Handover, Exact-Sum Split & Maker-Checker Retirement.
 *
 * - Verification Batch 2 (6D + 6E + 6F + 6I + Exhaustive Wave 6 RBAC & Tenant Audit):
 *   ITAM Discovery + CMDB Cycle Guard + SAM Idle Seat Policy + EAM PM Schedule/Meter/Spare Parts +
 *   Physical Verification Batch Scan & SHA-256 Campaign Sign-Off + Expiring Warranty/Contract ->
 *   Wave 6I Unified Scheduled Automation Orchestrator (PM_WORK_ORDER_GENERATION,
 *   SAM_RECLAMATION_SCAN, WARRANTY_CONTRACT_EXPIRY_DIGEST, OUTBOX_DELIVERY_DRAIN) +
 *   HMAC-SHA256 Signed Webhook Delivery + Maintenance Barrier Guard +
 *   100% Automated Deny-by-Default RBAC Route Registry Audit across all Wave 6 route modules +
 *   Cross-Tenant Company Isolation Verification.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import {
  MSSQL_MIGRATIONS,
  SQLITE_MIGRATIONS,
  runPendingMigrations,
  verifyAppliedMigrationChecksums,
} from './database/versionedMigrations.ts';
import { matchRouteAuthorizationRule } from './rbac/routeAuthorizationRegistry.ts';
import {
  assertNoHierarchyCycle,
  generateFinancialPeriodsForFy,
  runLegacyMasterReferenceMigration,
} from './services/enterpriseMasterDataService.ts';
import {
  assertSingleBookScope,
  buildGlReconciliationReport,
  upsertAndComputeTaxBlockLedger,
} from './services/enterpriseFinanceTaxService.ts';
import {
  acknowledgeCustodyEvent,
  createRetirementRequest,
  createTransferRequest,
  dispatchTransferRequest,
  receiveTransferRequest,
  reviewRetirementRequest,
  reviewTransferRequest,
  splitAssetByValue,
} from './services/assetLifecycleService.ts';
import {
  executeValidatedAssetImport,
  generateFinanceAssetTemplateWorkbook,
  parseSpreadsheetInput,
} from './assetImportService.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from './valuationService.ts';
import {
  capitalizeProcurementReceipt,
  closeVerificationCampaignWithSignoff,
  executeBatchVerificationScans,
  listWarrantyClaims,
  recordProcurementReceipt,
} from './services/procurementContractVerificationService.ts';
import {
  applyBudgetRevision,
  computeBudgetControlSummary,
  createCapexPlan,
  listCapexPlans,
  reviewCapexPlan,
  submitCapexPlan,
  syncProcurementBudgetCommitmentTx,
  toggleBudgetTargetLock,
  toPaise,
} from './services/capexBudgetControlService.ts';
import {
  createCmdbRelationship,
  ingestHardwareDiscoveryBatch,
  listCmdbRelationships,
  upsertSamReclamationPolicy,
} from './services/itamEnterpriseService.ts';
import {
  createPmSchedule,
  issueSparePartToWorkOrder,
  listPmSchedules,
  recordMeterReadingAndEvaluateTriggers,
} from './services/eamMaintenanceService.ts';
import {
  OutboundHttpTransport,
  createIntegrationEndpoint,
  createNotificationRule,
  ensureDefaultAutomationJobsForCompany,
  listAutomationJobs,
  listDeliveryAttempts,
  listIntegrationEndpoints,
  listNotificationRules,
  listUserNotifications,
  runAutomationJob,
  validateSafeOutboundUrl,
  verifyWebhookSignature,
} from './services/automationIntegrationService.ts';
import { AuthenticatedUser } from './authHelpers.ts';

async function createClosureFixture(prefix: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'closure.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const db = new SqliteDatabaseProvider(rawDb, dbPath, true);

  const migResult = await runPendingMigrations(db, { appliedBy: 'wave6j-closure-test' });
  const now = new Date().toISOString();

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  const companyA = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6J-A', 'Closure Alpha Industries', 'Closure Alpha Industries Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const companyB = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6J-B', 'Closure Beta Holdings', 'Closure Beta Holdings Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );

  const siteA1 = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'PUN-HQ', 'Pune Main Plant', 'IND', 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const siteA2 = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'CHN-PL', 'Chennai Assembly Plant', 'IND', 1, ?, ?)`,
      [companyA, now, now]
    )
  );

  const deptMfg = Number(
    await db.executeInsert(
      `INSERT INTO departments (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'MFG', 'Manufacturing Ops', 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const deptIt = Number(
    await db.executeInsert(
      `INSERT INTO departments (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'IT', 'Enterprise IT', 1, ?, ?)`,
      [companyA, now, now]
    )
  );

  const empA1 = Number(
    await db.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, site_id, department_id, employment_status, created_at, updated_at)
       VALUES (?, 'EMP-6J-01', 'Rohan', 'Desai', 'Rohan Desai', 'rohan@alpha.example', ?, ?, 'ACTIVE', ?, ?)`,
      [companyA, siteA1, deptMfg, now, now]
    )
  );
  const empA2 = Number(
    await db.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, site_id, department_id, employment_status, created_at, updated_at)
       VALUES (?, 'EMP-6J-02', 'Priya', 'Menon', 'Priya Menon', 'priya@alpha.example', ?, ?, 'ACTIVE', ?, ?)`,
      [companyA, siteA2, deptIt, now, now]
    )
  );

  const makerUserId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('w6j_maker', 'Closure Maker', 'maker@alpha.example', 'hash1', 'AssetManager', ?, 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const checkerUserId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('w6j_checker', 'Closure Checker', 'checker@alpha.example', 'hash2', 'Finance', ?, 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const adminUserA = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('w6j_admin_a', 'Alpha Admin', 'admin@alpha.example', 'hash3', 'Administrator', ?, 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  const adminUserB = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('w6j_admin_b', 'Beta Admin', 'admin@beta.example', 'hash4', 'Administrator', ?, 1, ?, ?)`,
      [companyB, now, now]
    )
  );

  const taxBlockId = Number(
    await db.executeInsert(
      `INSERT INTO income_tax_blocks (scope_company_id, block_code, block_name, statutory_rate, statutory_section, description, is_active, created_at)
       VALUES (?, 'BLK-PM-15', 'Plant & Machinery 15%', 0.15, 'Section 32(1) Appendix I', 'IT Act Appendix I 15% block', 1, ?)`,
      [companyA, now]
    )
  );
  const catMachId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, tax_block_id, is_active, created_at, updated_at)
       VALUES ('MACHINERY', 'Plant & Machinery', ?, 1, ?, ?)`,
      [taxBlockId, now, now]
    )
  );
  const classMachId = Number(
    await db.executeInsert(
      `INSERT INTO asset_classes (scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, is_active, created_at, updated_at)
       VALUES (?, 'CLS-PM', 'Plant & Machinery', 120, '5.00', 'SLM', 1, ?, ?)`,
      [companyA, now, now]
    )
  );
  await db.execute(
    `INSERT INTO category_accounting_class_mappings (category_id, asset_class_id, is_default) VALUES (?, ?, 1)`,
    [catMachId, classMachId]
  );

  const vendorId = Number(
    await db.executeInsert(
      `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
       VALUES (?, 'VND-LNT', 'Larsen Precision Industrial Ltd', 1, ?, ?)`,
      [companyA, now, now]
    )
  );

  const statBookId = Number(
    await db.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'STAT', 'Statutory Companies Act Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [companyA, now, now]
    )
  );

  return {
    db,
    tmpDir,
    migResult,
    now,
    companyA,
    companyB,
    siteA1,
    siteA2,
    deptMfg,
    deptIt,
    empA1,
    empA2,
    makerUserId,
    checkerUserId,
    adminUserA,
    adminUserB,
    taxBlockId,
    catMachId,
    classMachId,
    vendorId,
    statBookId,
  };
}

async function cleanupFixture(db: SqliteDatabaseProvider, tmpDir: string) {
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

test('Wave 6J — Verification Batch 1: End-to-End Masters (6A), CAPEX/Budget (6G), Procurement Capitalization (6F), Multi-Book Finance/Tax (6B), Stage-2 Import (6H) & Lifecycle (6C)', async () => {
  const fx = await createClosureFixture('assetplus-w6j-b1-');
  try {
    // 1. Full Migration Chain Integrity + SQLite/MSSQL 1:1 Parity
    assert.equal(SQLITE_MIGRATIONS.length, MSSQL_MIGRATIONS.length, 'SQLite and MSSQL migration counts must match');
    for (let i = 0; i < SQLITE_MIGRATIONS.length; i++) {
      assert.equal(
        SQLITE_MIGRATIONS[i].version,
        MSSQL_MIGRATIONS[i].version,
        `Dialect migration mismatch at index ${i}`
      );
    }
    for (const ver of ['2026.12.001', '2026.12.002', '2026.12.003', '2026.12.004', '2026.12.005']) {
      assert.ok(fx.migResult.applied.includes(ver), `Wave 6 migration ${ver} must be applied`);
    }
    const checksumCheck = await verifyAppliedMigrationChecksums(fx.db);
    assert.equal(checksumCheck.valid, true, 'All historical & Wave 6 migration checksums must remain valid');
    const rerun = await runPendingMigrations(fx.db, { appliedBy: 'wave6j-rerun' });
    assert.equal(rerun.applied.length, 0, 'Migration re-run must be idempotent');

    // 2. Wave 6A — Normalized Master Data Hierarchy, Periods & Legacy Normalization
    const bldgId = Number(
      await fx.db.executeInsert(
        `INSERT INTO locations (company_id, site_id, code, name, location_type, is_active, created_at, updated_at)
         VALUES (?, ?, 'BLDG-A', 'Assembly Block A', 'BUILDING', 1, ?, ?)`,
        [fx.companyA, fx.siteA1, fx.now, fx.now]
      )
    );
    const floorId = Number(
      await fx.db.executeInsert(
        `INSERT INTO locations (company_id, site_id, parent_location_id, code, name, location_type, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 'FLR-01', 'Ground Floor', 'FLOOR', 1, ?, ?)`,
        [fx.companyA, fx.siteA1, bldgId, fx.now, fx.now]
      )
    );
    await assert.rejects(
      () => assertNoHierarchyCycle(fx.db, 'locations', 'parent_location_id', bldgId, floorId),
      /cycle|circular/i,
      'Location hierarchy cycle must be rejected'
    );

    const ccId = Number(
      await fx.db.executeInsert(
        `INSERT INTO cost_centers (company_id, code, name, is_active, created_at, updated_at)
         VALUES (?, 'CC-MFG-01', 'CNC Production Line 1', 1, ?, ?)`,
        [fx.companyA, fx.now, fx.now]
      )
    );
    const glAssetId = Number(
      await fx.db.executeInsert(
        `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, is_postable, is_active, created_at, updated_at)
         VALUES (?, '150100', 'Plant & Machinery Fixed Assets', 'ASSET', 1, 1, ?, ?)`,
        [fx.companyA, fx.now, fx.now]
      )
    );
    const glApId = Number(
      await fx.db.executeInsert(
        `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, is_postable, is_active, created_at, updated_at)
         VALUES (?, '210100', 'Capital Creditors Clearing', 'LIABILITY', 1, 1, ?, ?)`,
        [fx.companyA, fx.now, fx.now]
      )
    );
    await fx.db.execute(
      `INSERT INTO company_gl_mappings (company_id, financial_book_id, asset_class_id, event_type, debit_gl_account_id, credit_gl_account_id, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'CAPITALIZATION', ?, ?, 1, ?, ?)`,
      [fx.companyA, fx.statBookId, fx.classMachId, glAssetId, glApId, fx.now, fx.now]
    );

    const calId = Number(
      await fx.db.executeInsert(
        `INSERT INTO financial_calendars (company_id, calendar_code, calendar_name, fy_start_month, fy_end_month, period_frequency, is_default, is_active, created_at, updated_at)
         VALUES (?, 'IN-FY', 'India Apr-Mar FY', 4, 3, 'MONTHLY', 1, 1, ?, ?)`,
        [fx.companyA, fx.now, fx.now]
      )
    );
    const periodGen = await generateFinancialPeriodsForFy(fx.db, {
      companyId: fx.companyA,
      calendarId: calId,
      financialBookId: fx.statBookId,
      fiscalYearStartYear: 2026,
      actorUserId: fx.adminUserA,
    });
    assert.equal(periodGen.createdCount, 12, 'FY 2026-27 must generate 12 monthly financial periods');

    // Legacy text normalization dry-run / commit with UNMAPPED exception tracking
    await fx.db.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, asset_class_id, site_id,
         current_location_text, acquisition_date, acquisition_cost, currency_code, status,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, 'AST-LEG-01', 'Legacy Press', ?, ?, ?, 'UNMAPPED-BAY-99', '2024-04-01', '50000.00', 'INR', 'ACTIVE', ?, ?, ?, ?)`,
      [fx.companyA, fx.catMachId, fx.classMachId, fx.siteA1, fx.now, fx.makerUserId, fx.now, fx.makerUserId]
    );
    const normRes = await runLegacyMasterReferenceMigration(fx.db, {
      companyId: fx.companyA,
      dryRun: false,
      actorUserId: fx.adminUserA,
    });
    assert.ok(normRes.unmappedCount >= 1, 'Unmapped legacy text must be logged as explicit exception without silent guessing');

    // 3. Wave 6G — Multi-Year CAPEX Plan + Governed Budget Target & Revision
    const plan = await createCapexPlan(fx.db, {
      companyId: fx.companyA,
      title: 'CNC Automation Expansion',
      assetDomain: 'EAM',
      departmentId: fx.deptMfg,
      siteId: fx.siteA1,
      startFiscalYear: '2026-27',
      horizonYears: 3,
      expectedRoiPct: 21.5,
      paybackMonths: 28,
      allocations: [
        { fiscal_year: '2026-27', planned_capex: 300000 },
        { fiscal_year: '2027-28', planned_capex: 200000 },
        { fiscal_year: '2028-29', planned_capex: 100000 },
      ],
      actorUserId: fx.makerUserId,
    });
    await submitCapexPlan(fx.db, { companyId: fx.companyA, planId: plan.id, actorUserId: fx.makerUserId });
    await assert.rejects(
      () =>
        reviewCapexPlan(fx.db, {
          companyId: fx.companyA,
          planId: plan.id,
          decision: 'APPROVED',
          actorUserId: fx.makerUserId,
        }),
      /Maker-Checker/i
    );
    const approvedPlan = await reviewCapexPlan(fx.db, {
      companyId: fx.companyA,
      planId: plan.id,
      decision: 'APPROVED',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(approvedPlan.status, 'APPROVED');

    const budgetTargetId = Number(
      await fx.db.executeInsert(
        `INSERT INTO budget_targets (company_id, fiscal_year, asset_domain, department_id, site_id, is_locked, capex_budget, opex_budget, updated_by_user_id, updated_at)
         VALUES (?, '2026-27', 'EAM', ?, ?, 0, 500000, 0, ?, ?)`,
        [fx.companyA, fx.deptMfg, fx.siteA1, fx.checkerUserId, fx.now]
      )
    );
    await toggleBudgetTargetLock(fx.db, {
      companyId: fx.companyA,
      targetId: budgetTargetId,
      locked: true,
      actorUserId: fx.checkerUserId,
    });
    await assert.rejects(
      () =>
        applyBudgetRevision(fx.db, {
          companyId: fx.companyA,
          fiscalYear: '2026-27',
          revisionType: 'SUPPLEMENT',
          destinationTargetId: budgetTargetId,
          expenseType: 'CAPEX',
          amount: 100000,
          reason: 'Blocked while frozen',
          actorUserId: fx.checkerUserId,
        }),
      /locked|frozen/i
    );
    await toggleBudgetTargetLock(fx.db, {
      companyId: fx.companyA,
      targetId: budgetTargetId,
      locked: false,
      actorUserId: fx.checkerUserId,
    });
    await applyBudgetRevision(fx.db, {
      companyId: fx.companyA,
      fiscalYear: '2026-27',
      revisionType: 'SUPPLEMENT',
      destinationTargetId: budgetTargetId,
      expenseType: 'CAPEX',
      amount: 100000,
      reason: 'Board-approved tooling expansion',
      actorUserId: fx.checkerUserId,
    });

    // 4. Wave 6F + 6G + 6B — Procurement PR -> PO -> GRN -> Controlled Capitalization + Balanced GL + Actualized Budget
    const prId = Number(
      await fx.db.executeInsert(
        `INSERT INTO procurement_requests (
          company_id, request_number, asset_domain, item_type, title, category_id, vendor_id,
          department_id, fiscal_year, capex_plan_id, requested_by_user_id, quantity, estimated_unit_cost, total_cost,
          status, po_number, po_date, received_quantity, capitalized_quantity, created_at, updated_at
        ) VALUES (?, 'PR-6J-001', 'EAM', 'EAM_ASSET', '5-Axis CNC Machining Centre', ?, ?, ?, '2026-27', ?, ?, 2, 100000.00, 200000.00, 'ORDERED', 'PO-6J-001', '2026-05-05', 0, 0, ?, ?)`,
        [fx.companyA, fx.catMachId, fx.vendorId, fx.deptMfg, plan.id, fx.makerUserId, fx.now, fx.now]
      )
    );
    await fx.db.withTransaction(async (tx) => {
      await syncProcurementBudgetCommitmentTx(tx, {
        companyId: fx.companyA,
        procurementRequestId: prId,
        requestNumber: 'PR-6J-001',
        fiscalYear: '2026-27',
        assetDomain: 'EAM',
        expenseType: 'CAPEX',
        departmentId: fx.deptMfg,
        capexPlanId: plan.id,
        targetStage: 'COMMITTED',
        amountPaise: toPaise(200000),
        strictBudgetCheck: true,
        actorUserId: fx.checkerUserId,
      });
    });

    const grn = await recordProcurementReceipt(fx.db, {
      companyId: fx.companyA,
      procurementRequestId: prId,
      receivedDate: '2026-05-15',
      receivedQuantity: 2,
      acceptedQuantity: 2,
      unitCost: 100000,
      invoiceNumber: 'INV-6J-001',
      invoiceDate: '2026-05-15',
      invoiceAmount: 200000,
      actorUserId: fx.makerUserId,
    });
    assert.equal(grn.three_way_match_status, 'MATCHED');

    const capRes = await capitalizeProcurementReceipt(fx.db, {
      companyId: fx.companyA,
      receiptId: grn.id,
      capitalizationDate: '2026-05-20',
      serialNumbers: ['CNC-6J-001', 'CNC-6J-002'],
      warrantyMonths: 24,
      depreciationMethod: 'SLM',
      usefulLifeMonths: 120,
      actorUserId: fx.checkerUserId,
    });
    assert.equal(capRes.minted_asset_ids.length, 2);
    assert.equal(capRes.total_capitalized, 200000);

    // Budget summary must reflect exact BigInt actualization (600,000 - 200,000 = 400,000 available)
    const budgetSummary = await computeBudgetControlSummary(fx.db, fx.companyA, '2026-27');
    assert.equal(budgetSummary.totals.approved_budget, 600000);
    assert.equal(budgetSummary.totals.actual_spend, 200000);
    assert.equal(budgetSummary.totals.available_balance, 400000);

    // Wave 6B: Single-book isolation + Zero-variance GL Reconciliation + Indian Income Tax Section 32 WDV
    assert.throws(() => assertSingleBookScope('ALL'), /MULTI_BOOK_AGGREGATION_FORBIDDEN/);
    const glRec = await buildGlReconciliationReport(fx.db, {
      companyId: fx.companyA,
      financialBookId: fx.statBookId,
    });
    assert.equal(glRec.summary.isBalanced, true, 'GL reconciliation must be strictly balanced');
    assert.equal(glRec.summary.variance, '0.00');

    const taxLedger = await upsertAndComputeTaxBlockLedger(fx.db, {
      companyId: fx.companyA,
      taxBlockId: fx.taxBlockId,
      fiscalYear: '2026-27',
      explicitOpeningWdv: '100000.00',
      additionsGte180Days: '200000.00',
      additionsLt180Days: '0.00',
      disposalConsideration: '0.00',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(taxLedger.statutoryDisclosure.isFilingReadyStatutoryReturn, false);
    assert.ok(taxLedger.statutoryDisclosure.disclaimer.includes('NOT a statutory filing-ready'));
    assert.ok(taxLedger.statutoryDisclosure.supportedRules.length > 0);

    // 5. Wave 6H — Stage-2 Bulk Asset Import (.xlsx template round-trip + Opening Balance Zero-Double-Depreciation)
    const templateBuf = await generateFinanceAssetTemplateWorkbook();
    assert.ok(templateBuf.length > 1000, 'Finance Excel template buffer must be non-empty');
    const templateParsed = await parseSpreadsheetInput({
      file_base64: templateBuf.toString('base64'),
      filename: 'finance_template.xlsx',
    });
    assert.ok(templateParsed.headers.includes('AccumulatedDepreciation'), 'Finance template must include Stage-2 fields');

    const importUser: AuthenticatedUser = {
      id: fx.checkerUserId,
      company_id: fx.companyA,
      employee_id: null,
      username: 'w6j_checker',
      display_name: 'Closure Checker',
      role_code: 'Administrator',
      authz: {
        userId: fx.checkerUserId,
        isGlobalAdmin: true,
        hasGlobalScope: true,
        globalPermissions: new Set(['assets.import', 'assets.read', 'financial.profiles.create']),
        companyPermissions: new Map([
          [fx.companyA, new Set(['assets.import', 'assets.read', 'financial.profiles.create'])],
        ]),
        sitePermissions: new Map(),
        workflowDelegations: [],
        allowedCompanyIds: [fx.companyA],
        allowedSiteIdsByCompany: new Map(),
        assignedRoleCodes: ['GLOBAL_ADMIN'],
      } as any,
    };
    const stage2Row = {
      AssetName: 'Imported Hydraulic Press',
      Level1Category: 'MACHINERY',
      AssetClass: 'CLS-PM',
      Branch: 'PUN-HQ',
      PurchasedDate: '2024-04-01',
      CapitalizationDate: '2024-04-01',
      DatePutToUse: '2024-04-01',
      PurchasedPrice: '120000.00',
      CustomerAssetNo: 'CUST-6J-7788',
      BarcodeOption: 'CUSTOMER_ASSET_NO',
      CostCenter: 'CC-MFG-01',
      GLAccount: '150100',
      PODate: '2024-03-10',
      ReceivedDate: '2024-03-25',
      BillNo: 'INV-IMP-6J',
      BillDate: '2024-03-25',
      Quantity: '1',
      IsDepApplicable: 'Yes',
      AccumulatedDepreciation: '24000.00',
      OpeningBalanceAsOf: '2026-03-31',
      TaxOpeningWDV: '85000.00',
      UsefulLifeMonths: '120',
      DepreciationMethod: 'SLM',
    };
    const execImport = await executeValidatedAssetImport(
      importUser,
      fx.companyA,
      [stage2Row],
      {
        filename: 'stage2_closure.xlsx',
        fileFormat: 'XLSX',
        skipInvalidOrDuplicates: false,
        autoCreateLocations: true,
        openingBalanceStatus: 'APPROVED',
      },
      fx.db
    );
    assert.equal(execImport.success, true, `Stage-2 import must succeed: ${JSON.stringify(execImport)}`);
    assert.equal(execImport.importedCount, 1);
    assert.ok(execImport.batchId && execImport.batchId > 0);
    assert.ok(execImport.fileSha256 && execImport.fileSha256.length === 64);

    const importedAsset = await fx.db.queryOne<any>(
      `SELECT * FROM assets WHERE company_id = ? AND customer_asset_number = 'CUST-6J-7788'`,
      [fx.companyA]
    );
    assert.ok(importedAsset, 'Stage-2 imported asset must exist');
    assert.equal(importedAsset.asset_tag, 'CUST-6J-7788');
    assert.equal(importedAsset.barcode_option, 'CUSTOMER_ASSET_NO');
    const valCtx = await loadValuationContextForAssetsAsync([importedAsset.id], fx.db, {
      companyId: fx.companyA,
      financialBookId: fx.statBookId,
    });
    const valAtCutoff = resolveAssetValuationAsOf(importedAsset, '2026-03-31', {
      profiles: valCtx.profilesByAssetId.get(importedAsset.id) ?? [],
      financialBookId: fx.statBookId,
    });
    assert.equal(valAtCutoff.accumulatedDepreciation, 24000, 'Imported opening balance must prevent pre-cutover double depreciation');
    assert.equal(valAtCutoff.netBookValue, 96000);

    // 6. Wave 6C — Controlled Transfer, Custody Handover, Exact-Sum Value Split & Maker-Checker Retirement
    const targetAssetId = capRes.minted_asset_ids[0];
    const xfer = await createTransferRequest(fx.db, {
      assetId: targetAssetId,
      toCompanyId: fx.companyA,
      toSiteId: fx.siteA2,
      toEmployeeId: fx.empA2,
      effectiveDate: '2026-05-25',
      reason: 'Rebalance CNC capacity to Chennai plant',
      actorUserId: fx.makerUserId,
    });
    await assert.rejects(
      () =>
        reviewTransferRequest(fx.db, {
          transferId: xfer.id,
          decision: 'APPROVE',
          approverUserId: fx.makerUserId,
        }),
      /MAKER_CHECKER_VIOLATION/i
    );
    await reviewTransferRequest(fx.db, {
      transferId: xfer.id,
      decision: 'APPROVE',
      approverUserId: fx.checkerUserId,
    });
    await dispatchTransferRequest(fx.db, {
      transferId: xfer.id,
      gatepassNumber: 'GP-6J-001',
      dispatchNotes: 'Dispatched via insured carrier',
      actorUserId: fx.makerUserId,
    });
    const recvRes = await receiveTransferRequest(fx.db, {
      transferId: xfer.id,
      receivingCondition: 'GOOD',
      receivingNotes: 'Inspected at Chennai Plant',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(recvRes.transfer.status, 'RECEIVED');

    const latestCustody = await fx.db.queryOne<any>(
      `SELECT id FROM asset_custody_events WHERE asset_id = ? ORDER BY id DESC LIMIT 1`,
      [targetAssetId]
    );
    assert.ok(latestCustody?.id, 'Transfer receipt must create custody handover event');
    const ackRes = await acknowledgeCustodyEvent(fx.db, {
      eventId: Number(latestCustody.id),
      companyId: fx.companyA,
      employeeId: fx.empA2,
      notes: 'Received in good condition at Chennai Plant',
      actorUserId: fx.checkerUserId,
    });
    assert.ok(ackRes.acknowledged_at, 'Custody handover acknowledgement timestamp must be recorded');

    // Exact-sum value split on second capitalized asset (100,000 -> 60,000 + 40,000)
    const splitSourceId = capRes.minted_asset_ids[1];
    const splitRes = await splitAssetByValue(fx.db, {
      companyId: fx.companyA,
      assetId: splitSourceId,
      components: [
        { name: 'CNC Base Unit', grossCost: '60000.00', usefulLifeMonths: 120 },
        { name: 'CNC Robotic Loader', grossCost: '40000.00', usefulLifeMonths: 120 },
      ],
      effectiveDate: '2026-05-26',
      reason: 'Componentize robotic loader for independent maintenance',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(splitRes.createdAssets.length, 2);

    // Maker-checker retirement request on one component
    const retReq = await createRetirementRequest(fx.db, {
      companyId: fx.companyA,
      assetId: Number(splitRes.createdAssets[1].id),
      retirementType: 'BUYBACK',
      proposedDisposalDate: '2026-06-15',
      estimatedProceeds: '35000.00',
      reason: 'Vendor trade-in upgrade',
      actorUserId: fx.makerUserId,
    });
    await assert.rejects(
      () =>
        reviewRetirementRequest(fx.db, {
          requestId: retReq.id,
          companyId: fx.companyA,
          decision: 'APPROVE',
          approverUserId: fx.makerUserId,
        }),
      /MAKER_CHECKER_VIOLATION/i
    );
    const retApproved = await reviewRetirementRequest(fx.db, {
      requestId: retReq.id,
      companyId: fx.companyA,
      decision: 'APPROVE',
      approverUserId: fx.checkerUserId,
    });
    assert.equal(retApproved.status, 'APPROVED');
  } finally {
    await cleanupFixture(fx.db, fx.tmpDir);
  }
});

test('Wave 6J — Verification Batch 2: ITAM/SAM (6D), EAM Maintenance (6E), Verification/Warranty (6F), Automation/Webhooks (6I) & Exhaustive Wave 6 RBAC/Tenant Audit', async () => {
  const fx = await createClosureFixture('assetplus-w6j-b2-');
  try {
    // 1. Seed ITAM + EAM + Verification assets & contracts
    const expiringDate = new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);

    const appSrvId = Number(
      await fx.db.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, asset_tag, name, serial_number, category_id, asset_class_id, site_id,
           acquisition_date, acquisition_cost, currency_code, status, warranty_end_date,
           created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'AST-IT-6J-01', 'BC-ERP-01', 'ERP App Server 01', 'SN-ERP-01', ?, ?, ?, '2025-01-10', '250000.00', 'INR', 'ACTIVE', ?, ?, ?, ?, ?)`,
        [fx.companyA, fx.catMachId, fx.classMachId, fx.siteA1, expiringDate, fx.now, fx.makerUserId, fx.now, fx.makerUserId]
      )
    );
    const dbSrvId = Number(
      await fx.db.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, asset_tag, name, serial_number, category_id, asset_class_id, site_id,
           acquisition_date, acquisition_cost, currency_code, status,
           created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'AST-IT-6J-02', 'BC-DB-01', 'ERP DB Server 01', 'SN-DB-01', ?, ?, ?, '2025-01-10', '350000.00', 'INR', 'ACTIVE', ?, ?, ?, ?)`,
        [fx.companyA, fx.catMachId, fx.classMachId, fx.siteA1, fx.now, fx.makerUserId, fx.now, fx.makerUserId]
      )
    );

    // 2. Wave 6D — Discovery, CMDB Cycle Guard & Idle Software Allocation + Policy
    const disc = await ingestHardwareDiscoveryBatch(fx.db, {
      companyId: fx.companyA,
      sourceSystem: 'SCCM_SYNC',
      actorUserId: fx.adminUserA,
      records: [
        {
          serial_number: 'SN-ERP-01',
          os_name: 'Linux',
          os_version: '9.4',
          ram_gb: 64,
          mdm_enrolled: true,
          installed_software: [{ software_name: 'SolidWorks Pro', publisher: 'Dassault', version: '2026' }],
        },
      ],
    });
    assert.equal(disc.matched_count, 1);

    await createCmdbRelationship(fx.db, {
      companyId: fx.companyA,
      sourceAssetId: appSrvId,
      targetAssetId: dbSrvId,
      relationshipType: 'DEPENDS_ON',
      criticality: 'CRITICAL',
      actorUserId: fx.adminUserA,
    });
    await assert.rejects(
      () =>
        createCmdbRelationship(fx.db, {
          companyId: fx.companyA,
          sourceAssetId: dbSrvId,
          targetAssetId: appSrvId,
          relationshipType: 'DEPENDS_ON',
          actorUserId: fx.adminUserA,
        }),
      /Circular CMDB dependency/i
    );

    const licId = Number(
      await fx.db.executeInsert(
        `INSERT INTO itam_software_licenses
         (company_id, software_name, publisher, version, license_type, license_key, total_seats, allocated_seats, unit_cost, renewal_date, compliance_status, created_at, updated_at)
         VALUES (?, 'SolidWorks Pro', 'Dassault', '2026', 'SUBSCRIPTION', 'SWKS-8811-4422-9901', 5, 1, 2500.00, '2027-06-30', 'COMPLIANT', ?, ?)`,
        [fx.companyA, fx.now, fx.now]
      )
    );
    await fx.db.executeInsert(
      `INSERT INTO itam_software_allocations (company_id, license_id, employee_id, assigned_at, last_used_at, status)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE')`,
      [fx.companyA, licId, fx.empA1, sixtyDaysAgo, sixtyDaysAgo]
    );
    await upsertSamReclamationPolicy(fx.db, {
      companyId: fx.companyA,
      policyName: '45-Day Idle CAD Policy',
      inactivityDaysThreshold: 45,
      actorUserId: fx.adminUserA,
    });

    // 3. Wave 6E — Due PM Schedule, Monotonic Meter & Spare Parts Issue
    const pm = await createPmSchedule(fx.db, {
      companyId: fx.companyA,
      assetId: appSrvId,
      title: 'Quarterly Server Thermal & Firmware Inspection',
      woType: 'PREVENTIVE',
      triggerType: 'TIME_BASED',
      frequencyDays: 90,
      nextDueDate: yesterday,
      priority: 'HIGH',
      checklist: ['Inspect fan telemetry', 'Verify UPS failover'],
      actorUserId: fx.adminUserA,
    });
    assert.ok(pm && pm.id > 0);
    const pmId = pm.id;

    await recordMeterReadingAndEvaluateTriggers(fx.db, {
      companyId: fx.companyA,
      assetId: appSrvId,
      readingValue: 1200,
      meterUnit: 'hrs',
      actorUserId: fx.adminUserA,
    });
    const partId = Number(
      await fx.db.executeInsert(
        `INSERT INTO eam_spare_parts (company_id, part_number, name, compatible_eam_class, quantity_on_hand, reorder_point, unit_cost, unit_of_measure, updated_at)
         VALUES (?, 'SP-FAN-01', 'Redundant Cooling Fan', 'MACHINERY', 10, 2, 1500.00, 'PCS', ?)`,
        [fx.companyA, fx.now]
      )
    );

    // 4. Wave 6F — Expiring Contract + Physical Verification Batch Scan & SHA-256 Maker-Checker Sign-Off
    await fx.db.executeInsert(
      `INSERT INTO contracts (
         company_id, contract_number, title, contract_type, domain_scope, vendor_id,
         start_date, end_date, billing_cycle, recurring_cost, annual_value, status, created_at, updated_at
       ) VALUES (?, 'AMC-6J-001', 'Data Center Critical AMC', 'AMC', 'ITAM', ?, '2025-06-01', ?, 'ANNUAL', 120000, 120000, 'ACTIVE', ?, ?)`,
      [fx.companyA, fx.vendorId, expiringDate, fx.now, fx.now]
    );
    const campId = Number(
      await fx.db.executeInsert(
        `INSERT INTO verification_campaigns (
           campaign_number, title, company_id, site_id, status, start_date, due_date,
           assigned_officer_id, total_assets, verified_count, discrepancies_count,
           created_at, created_by_user_id, updated_at
         ) VALUES ('PVC-6J-0001', 'FY26 Closure Audit', ?, ?, 'ACTIVE', ?, ?, ?, 2, 0, 0, ?, ?, ?)`,
        [fx.companyA, fx.siteA1, yesterday, expiringDate, fx.makerUserId, fx.now, fx.makerUserId, fx.now]
      )
    );
    await fx.db.execute(
      `INSERT INTO verification_campaign_assets (campaign_id, asset_id, status, self_verification_status)
       VALUES (?, ?, 'PENDING', 'PENDING'), (?, ?, 'PENDING', 'PENDING')`,
      [campId, appSrvId, campId, dbSrvId]
    );
    const scanOut = await executeBatchVerificationScans(fx.db, {
      companyId: fx.companyA,
      campaignId: campId,
      scans: [
        { identifier: 'BC-ERP-01', condition_verified: 'GOOD' },
        { identifier: 'BC-DB-01', condition_verified: 'EXCELLENT' },
      ],
      actorUserId: fx.makerUserId,
    });
    assert.equal(scanOut.verified_in_batch, 2);
    const signoff = await closeVerificationCampaignWithSignoff(fx.db, {
      companyId: fx.companyA,
      campaignId: campId,
      signoffNotes: '100% verified cleanly during Wave 6J closure',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(signoff.status, 'COMPLETED');
    assert.equal(signoff.signoff_hash.length, 64, 'Campaign sign-off must generate tamper-evident SHA-256 hash');

    // 5. Wave 6I — Unified Scheduled Automation Orchestrator + Signed Webhook Delivery + Maintenance Barrier
    assert.throws(() => validateSafeOutboundUrl('http://127.0.0.1:9000/hook'), /Blocked/i);
    assert.throws(() => validateSafeOutboundUrl('http://169.254.169.254/latest/meta-data/'), /Blocked/i);

    const hookSecret = 'whsec_closure_6j_key_4321';
    const ep = await createIntegrationEndpoint(fx.db, {
      companyId: fx.companyA,
      code: 'ERP_CLOSURE_HOOK',
      name: 'Enterprise ERP Webhook',
      connectorType: 'WEBHOOK',
      targetUrl: 'https://erp.closure.example.com/hooks/assetplus',
      authMode: 'HMAC_SHA256',
      secretValue: hookSecret,
      eventTypes: ['CONTRACT_EXPIRING', 'WARRANTY_EXPIRING'],
      maxRetries: 2,
      actorUserId: fx.adminUserA,
    });
    assert.equal(ep.secret_masked, '••••••••4321');

    await createNotificationRule(fx.db, {
      companyId: fx.companyA,
      name: 'Expiry Digest Alert Rule',
      eventType: 'CONTRACT_EXPIRING',
      severityMin: 'WARNING',
      channelType: 'IN_APP',
      recipientRoles: ['Administrator'],
      actorUserId: fx.adminUserA,
    });

    await ensureDefaultAutomationJobsForCompany(fx.db, fx.companyA);
    const jobs = await listAutomationJobs(fx.db, fx.companyA);
    assert.ok(jobs.length >= 6);

    const byKey = new Map(jobs.map((j) => [j.job_key, j]));

    // Run PM_WORK_ORDER_GENERATION -> generates work order for our due PM schedule
    const pmJobRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: byKey.get('PM_WORK_ORDER_GENERATION')!.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
    });
    assert.equal(pmJobRun.status, 'COMPLETED');
    assert.ok(pmJobRun.items_processed >= 1, 'PM automation job must generate due work order');

    // Issue spare part to the generated work order to prove EAM stock + WO cost continuity
    const generatedWo = await fx.db.queryOne<any>(
      `SELECT id FROM eam_work_orders WHERE company_id = ? AND pm_schedule_id = ? ORDER BY id DESC LIMIT 1`,
      [fx.companyA, pmId]
    );
    assert.ok(generatedWo?.id, 'Due PM work order must exist in eam_work_orders');
    const issueRes = await issueSparePartToWorkOrder(fx.db, {
      companyId: fx.companyA,
      workOrderId: Number(generatedWo.id),
      sparePartId: partId,
      quantity: 2,
      actorUserId: fx.adminUserA,
    });
    assert.equal(issueRes.balance_after, 8);
    assert.equal(issueRes.parts_cost, 3000);

    // Run SAM_RECLAMATION_SCAN -> flags idle CAD license seat
    const samJobRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: byKey.get('SAM_RECLAMATION_SCAN')!.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
    });
    assert.equal(samJobRun.status, 'COMPLETED');
    assert.ok(samJobRun.items_processed >= 1, 'SAM reclamation job must flag idle seat');

    // Run WARRANTY_CONTRACT_EXPIRY_DIGEST -> emits in-app notification + webhook outbox event
    const expJobRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: byKey.get('WARRANTY_CONTRACT_EXPIRY_DIGEST')!.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
    });
    assert.equal(expJobRun.status, 'COMPLETED');
    assert.ok(expJobRun.items_processed >= 2, 'Expiry digest must detect both expiring asset warranty and vendor contract');

    const adminInbox = await listUserNotifications(fx.db, fx.companyA, fx.adminUserA);
    assert.ok(adminInbox.unread_count >= 1, 'Admin inbox must receive expiry alert notification');

    // Run OUTBOX_DELIVERY_DRAIN with captured transport -> verify valid HMAC-SHA256 signature & attempt log
    const deliveredRequests: Array<{ headers: Record<string, string>; body: string }> = [];
    const mockTransport: OutboundHttpTransport = async (req) => {
      deliveredRequests.push({ headers: req.headers, body: req.body });
      return { status: 200, ok: true, bodyText: '{"received":true}' };
    };
    const drainRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: byKey.get('OUTBOX_DELIVERY_DRAIN')!.id,
      triggerType: 'MANUAL',
      triggeredByUserId: fx.adminUserA,
      transport: mockTransport,
    });
    assert.equal(drainRun.status, 'COMPLETED');
    assert.ok(deliveredRequests.length >= 1, 'Webhook outbox event must be delivered');
    const req0 = deliveredRequests[0];
    assert.equal(
      verifyWebhookSignature(
        hookSecret,
        req0.headers['X-AssetPlus-Timestamp'],
        req0.body,
        req0.headers['X-AssetPlus-Signature-256']
      ),
      true,
      'Delivered webhook payload must carry a valid HMAC-SHA256 signature'
    );
    const outboxRow = await fx.db.queryOne<any>(
      `SELECT id, status FROM integration_outbox_events WHERE company_id = ? AND status = 'DELIVERED' LIMIT 1`,
      [fx.companyA]
    );
    assert.ok(outboxRow?.id);
    const attempts = await listDeliveryAttempts(fx.db, fx.companyA, Number(outboxRow.id));
    assert.ok(attempts.length >= 1 && attempts[0].status === 'DELIVERED');

    // Verify maintenance barrier cleanly skips scheduled automation jobs
    const barrierRun = await runAutomationJob(fx.db, {
      companyId: fx.companyA,
      scheduleId: byKey.get('OUTBOX_DELIVERY_DRAIN')!.id,
      triggerType: 'SCHEDULED',
      simulateMaintenanceBarrier: true,
    });
    assert.equal(barrierRun.status, 'SKIPPED_MAINTENANCE');

    // 6. Cross-Tenant Isolation Verification (Company B sees zero records from Company A)
    assert.equal((await listCapexPlans(fx.db, fx.companyB)).length, 0);
    assert.equal((await listIntegrationEndpoints(fx.db, fx.companyB)).length, 0);
    assert.equal((await listNotificationRules(fx.db, fx.companyB)).length, 0);
    assert.equal((await listCmdbRelationships(fx.db, fx.companyB)).length, 0);
    assert.equal((await listPmSchedules(fx.db, fx.companyB)).length, 0);
    assert.equal((await listWarrantyClaims(fx.db, fx.companyB)).length, 0);

    // 7. Exhaustive Automated Deny-by-Default RBAC Route Registry Audit across ALL Wave 6 Route Files
    const routeFiles = [
      'server/routes/enterpriseMasterDataRoutes.ts',
      'server/routes/enterpriseFinanceTaxRoutes.ts',
      'server/routes/assetLifecycleRoutes.ts',
      'server/routes/automationIntegrationRoutes.ts',
      'server/itamRoutes.ts',
      'server/eamRoutes.ts',
      'server/platformRoutes.ts',
      'server/verificationRoutes.ts',
      'server/budgetRoutes.ts',
      'server/routes/assetRoutes.ts',
    ];
    const routeRegex = /\b(?:app|router)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
    const unregistered: string[] = [];
    let auditedCount = 0;

    for (const relPath of routeFiles) {
      const fullPath = path.resolve(process.cwd(), relPath);
      const src = fs.readFileSync(fullPath, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = routeRegex.exec(src)) !== null) {
        const method = match[1].toUpperCase();
        const rawRoute = match[2];
        if (!rawRoute.startsWith('/api/')) continue;
        // Substitute Express :params with representative sample values and strip /api mount prefix
        const samplePath = rawRoute
          .replace(/^\/api(?=\/|$)/, '')
          .replace(/:([a-zA-Z0-9_]+)/g, (_m, paramName) => {
            if (paramName.toLowerCase().includes('entity')) return 'locations';
            return '42';
          });
        auditedCount++;
        const rule = matchRouteAuthorizationRule(method, samplePath);
        if (!rule) {
          unregistered.push(`${method} ${rawRoute} (in ${relPath})`);
        }
      }
    }

    assert.ok(auditedCount >= 100, `Expected >=100 audited API routes across Wave 6 modules, found ${auditedCount}`);
    assert.deepEqual(
      unregistered,
      [],
      `Every Wave 6 API route must be registered in routeAuthorizationRegistry.ts; missing:\n${unregistered.join('\n')}`
    );
  } finally {
    await cleanupFixture(fx.db, fx.tmpDir);
  }
});
