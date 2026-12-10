/**
 * AssetPlus Enterprise Edition — Wave 6 Batch 2 Focused Isolated Verification
 *
 * Strictly executes ONLY 2 focused isolated checks against temporary SQLite DBs:
 *  - Check 1: Wave 6C Fixed Asset Lifecycle Enhancements (Intra/Inter-Company Transfers,
 *    Maker-Checker Approvals, Balanced GL Postings, Custody Acknowledgement, Exact-BigInt
 *    Quantity/Value Split, Asset Merge, Component Hierarchy Cycle Guard, Retirement Approval & RBAC)
 *  - Check 2: Wave 6H Advanced Bulk Asset Import (All 18 Deferred Stage-2 Fields,
 *    Finance Excel Template Round-Trip, Opening Balance Continuity, Non-Depreciable Valuation,
 *    Bulk Quantity Movements & Batch Governance Ledger)
 *
 * Never touches `data/inasset.db` and never regenerates Inteva demo data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { runPendingMigrations, verifyAppliedMigrationChecksums } from './database/versionedMigrations.ts';
import {
  acknowledgeCustodyEvent,
  allocateBigIntProportionally,
  createRetirementRequest,
  createTransferRequest,
  dispatchTransferRequest,
  mergeAssets,
  receiveTransferRequest,
  reviewRetirementRequest,
  reviewTransferRequest,
  splitAssetByValue,
  splitAssetQuantity,
  updateAssetComponentLink,
} from './services/assetLifecycleService.ts';
import {
  buildGlReconciliationReport,
  parseDecimalToScaled4,
} from './services/enterpriseFinanceTaxService.ts';
import {
  evaluateAssetImportRows,
  executeValidatedAssetImport,
  generateFinanceAssetTemplateWorkbook,
  parseSpreadsheetInput,
} from './assetImportService.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from './valuationService.ts';
import { ROUTE_AUTHORIZATION_RULES } from './rbac/routeAuthorizationRegistry.ts';
import { AuthenticatedUser } from './authHelpers.ts';

async function createIsolatedBatch2Db() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave6-b2-'));
  const dbPath = path.join(tmpDir, 'wave6-b2-test.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const provider = new SqliteDatabaseProvider(rawDb, dbPath, true);

  const migResult = await runPendingMigrations(provider, { appliedBy: 'wave6-b2-test' });
  const checksumCheck = await verifyAppliedMigrationChecksums(provider);
  assert.equal(checksumCheck.valid, true, 'All historical + Wave 6 migration checksums must remain valid');
  assert.ok(migResult.applied.includes('2026.12.002'), 'Wave 6 Batch 2 migration 2026.12.002 must be applied');

  const now = new Date().toISOString();
  await provider.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  const compAId = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6A', 'Alpha Manufacturing Ltd', 'Alpha Manufacturing Limited', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const compBId = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6B', 'Beta Engineering Ltd', 'Beta Engineering Limited', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );

  const siteA1Id = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'PUN-01', 'Pune Plant 1', 'IND', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const siteA2Id = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'MUM-01', 'Mumbai Warehouse', 'IND', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const siteB1Id = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'BLR-01', 'Bengaluru Plant', 'IND', 1, ?, ?)`,
      [compBId, now, now]
    )
  );

  const deptAId = Number(
    await provider.executeInsert(
      `INSERT INTO departments (company_id, code, name, created_at, updated_at)
       VALUES (?, 'MFG', 'Manufacturing', ?, ?)`,
      [compAId, now, now]
    )
  );

  const empA1Id = Number(
    await provider.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, site_id, department_id, employment_status, created_at, updated_at)
       VALUES (?, 'EMP-001', 'Aarav', 'Kulkarni', 'Aarav Kulkarni', 'aarav@example.com', ?, ?, 'ACTIVE', ?, ?)`,
      [compAId, siteA1Id, deptAId, now, now]
    )
  );
  const empA2Id = Number(
    await provider.executeInsert(
      `INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, site_id, department_id, employment_status, created_at, updated_at)
       VALUES (?, 'EMP-002', 'Meera', 'Joshi', 'Meera Joshi', 'meera@example.com', ?, ?, 'ACTIVE', ?, ?)`,
      [compAId, siteA2Id, deptAId, now, now]
    )
  );

  const makerUserId = Number(
    await provider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (?, 'b2maker', 'Batch2 Maker', 'hash-placeholder', 'Finance', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const checkerUserId = Number(
    await provider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (?, 'b2checker', 'Batch2 Checker', 'hash-placeholder', 'Administrator', 1, ?, ?)`,
      [compAId, now, now]
    )
  );

  const catMachId = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('MACHINERY', 'Plant & Machinery', 1, ?, ?)`,
      [now, now]
    )
  );
  const catFurnId = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('FURNITURE', 'Office Furniture', 1, ?, ?)`,
      [now, now]
    )
  );
  const classMachId = Number(
    await provider.executeInsert(
      `INSERT INTO asset_classes (scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, is_active, created_at, updated_at)
       VALUES (?, 'CLS-PLANT-MACH', 'Plant & Machinery', 120, '5.00', 'SLM', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const classFurnId = Number(
    await provider.executeInsert(
      `INSERT INTO asset_classes (scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, is_active, created_at, updated_at)
       VALUES (?, 'CLS-OFFICE-EQ', 'Furniture & Fixtures', 120, '5.00', 'SLM', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  await provider.execute(
    `INSERT INTO category_accounting_class_mappings (category_id, asset_class_id, is_default) VALUES (?, ?, 1), (?, ?, 1)`,
    [catMachId, classMachId, catFurnId, classFurnId]
  );

  const vendorId = Number(
    await provider.executeInsert(
      `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
       VALUES (NULL, 'VND-SIEMENS', 'Siemens Industrial Systems', 1, ?, ?)`,
      [now, now]
    )
  );

  const bookAId = Number(
    await provider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'STAT', 'Statutory Book A', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const bookBId = Number(
    await provider.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'STAT', 'Statutory Book B', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [compBId, now, now]
    )
  );

  const ccAId = Number(
    await provider.executeInsert(
      `INSERT INTO cost_centers (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'CC-MFG-01', 'Manufacturing Line 1', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const glPostableId = Number(
    await provider.executeInsert(
      `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, is_postable, is_active, created_at, updated_at)
       VALUES (?, '150100', 'Plant & Machinery Gross Block', 'ASSET', 1, 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  await provider.executeInsert(
    `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, is_postable, is_active, created_at, updated_at)
     VALUES (?, '150000', 'Fixed Assets Summary Header', 'ASSET', 0, 1, ?, ?)`,
    [compAId, now, now]
  );

  // Create open FY 2025-26 and closed FY 2024-25 calendar & periods for both companies
  for (const [cid, bid] of [
    [compAId, bookAId],
    [compBId, bookBId],
  ] as const) {
    const calId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_calendars (company_id, calendar_code, calendar_name, fy_start_month, fy_end_month, period_frequency, is_default, is_active, created_at, updated_at)
         VALUES (?, 'FY-IND', 'Indian Fiscal Calendar', 4, 3, 'MONTHLY', 1, 1, ?, ?)`,
        [cid, now, now]
      )
    );
    await provider.execute(
      `INSERT INTO financial_periods (
         company_id, calendar_id, financial_book_id, fiscal_year, period_number, period_code, period_name,
         period_start, period_end, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'FY2025-26', 1, 'FY2526-P01', 'FY2025-26 Open', '2025-04-01', '2026-03-31', 'OPEN', ?, ?)`,
      [cid, calId, bid, now, now]
    );
    await provider.execute(
      `INSERT INTO financial_periods (
         company_id, calendar_id, financial_book_id, fiscal_year, period_number, period_code, period_name,
         period_start, period_end, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'FY2024-25', 12, 'FY2425-P12', 'FY2024-25 Closed', '2024-04-01', '2025-03-31', 'CLOSED', ?, ?)`,
      [cid, calId, bid, now, now]
    );
  }

  return {
    provider,
    tmpDir,
    compAId,
    compBId,
    siteA1Id,
    siteA2Id,
    siteB1Id,
    deptAId,
    empA1Id,
    empA2Id,
    makerUserId,
    checkerUserId,
    catMachId,
    catFurnId,
    classMachId,
    classFurnId,
    vendorId,
    bookAId,
    bookBId,
    ccAId,
    glPostableId,
    cleanup: async () => {
      await provider.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeGlobalAdminUser(id: number, companyId: number): AuthenticatedUser {
  return {
    id,
    company_id: companyId,
    employee_id: null,
    username: 'b2admin',
    display_name: 'Batch2 Admin',
    role_code: 'Administrator',
    authz: {
      userId: id,
      isGlobalAdmin: true,
      hasGlobalScope: true,
      globalPermissions: new Set(['assets.import', 'assets.read', 'financial.profiles.create']),
      companyPermissions: new Map([[companyId, new Set(['assets.import', 'assets.read', 'financial.profiles.create'])]]),
      sitePermissions: new Map(),
      workflowDelegations: [],
      allowedCompanyIds: [companyId],
      allowedSiteIdsByCompany: new Map(),
      assignedRoleCodes: ['GLOBAL_ADMIN'],
    } as any,
  };
}

async function seedTestAsset(
  provider: SqliteDatabaseProvider,
  opts: {
    companyId: number;
    bookId: number;
    siteId: number;
    categoryId: number;
    classId: number;
    assetNumber: string;
    name: string;
    cost: string;
    residual?: string;
    usefulLifeMonths?: number;
    capitalizationDate?: string;
    quantity?: number;
    employeeId?: number | null;
    actorUserId?: number;
  }
): Promise<number> {
  const now = new Date().toISOString();
  const qty = opts.quantity ?? 1;
  const capDate = opts.capitalizationDate ?? '2025-04-01';
  const residual = opts.residual ?? '0.00';
  const life = opts.usefulLifeMonths ?? 60;
  const actorId = opts.actorUserId ?? 1;

  const assetId = Number(
    await provider.executeInsert(
      `INSERT INTO assets (
         company_id, asset_number, name, category_id, asset_class_id,
         site_id, assigned_employee_id, acquisition_date, acquisition_cost,
         currency_code, capitalization_type, ownership_type, status, condition_code,
         tracking_mode, quantity, operational_useful_life_months,
         created_at, created_by_user_id, updated_at, updated_by_user_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPITALIZED', 'OWNED', ?, 'GOOD', ?, ?, ?, ?, ?, ?, ?)`,
      [
        opts.companyId,
        opts.assetNumber,
        opts.name,
        opts.categoryId,
        opts.classId,
        opts.siteId,
        opts.employeeId ?? null,
        capDate,
        opts.cost,
        opts.employeeId ? 'IN_USE' : 'IN_STOCK',
        qty > 1 ? 'BULK' : 'INDIVIDUAL',
        qty,
        life,
        now,
        actorId,
        now,
        actorId,
      ]
    )
  );

  await provider.execute(
    `INSERT INTO asset_financial_profiles (
       company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
       capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
       book_method, depreciation_start_convention, depreciation_rounding, is_dep_applicable,
       effective_from, change_reason, created_by_user_id, created_at
     ) VALUES (?, ?, ?, 1, ?, ?, 'CAPITALIZED', ?, 'INR', ?, ?, 'SLM', 'PUT_TO_USE', 'PER_PERIOD', 1, ?, 'Test seed', ?, ?)`,
    [opts.companyId, assetId, opts.bookId, capDate, capDate, opts.cost, residual, life, capDate, actorId, now]
  );

  return assetId;
}

test('Check 1 — Wave 6C Fixed Asset Lifecycle Enhancements (Transfers, Custody, Split/Merge/Components, Retirement & RBAC)', async () => {
  const fx = await createIsolatedBatch2Db();
  try {
    // 1. Exact-BigInt proportional allocation zero-drift check
    const alloc = allocateBigIntProportionally(1000000000n, [3n, 3n, 3n]);
    assert.equal(alloc[0] + alloc[1] + alloc[2], 1000000000n, 'BigInt proportional split must have zero remainder loss');

    // 2. Intra-company transfer workflow + maker-checker guard
    const intraAssetId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000001',
      name: 'Hydraulic Press H1',
      cost: '120000.00',
      employeeId: fx.empA1Id,
    });

    const intraReq = await createTransferRequest(fx.provider, {
      assetId: intraAssetId,
      toCompanyId: fx.compAId,
      toSiteId: fx.siteA2Id,
      toEmployeeId: fx.empA2Id,
      effectiveDate: '2025-10-01',
      reason: 'Reallocate press to Mumbai line',
      actorUserId: fx.makerUserId,
    });
    assert.equal(intraReq.transfer_scope, 'INTRA_COMPANY');
    assert.equal(intraReq.status, 'PENDING_APPROVAL');

    // Self-approval must be blocked
    await assert.rejects(
      () =>
        reviewTransferRequest(fx.provider, {
          transferId: intraReq.id,
          decision: 'APPROVE',
          approverUserId: fx.makerUserId,
        }),
      /MAKER_CHECKER_VIOLATION/
    );

    const approvedIntra = await reviewTransferRequest(fx.provider, {
      transferId: intraReq.id,
      decision: 'APPROVE',
      approverUserId: fx.checkerUserId,
    });
    assert.equal(approvedIntra.status, 'APPROVED');

    const dispatchedIntra = await dispatchTransferRequest(fx.provider, {
      transferId: intraReq.id,
      gatepassNumber: 'GP-2025-101',
      dispatchNotes: 'Dispatched via insured carrier',
      actorUserId: fx.makerUserId,
    });
    assert.equal(dispatchedIntra.status, 'IN_TRANSIT');
    assert.equal(dispatchedIntra.gatepass_number, 'GP-2025-101');

    const receivedIntra = await receiveTransferRequest(fx.provider, {
      transferId: intraReq.id,
      receivingCondition: 'GOOD',
      receivingNotes: 'Inspected and installed',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(receivedIntra.transfer.status, 'RECEIVED');
    assert.equal(receivedIntra.destinationAssetId, intraAssetId);

    const movedAsset = await fx.provider.queryOne<any>('SELECT site_id, assigned_employee_id FROM assets WHERE id = ?', [
      intraAssetId,
    ]);
    assert.equal(Number(movedAsset.site_id), fx.siteA2Id);
    assert.equal(Number(movedAsset.assigned_employee_id), fx.empA2Id);

    // 3. Custody chain digital handover acknowledgement
    const custodyEvt = await fx.provider.queryOne<any>(
      'SELECT * FROM asset_custody_events WHERE asset_id = ? ORDER BY id DESC LIMIT 1',
      [intraAssetId]
    );
    assert.ok(custodyEvt, 'Transfer receipt should emit custody handover event');
    const acked = await acknowledgeCustodyEvent(fx.provider, {
      eventId: Number(custodyEvt.id),
      companyId: fx.compAId,
      employeeId: fx.empA2Id,
      actorUserId: fx.checkerUserId,
      notes: 'Digitally signed by receiver',
    });
    assert.ok(acked.acknowledged_at, 'Custody event must record acknowledgement timestamp');
    await assert.rejects(
      () =>
        acknowledgeCustodyEvent(fx.provider, {
          eventId: Number(custodyEvt.id),
          companyId: fx.compAId,
          actorUserId: fx.checkerUserId,
        }),
      /already been acknowledged/
    );

    // 4. Inter-company transfer with balanced GL entries, opening-balance continuity & closed-period guard
    const interAssetId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000002',
      name: 'Laser Cutter L2',
      cost: '600000.00',
      usefulLifeMonths: 60,
      capitalizationDate: '2025-04-01',
    });

    // Closed period must be rejected
    await assert.rejects(
      () =>
        createTransferRequest(fx.provider, {
          assetId: interAssetId,
          toCompanyId: fx.compBId,
          toSiteId: fx.siteB1Id,
          effectiveDate: '2025-02-15',
          reason: 'Backdated into closed FY2024-25',
          actorUserId: fx.makerUserId,
        }),
      /CLOSED|LOCKED|closed/i
    );

    const interReq = await createTransferRequest(fx.provider, {
      assetId: interAssetId,
      toCompanyId: fx.compBId,
      toSiteId: fx.siteB1Id,
      effectiveDate: '2025-10-01',
      reason: 'Transfer laser cutter to Beta Engineering entity',
      actorUserId: fx.makerUserId,
    });
    assert.equal(interReq.transfer_scope, 'INTER_COMPANY');

    await reviewTransferRequest(fx.provider, {
      transferId: interReq.id,
      decision: 'APPROVE',
      approverUserId: fx.checkerUserId,
    });
    const receivedInter = await receiveTransferRequest(fx.provider, {
      transferId: interReq.id,
      receivingCondition: 'GOOD',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(receivedInter.transfer.status, 'RECEIVED');
    assert.notEqual(receivedInter.destinationAssetId, interAssetId);
    assert.ok(receivedInter.financialTransactionId, 'Inter-company transfer must post GL transaction');

    const srcAfterInter = await fx.provider.queryOne<any>('SELECT status FROM assets WHERE id = ?', [interAssetId]);
    assert.equal(srcAfterInter.status, 'TRANSFERRED_OUT');

    const dstAsset = await fx.provider.queryOne<any>(
      'SELECT company_id, transferred_from_asset_id, acquisition_cost FROM assets WHERE id = ?',
      [receivedInter.destinationAssetId]
    );
    assert.equal(Number(dstAsset.company_id), fx.compBId);
    assert.equal(Number(dstAsset.transferred_from_asset_id), interAssetId);

    const dstProfile = await fx.provider.queryOne<any>(
      'SELECT opening_balance_status, opening_accumulated_depreciation FROM asset_financial_profiles WHERE asset_id = ?',
      [receivedInter.destinationAssetId]
    );
    assert.equal(dstProfile.opening_balance_status, 'APPROVED');
    assert.ok(Number(dstProfile.opening_accumulated_depreciation) > 0, 'Acc dep continuity must carry forward');

    const glReconA = await buildGlReconciliationReport(fx.provider, {
      companyId: fx.compAId,
      financialBookId: fx.bookAId,
    });
    assert.equal(glReconA.summary.isBalanced, true, 'Source entity inter-company GL entries must balance');
    assert.ok(glReconA.summary.sourceLineCounts.financialTransactionLines >= 2, 'Source entity must have posted GL lines');
    const glReconB = await buildGlReconciliationReport(fx.provider, {
      companyId: fx.compBId,
      financialBookId: fx.bookBId,
    });
    assert.equal(glReconB.summary.isBalanced, true, 'Destination entity inter-company GL entries must balance');
    assert.ok(glReconB.summary.sourceLineCounts.financialTransactionLines >= 2, 'Destination entity must have posted GL lines');

    // 5. Exact-BigInt Bulk Quantity Split
    const bulkAssetId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catFurnId,
      classId: fx.classFurnId,
      assetNumber: 'TEST-W6A-000003',
      name: 'Workstation Desks Bulk Lot',
      cost: '100000.00',
      quantity: 10,
    });
    const qtySplit = await splitAssetQuantity(fx.provider, {
      companyId: fx.compAId,
      assetId: bulkAssetId,
      splitLots: [
        { quantity: 3, name: 'Workstation Desks Lot A' },
        { quantity: 2, name: 'Workstation Desks Lot B' },
      ],
      effectiveDate: '2025-10-05',
      reason: 'Allocate 5 desks across new rooms',
      actorUserId: fx.makerUserId,
    });
    assert.equal(Number(qtySplit.sourceAsset.quantity), 5);
    assert.equal(qtySplit.createdAssets.length, 2);
    const totalSplitCost =
      parseDecimalToScaled4(qtySplit.sourceAsset.acquisition_cost) +
      parseDecimalToScaled4(qtySplit.createdAssets[0].acquisition_cost) +
      parseDecimalToScaled4(qtySplit.createdAssets[1].acquisition_cost);
    assert.equal(totalSplitCost, parseDecimalToScaled4('100000.00'), 'Quantity split must preserve exact cost');

    const qtyMovements = await fx.provider.queryAll<any>(
      'SELECT movement_type, quantity_delta FROM asset_quantity_movements WHERE asset_id = ?',
      [bulkAssetId]
    );
    assert.ok(
      qtyMovements.some((m) => m.movement_type === 'SPLIT_OUT' && Number(m.quantity_delta) === -5),
      'Quantity ledger must record SPLIT_OUT -5 on source asset'
    );

    // 6. Value Split (mismatch rejection + exact sum success + component linking)
    const compositeId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000004',
      name: 'CNC Line Package',
      cost: '500000.00',
    });
    await assert.rejects(
      () =>
        splitAssetByValue(fx.provider, {
          companyId: fx.compAId,
          assetId: compositeId,
          components: [
            { name: 'Spindle Unit', grossCost: '200000.00' },
            { name: 'Control Unit', grossCost: '250000.00' },
          ],
          effectiveDate: '2025-10-06',
          reason: 'Invalid sum test',
          actorUserId: fx.makerUserId,
        }),
      /VALUE_SPLIT_MISMATCH/
    );

    const valSplit = await splitAssetByValue(fx.provider, {
      companyId: fx.compAId,
      assetId: compositeId,
      components: [
        { name: 'Spindle Unit', grossCost: '300000.00', usefulLifeMonths: 60 },
        { name: 'Control Unit', grossCost: '200000.00', usefulLifeMonths: 48 },
      ],
      linkAsChildComponents: true,
      effectiveDate: '2025-10-06',
      reason: 'Componentize CNC line under Ind AS 16',
      actorUserId: fx.makerUserId,
    });
    assert.equal(valSplit.createdAssets.length, 2);
    const valSum =
      parseDecimalToScaled4(valSplit.createdAssets[0].acquisition_cost) +
      parseDecimalToScaled4(valSplit.createdAssets[1].acquisition_cost);
    assert.equal(valSum, parseDecimalToScaled4('500000.00'));

    // 7. Asset Merge (exact cost consolidation & source marked MERGED)
    const mergeSurvId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000005',
      name: 'Server Rack Primary',
      cost: '250000.00',
    });
    const mergeSrcId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000006',
      name: 'UPS Expansion Module',
      cost: '75000.00',
    });
    const merged = await mergeAssets(fx.provider, {
      companyId: fx.compAId,
      survivingAssetId: mergeSurvId,
      sourceAssetIds: [mergeSrcId],
      effectiveDate: '2025-10-07',
      reason: 'Consolidate UPS into primary rack asset',
      actorUserId: fx.makerUserId,
    });
    assert.equal(
      parseDecimalToScaled4(merged.survivingAsset.acquisition_cost),
      parseDecimalToScaled4('325000.00')
    );
    const srcMergedRow = await fx.provider.queryOne<any>('SELECT status FROM assets WHERE id = ?', [mergeSrcId]);
    assert.equal(srcMergedRow.status, 'MERGED');

    // 8. Component attach/detach & circular hierarchy cycle guard
    const compParentId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000007',
      name: 'Assembly Robot A',
      cost: '400000.00',
    });
    const compChildId = await seedTestAsset(fx.provider, {
      companyId: fx.compAId,
      bookId: fx.bookAId,
      siteId: fx.siteA1Id,
      categoryId: fx.catMachId,
      classId: fx.classMachId,
      assetNumber: 'TEST-W6A-000008',
      name: 'Vision Sensor B',
      cost: '50000.00',
    });
    await updateAssetComponentLink(fx.provider, {
      companyId: fx.compAId,
      action: 'ATTACH_COMPONENT',
      childAssetId: compChildId,
      parentAssetId: compParentId,
      effectiveDate: '2025-10-08',
      reason: 'Mount vision sensor onto robot',
      actorUserId: fx.makerUserId,
    });
    // Attempting to attach parent under child must throw cycle error
    await assert.rejects(
      () =>
        updateAssetComponentLink(fx.provider, {
          companyId: fx.compAId,
          action: 'ATTACH_COMPONENT',
          childAssetId: compParentId,
          parentAssetId: compChildId,
          effectiveDate: '2025-10-08',
          reason: 'Circular hierarchy attempt',
          actorUserId: fx.makerUserId,
        }),
      /cycle|circular/i
    );
    await updateAssetComponentLink(fx.provider, {
      companyId: fx.compAId,
      action: 'DETACH_COMPONENT',
      childAssetId: compChildId,
      effectiveDate: '2025-10-09',
      reason: 'Remove vision sensor for bench calibration',
      actorUserId: fx.makerUserId,
    });
    const detachedRow = await fx.provider.queryOne<any>('SELECT parent_asset_id FROM assets WHERE id = ?', [
      compChildId,
    ]);
    assert.equal(detachedRow.parent_asset_id, null);

    // 9. Maker-Checker Retirement Approval Request
    const retReq = await createRetirementRequest(fx.provider, {
      companyId: fx.compAId,
      assetId: compChildId,
      retirementType: 'SCRAP',
      proposedDisposalDate: '2025-10-15',
      estimatedProceeds: '2500.00',
      committeeDocRef: 'DISP-COMM-2025-09',
      reason: 'Obsolete optical sensor beyond repair',
      actorUserId: fx.makerUserId,
    });
    assert.equal(retReq.status, 'PENDING_APPROVAL');
    await assert.rejects(
      () =>
        reviewRetirementRequest(fx.provider, {
          requestId: retReq.id,
          companyId: fx.compAId,
          decision: 'APPROVE',
          approverUserId: fx.makerUserId,
        }),
      /MAKER_CHECKER_VIOLATION/
    );
    const retApproved = await reviewRetirementRequest(fx.provider, {
      requestId: retReq.id,
      companyId: fx.compAId,
      decision: 'APPROVE',
      approverUserId: fx.checkerUserId,
    });
    assert.equal(retApproved.status, 'APPROVED');

    // 10. RBAC Route Registry Coverage for all new Wave 6C + Wave 6H routes
    const requiredRoutes: Array<{ method: 'GET' | 'POST'; path: string }> = [
      { method: 'GET', path: '/assets/template.xlsx' },
      { method: 'GET', path: '/assets/import-batches' },
      { method: 'GET', path: '/assets/import-batches/1' },
      { method: 'GET', path: '/assets/import-batches/1/exceptions.csv' },
      { method: 'GET', path: '/lifecycle/transfers' },
      { method: 'POST', path: '/lifecycle/transfers' },
      { method: 'POST', path: '/lifecycle/transfers/1/review' },
      { method: 'POST', path: '/lifecycle/transfers/1/dispatch' },
      { method: 'POST', path: '/lifecycle/transfers/1/receive' },
      { method: 'GET', path: '/lifecycle/custody-chain' },
      { method: 'POST', path: '/lifecycle/custody/1/acknowledge' },
      { method: 'GET', path: '/lifecycle/restructures' },
      { method: 'POST', path: '/lifecycle/split-quantity' },
      { method: 'POST', path: '/lifecycle/split-value' },
      { method: 'POST', path: '/lifecycle/merge' },
      { method: 'POST', path: '/lifecycle/components' },
      { method: 'GET', path: '/lifecycle/quantity-movements/1' },
      { method: 'GET', path: '/lifecycle/retirements' },
      { method: 'POST', path: '/lifecycle/retirements' },
      { method: 'POST', path: '/lifecycle/retirements/1/review' },
    ];
    for (const r of requiredRoutes) {
      const matched = ROUTE_AUTHORIZATION_RULES.some(
        (rule) => (rule.methods.includes('*') || rule.methods.includes(r.method)) && rule.pattern.test(r.path)
      );
      assert.equal(matched, true, `Route ${r.method} /api${r.path} must be registered in RBAC registry`);
    }
  } finally {
    await fx.cleanup();
  }
});

test('Check 2 — Wave 6H Advanced Bulk Asset Import (All 18 Deferred Stage-2 Fields, Excel Template & Batch Governance)', async () => {
  const fx = await createIsolatedBatch2Db();
  try {
    const adminUser = makeGlobalAdminUser(fx.checkerUserId, fx.compAId);

    // 1. Finance Excel Template generation & round-trip parsing
    const xlsxBuf = await generateFinanceAssetTemplateWorkbook();
    assert.ok(xlsxBuf.length > 1000, 'Generated Finance Excel template must be a non-empty XLSX buffer');
    const parsedTpl = await parseSpreadsheetInput({
      file_base64: xlsxBuf.toString('base64'),
      filename: 'InAsset_Finance_Master_Template.xlsx',
    });
    assert.equal(parsedTpl.fileFormat, 'XLSX');
    assert.ok(parsedTpl.headers.includes('CustomerAssetNo'), 'Template must include Stage-2 CustomerAssetNo');
    assert.ok(parsedTpl.headers.includes('AccumulatedDepreciation'), 'Template must include AccumulatedDepreciation');
    assert.ok(parsedTpl.headers.includes('TaxOpeningWDV'), 'Template must include TaxOpeningWDV');
    assert.equal(parsedTpl.rows.length, 2, 'Template must include 2 sample rows');

    // 2. Strict validation checks for Stage-2 error conditions
    const badRows = [
      // Bulk Quantity > 1 with SerialNumber conflict
      {
        AssetName: 'Bad Bulk Serial',
        Level1Category: 'FURNITURE',
        Branch: 'PUN-01',
        PurchasedDate: '2025-04-01',
        PurchasedPrice: '50000',
        Quantity: '5',
        SerialNumber: 'SN-INVALID-BULK',
      },
      // PODate after ReceivedDate
      {
        AssetName: 'Bad PO Sequence',
        Level1Category: 'MACHINERY',
        Branch: 'PUN-01',
        PurchasedDate: '2025-04-10',
        PODate: '2025-04-20',
        ReceivedDate: '2025-04-15',
        PurchasedPrice: '50000',
      },
      // Non-postable GL account
      {
        AssetName: 'Bad NonPostable GL',
        Level1Category: 'MACHINERY',
        Branch: 'PUN-01',
        PurchasedDate: '2025-04-10',
        PurchasedPrice: '50000',
        GLAccount: '150000',
      },
      // Missing structured location with autoCreateLocations = false
      {
        AssetName: 'Missing Structured Location',
        Level1Category: 'MACHINERY',
        Branch: 'PUN-01',
        MainLocation: 'Unknown Plant Hall',
        PurchasedDate: '2025-04-10',
        PurchasedPrice: '50000',
      },
    ];
    const strictEval = await evaluateAssetImportRows(fx.compAId, badRows, fx.provider, {
      autoCreateLocations: false,
    });
    assert.equal(strictEval.summary.errorCount, 4, 'All 4 Stage-2 negative validation cases must fail cleanly');
    assert.equal(strictEval.summary.validNewCount, 0);

    // 3. Full End-to-End Stage-2 Import covering ALL 18 deferred fields + duplicate governance
    const stage2Rows = [
      // Row 1: Capitalized CNC with Opening Balances, CUSTOMER_ASSET_NO barcode, Structured Location, CC, Postable GL, PO/Receipt/Bill, Capacity, YoM, TaxOpeningWDV, ExpectedLifeEndDate
      {
        AssetName: 'CNC 5-Axis Mill',
        Description: 'High-precision machining center',
        BarcodeOption: 'CUSTOMER_ASSET_NO',
        CustomerAssetNo: 'ERP-FA-9001',
        Level1Category: 'MACHINERY',
        AssetClass: 'CLS-PLANT-MACH',
        Manufacturer: 'Siemens',
        ModelNumber: 'SINUMERIK-840D',
        SerialNumber: 'SN-CNC-2025-01',
        Branch: 'PUN-01',
        MainLocation: 'Plant Building A',
        SubLocation: 'Shop Floor 1',
        PhyLocation: 'Bay 4',
        DepartmentName: 'MFG',
        CostCenter: 'CC-MFG-01',
        GLAccount: '150100',
        Seller: 'VND-SIEMENS',
        PONumber: 'PO-2025-1001',
        PODate: '2025-03-01',
        ReceivedDate: '2025-03-18',
        BillNo: 'INV-2025-771',
        BillDate: '2025-03-20',
        PurchasedDate: '2025-03-20',
        CapitalizationDate: '2025-04-01',
        DatePutToUse: '2025-04-01',
        PurchasedPrice: '1200000.00',
        SalvageValue: '0.00',
        LifeSpan: '120',
        BookMethod: 'SLM',
        DepreciationStartConvention: 'PUT_TO_USE',
        IsDepApplicable: 'Yes',
        AccumulatedDepreciation: '120000.00',
        OpeningBalanceAsOf: '2026-03-31',
        TaxOpeningWDV: '1020000.00',
        ExpectedLifeEndDate: '2035-03-31',
        AcquisitionType: 'Capitalized',
        WorkingStatus: 'Working',
        Quantity: '1',
        Capacity: '45 kW',
        YearOfManufacture: '2025',
      },
      // Row 2: Non-Depreciable Capitalized Land Asset (IsDepApplicable = No)
      {
        AssetName: 'Freehold Factory Plot',
        Level1Category: 'MACHINERY',
        Branch: 'PUN-01',
        PurchasedDate: '2025-04-01',
        CapitalizationDate: '2025-04-01',
        DatePutToUse: '2025-04-01',
        PurchasedPrice: '5000000.00',
        SalvageValue: '0.00',
        LifeSpan: '120',
        BookMethod: 'SLM',
        IsDepApplicable: 'No',
        AcquisitionType: 'Capitalized',
        WorkingStatus: 'Working',
      },
      // Row 3: Bulk Quantity Lot (Quantity = 15, tracking_mode = BULK, INITIAL_RECEIPT movement)
      {
        AssetName: 'Industrial Workbenches Lot',
        Level1Category: 'FURNITURE',
        AssetClass: 'CLS-OFFICE-EQ',
        Branch: 'PUN-01',
        MainLocation: 'Plant Building A',
        SubLocation: 'Shop Floor 1',
        PhyLocation: 'Bay 5',
        PurchasedDate: '2025-05-01',
        CapitalizationDate: '2025-05-01',
        DatePutToUse: '2025-05-01',
        PurchasedPrice: '150000.00',
        Quantity: '15',
        Capacity: '250 kg',
        YearOfManufacture: '2025',
      },
      // Row 4: Intra-file Duplicate CustomerAssetNo (must be skipped & recorded in batch ledger)
      {
        AssetName: 'Duplicate ERP Asset',
        BarcodeOption: 'CUSTOMER_ASSET_NO',
        CustomerAssetNo: 'ERP-FA-9001',
        Level1Category: 'MACHINERY',
        Branch: 'PUN-01',
        PurchasedDate: '2025-04-01',
        PurchasedPrice: '100000.00',
      },
    ];

    const execResult = await executeValidatedAssetImport(
      adminUser,
      fx.compAId,
      stage2Rows,
      {
        filename: 'stage2_master.xlsx',
        fileFormat: 'XLSX',
        skipInvalidOrDuplicates: true,
        autoCreateLocations: true,
        openingBalanceStatus: 'APPROVED',
      },
      fx.provider
    );

    assert.equal(execResult.success, true, 'Stage-2 import execution must succeed');
    assert.equal(execResult.importedCount, 3);
    assert.equal(execResult.duplicateCount, 1);
    assert.equal(execResult.errorCount, 0);
    assert.ok(execResult.batchId && execResult.batchNumber?.startsWith('IMP-'));
    assert.ok(execResult.fileSha256 && execResult.fileSha256.length === 64);

    // Verify Row 1 persisted all Stage-2 fields accurately
    const cnc = await fx.provider.queryOne<any>(
      `SELECT a.*, afp.is_dep_applicable, afp.opening_accumulated_depreciation,
              afp.opening_balance_effective_date, afp.tax_opening_wdv, afp.expected_life_end_date
       FROM assets a
       JOIN asset_financial_profiles afp ON afp.asset_id = a.id
       WHERE a.company_id = ? AND a.customer_asset_number = 'ERP-FA-9001'`,
      [fx.compAId]
    );
    assert.ok(cnc, 'CNC asset must be persisted with customer_asset_number');
    assert.equal(cnc.asset_tag, 'ERP-FA-9001', 'BarcodeOption=CUSTOMER_ASSET_NO must bind asset_tag');
    assert.equal(cnc.barcode_option, 'CUSTOMER_ASSET_NO');
    assert.ok(cnc.location_id, 'Structured Main->Sub->Physical location hierarchy must be auto-created & linked');
    assert.equal(Number(cnc.cost_center_id), fx.ccAId);
    assert.equal(Number(cnc.gl_account_id), fx.glPostableId);
    assert.equal(cnc.po_date, '2025-03-01');
    assert.equal(cnc.received_date, '2025-03-18');
    assert.equal(cnc.invoice_number, 'INV-2025-771');
    assert.equal(cnc.invoice_date, '2025-03-20');
    assert.equal(Number(cnc.capacity_value), 45);
    assert.equal(cnc.capacity_unit, 'kW');
    assert.equal(Number(cnc.year_of_manufacture), 2025);
    assert.equal(Number(cnc.opening_accumulated_depreciation), 120000);
    assert.equal(cnc.opening_balance_effective_date, '2026-03-31');
    assert.equal(Number(cnc.tax_opening_wdv), 1020000);
    assert.equal(cnc.expected_life_end_date, '2035-03-31');
    assert.equal(Number(cnc.import_batch_id), execResult.batchId);

    // Verify opening balance prevents double depreciation at OpeningBalanceAsOf
    const cncValCtx = await loadValuationContextForAssetsAsync([Number(cnc.id)], fx.provider, {
      companyId: fx.compAId,
      financialBookId: fx.bookAId,
    });
    const cncValAtCutover = resolveAssetValuationAsOf(cnc, '2026-03-31', {
      profiles: cncValCtx.profilesByAssetId.get(Number(cnc.id)) ?? [],
      disposal: null,
      adjustments: [],
      financialBookId: fx.bookAId,
    });
    assert.equal(
      cncValAtCutover.accumulatedDepreciation,
      120000,
      'Valuation as of OpeningBalanceAsOf must equal opening accumulated depreciation without double depreciation'
    );

    // Verify Row 2 (Non-Depreciable Capitalized Asset) yields zero depreciation 2 years later
    const land = await fx.provider.queryOne<any>(
      `SELECT a.*, afp.is_dep_applicable
       FROM assets a
       JOIN asset_financial_profiles afp ON afp.asset_id = a.id
       WHERE a.company_id = ? AND a.name = 'Freehold Factory Plot'`,
      [fx.compAId]
    );
    assert.equal(Number(land.is_dep_applicable), 0);
    const landValCtx = await loadValuationContextForAssetsAsync([Number(land.id)], fx.provider, {
      companyId: fx.compAId,
      financialBookId: fx.bookAId,
    });
    const landValLater = resolveAssetValuationAsOf(land, '2027-03-31', {
      profiles: landValCtx.profilesByAssetId.get(Number(land.id)) ?? [],
      disposal: null,
      adjustments: [],
      financialBookId: fx.bookAId,
    });
    assert.equal(landValLater.accumulatedDepreciation, 0, 'Non-depreciable asset must have 0 depreciation');
    assert.equal(landValLater.netBookValue, 5000000, 'Non-depreciable asset must retain full NBV');

    // Verify Row 3 (Bulk Lot Quantity = 15 + INITIAL_RECEIPT movement)
    const bulkRow = await fx.provider.queryOne<any>(
      `SELECT id, tracking_mode, quantity FROM assets WHERE company_id = ? AND name = 'Industrial Workbenches Lot'`,
      [fx.compAId]
    );
    assert.equal(bulkRow.tracking_mode, 'BULK');
    assert.equal(Number(bulkRow.quantity), 15);
    const bulkMov = await fx.provider.queryOne<any>(
      `SELECT movement_type, quantity_delta, balance_after FROM asset_quantity_movements WHERE asset_id = ?`,
      [bulkRow.id]
    );
    assert.equal(bulkMov.movement_type, 'INITIAL_RECEIPT');
    assert.equal(Number(bulkMov.quantity_delta), 15);
    assert.equal(Number(bulkMov.balance_after), 15);

    // Verify Import Batch Governance Ledger (asset_import_batches + asset_import_batch_rows)
    const batchRec = await fx.provider.queryOne<any>('SELECT * FROM asset_import_batches WHERE id = ?', [
      execResult.batchId,
    ]);
    assert.equal(Number(batchRec.imported_count), 3);
    assert.equal(Number(batchRec.duplicate_count), 1);
    assert.equal(batchRec.file_sha256, execResult.fileSha256);

    const batchRows = await fx.provider.queryAll<any>(
      'SELECT status, field FROM asset_import_batch_rows WHERE batch_id = ? ORDER BY row_number ASC',
      [execResult.batchId]
    );
    assert.equal(batchRows.length, 4);
    assert.equal(batchRows.filter((r) => r.status === 'IMPORTED').length, 3);
    assert.equal(batchRows.filter((r) => r.status === 'DUPLICATE' && r.field === 'CustomerAssetNo').length, 1);
  } finally {
    await fx.cleanup();
  }
});
