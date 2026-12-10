/**
 * AssetPlus Enterprise Edition — Wave 6 Batch 4 Focused Isolated Verification Suite
 *
 * Strictly isolated temporary SQLite fixture (never touches data/inasset.db or Inteva demo data).
 * - Check 1 (Wave 6F): Migration 2026.12.004 + MSSQL parity + historical checksum preservation,
 *   PR -> PO -> partial/full GRN -> over-receipt rejection -> 3-way match VARIANCE_HOLD -> maker-checker
 *   override -> closed-period block -> controlled capitalization (assets + financial profiles + balanced GL),
 *   duplicate capitalization block; warranty claims window validation & lifecycle; contract SLA logs &
 *   governance summary; physical verification batch scan reconciliation, unrecorded found asset resolution,
 *   and maker-checker campaign closure with SHA-256 sign-off certificate; RBAC route coverage.
 * - Check 2 (Wave 6G): Multi-year CAPEX project plans + horizon validation + submit + maker-checker
 *   self-approval block + approve + activate; PR/PO/GRN budget commitment lifecycle (RESERVED -> COMMITTED ->
 *   ACTUALIZED) + strict budget ceiling overrun rejection; budget target freeze lock; governed SUPPLEMENT,
 *   REDUCTION (commitment headroom guard), and exact zero-sum VIREMENT_TRANSFER; exact-BigInt budget
 *   control summary & 3-year CAPEX rollup; RBAC route coverage.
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
  capitalizeProcurementReceipt,
  closeVerificationCampaignWithSignoff,
  createWarrantyClaim,
  executeBatchVerificationScans,
  getWarrantyAndContractGovernanceSummary,
  listContractSlaLogs,
  listFoundUnrecordedAssets,
  listProcurementReceipts,
  listWarrantyClaims,
  logContractSlaEvaluation,
  overrideReceiptVariance,
  recordFoundUnrecordedAsset,
  recordProcurementReceipt,
  resolveFoundUnrecordedAsset,
  updateWarrantyClaim,
} from './services/procurementContractVerificationService.ts';
import {
  applyBudgetRevision,
  computeBudgetControlSummary,
  computeMultiYearCapexRollup,
  createCapexPlan,
  listBudgetCommitments,
  listBudgetRevisions,
  listCapexPlans,
  reviewCapexPlan,
  submitCapexPlan,
  syncProcurementBudgetCommitmentTx,
  toggleBudgetTargetLock,
  toPaise,
} from './services/capexBudgetControlService.ts';

async function createIsolatedFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-w6b4-'));
  const dbPath = path.join(tmpDir, 'fixture.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const db = new SqliteDatabaseProvider(rawDb, dbPath, true);

  const migResult = await runPendingMigrations(db, { appliedBy: 'wave6-b4-test' });
  const now = new Date().toISOString();

  await db.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  // Seed minimal isolated company, site, departments, vendor, category, asset class, users, financial book & open period
  const companyId = Number(
    await db.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6B4', 'Wave6 Batch4 Test Corp', 'Wave6 Batch4 Test Corp Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const siteId = Number(
    await db.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'BLR-HQ', 'Bengaluru Test Plant', 'IND', 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const deptItId = Number(
    await db.executeInsert(
      `INSERT INTO departments (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'IT', 'Information Technology', 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const deptEngId = Number(
    await db.executeInsert(
      `INSERT INTO departments (company_id, code, name, is_active, created_at, updated_at)
       VALUES (?, 'ENG', 'Plant Engineering', 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const vendorId = Number(
    await db.executeInsert(
      `INSERT INTO vendors (scope_company_id, vendor_code, name, is_active, created_at, updated_at)
       VALUES (?, 'VND-01', 'Precision Tech Supply Pvt Ltd', 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const catId = Number(
    await db.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-LAP', 'Enterprise Laptops', 1, ?, ?)`,
      [now, now]
    )
  );
  const classId = Number(
    await db.executeInsert(
      `INSERT INTO asset_classes (scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, is_active, created_at, updated_at)
       VALUES (?, 'COMP', 'Computers & Servers', 36, '5.00', 'SLM', 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const makerUserId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('maker_w6b4', 'Maker User', 'maker@test.local', 'hash1', 'AssetManager', ?, 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const checkerUserId = Number(
    await db.executeInsert(
      `INSERT INTO users (username, display_name, email, password_hash, role_code, company_id, is_active, created_at, updated_at)
       VALUES ('checker_w6b4', 'Checker User', 'checker@test.local', 'hash2', 'Finance', ?, 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const bookId = Number(
    await db.executeInsert(
      `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
       VALUES (?, 'STAT', 'Statutory Companies Act Book', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  const calId = Number(
    await db.executeInsert(
      `INSERT INTO financial_calendars (company_id, calendar_code, calendar_name, fy_start_month, fy_end_month, period_frequency, is_default, is_active, created_at, updated_at)
       VALUES (?, 'IN-FY', 'India April-March FY', 4, 3, 'MONTHLY', 1, 1, ?, ?)`,
      [companyId, now, now]
    )
  );
  // Closed period in 2026-04, Open period in 2026-05
  await db.execute(
    `INSERT INTO financial_periods (company_id, calendar_id, financial_book_id, fiscal_year, period_number, period_code, period_name, period_start, period_end, status, created_at, updated_at)
     VALUES (?, ?, ?, '2026-27', 1, '2026-04', 'Apr 2026', '2026-04-01', '2026-04-30', 'CLOSED', ?, ?)`,
    [companyId, calId, bookId, now, now]
  );
  await db.execute(
    `INSERT INTO financial_periods (company_id, calendar_id, financial_book_id, fiscal_year, period_number, period_code, period_name, period_start, period_end, status, created_at, updated_at)
     VALUES (?, ?, ?, '2026-27', 2, '2026-05', 'May 2026', '2026-05-01', '2026-05-31', 'OPEN', ?, ?)`,
    [companyId, calId, bookId, now, now]
  );

  return {
    db,
    rawDb,
    tmpDir,
    migResult,
    companyId,
    siteId,
    deptItId,
    deptEngId,
    vendorId,
    catId,
    classId,
    makerUserId,
    checkerUserId,
    bookId,
  };
}

async function cleanupFixture(db: SqliteDatabaseProvider, tmpDir: string) {
  await db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

test('Check 1 — Wave 6F: Procurement-to-Asset Capitalization, Warranties/SLAs, Physical Verification Governance & RBAC', async () => {
  const fx = await createIsolatedFixture();
  try {
    // 1. Verify Migration 2026.12.004 applied + MSSQL parity + historical migrations intact
    assert.ok(
      fx.migResult.applied.includes('2026.12.004'),
      'Migration 2026.12.004 must be applied'
    );
    assert.equal(SQLITE_MIGRATIONS.length, MSSQL_MIGRATIONS.length, 'SQLite and MSSQL migration counts must match');
    assert.ok(
      MSSQL_MIGRATIONS.some((m) => m.version === '2026.12.004'),
      'MSSQL migration 2026.12.004 must exist'
    );
    const checksumCheck = await verifyAppliedMigrationChecksums(fx.db);
    assert.equal(checksumCheck.valid, true, 'All historical + Wave 6 migration checksums must remain valid');
    // Verify re-running migrations applies 0 new migrations cleanly
    const rerun = await runPendingMigrations(fx.db, { appliedBy: 'wave6-b4-rerun' });
    assert.equal(rerun.applied.length, 0, 'Idempotent migration re-run must apply 0 new migrations');

    const now = new Date().toISOString();

    // 2. Create an ORDERED Procurement Request (qty 3 @ 50,000.25 each = 150,000.75)
    const prId = Number(
      await fx.db.executeInsert(
        `INSERT INTO procurement_requests (
          company_id, request_number, asset_domain, item_type, title, category_id, vendor_id,
          department_id, fiscal_year, requested_by_user_id, quantity, estimated_unit_cost, total_cost,
          status, po_number, po_date, received_quantity, capitalized_quantity, created_at, updated_at
        ) VALUES (?, 'PR-2026-0001', 'ITAM', 'HARDWARE', 'Precision Workstation 5690', ?, ?, ?, '2026-27', ?, 3, 50000.25, 150000.75, 'ORDERED', 'PO-2026-0001', '2026-05-02', 0, 0, ?, ?)`,
        [fx.companyId, fx.catId, fx.vendorId, fx.deptItId, fx.makerUserId, now, now]
      )
    );

    // 3. Partial GRN receipt #1 (qty 2) with invoice variance (>0.5% tolerance -> VARIANCE_HOLD)
    const grn1 = await recordProcurementReceipt(fx.db, {
      companyId: fx.companyId,
      procurementRequestId: prId,
      receivedDate: '2026-05-10',
      receivedQuantity: 2,
      acceptedQuantity: 2,
      unitCost: 50000.25,
      invoiceNumber: 'INV-5690-01',
      invoiceDate: '2026-05-10',
      invoiceAmount: 105000.50, // +5000 variance over 100000.50
      actorUserId: fx.makerUserId,
    });
    assert.equal(grn1.three_way_match_status, 'VARIANCE_HOLD', 'Invoice variance outside tolerance must hold GRN');
    assert.equal(grn1.variance_amount, 5000, 'Exact variance must be 5000');

    // Verify PR remains ORDERED after partial receipt (2 of 3)
    const prAfterGrn1 = await fx.db.queryOne<any>('SELECT status, received_quantity FROM procurement_requests WHERE id = ?', [prId]);
    assert.equal(prAfterGrn1.status, 'ORDERED');
    assert.equal(Number(prAfterGrn1.received_quantity), 2);

    // Over-receipt guard: attempting to receive 2 more (total 4 > ordered 3) must fail
    await assert.rejects(
      () =>
        recordProcurementReceipt(fx.db, {
          companyId: fx.companyId,
          procurementRequestId: prId,
          receivedQuantity: 2,
          acceptedQuantity: 2,
          actorUserId: fx.makerUserId,
        }),
      /Over-receipt blocked/
    );

    // Capitalizing while on VARIANCE_HOLD must fail
    await assert.rejects(
      () =>
        capitalizeProcurementReceipt(fx.db, {
          companyId: fx.companyId,
          receiptId: grn1.id,
          capitalizationDate: '2026-05-12',
          actorUserId: fx.checkerUserId,
        }),
      /VARIANCE_HOLD/
    );

    // Maker cannot override their own GRN variance without override flag
    await assert.rejects(
      () =>
        overrideReceiptVariance(fx.db, {
          companyId: fx.companyId,
          receiptId: grn1.id,
          reason: 'Self override attempt',
          actorUserId: fx.makerUserId,
        }),
      /Maker-Checker/i
    );

    // Independent checker overrides variance cleanly
    const overridden = await overrideReceiptVariance(fx.db, {
      companyId: fx.companyId,
      receiptId: grn1.id,
      reason: 'Approved freight & customs surcharge per vendor PO addendum',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(overridden.three_way_match_status, 'OVERRIDE_APPROVED');

    // Closed financial period block (2026-04 is CLOSED)
    await assert.rejects(
      () =>
        capitalizeProcurementReceipt(fx.db, {
          companyId: fx.companyId,
          receiptId: grn1.id,
          capitalizationDate: '2026-04-15',
          actorUserId: fx.checkerUserId,
        }),
      /CLOSED/i
    );

    // Controlled Capitalization in OPEN period (2026-05)
    const capResult = await capitalizeProcurementReceipt(fx.db, {
      companyId: fx.companyId,
      receiptId: grn1.id,
      capitalizationDate: '2026-05-15',
      serialNumbers: ['SN-WS-001', 'SN-WS-002'],
      warrantyMonths: 36,
      depreciationMethod: 'SLM',
      usefulLifeMonths: 36,
      actorUserId: fx.checkerUserId,
    });
    assert.equal(capResult.minted_asset_ids.length, 2);
    assert.equal(capResult.total_capitalized, 105000.5);

    // Verify minted assets, primary-book financial profiles, and balanced double-entry GL lines
    // (approved invoice 105,000.50 including freight/customs variance override => 52,500.25 per asset)
    const profiles = await fx.db.queryAll<any>(
      `SELECT * FROM asset_financial_profiles WHERE asset_id IN (?, ?)`,
      [capResult.minted_asset_ids[0], capResult.minted_asset_ids[1]]
    );
    assert.equal(profiles.length, 2, 'Primary book financial profiles must be created for each capitalized asset');
    assert.equal(Number(profiles[0].depreciable_cost), 52500.25);

    const glLines = await fx.db.queryAll<any>(
      `SELECT * FROM asset_financial_gl_entries WHERE transaction_id = ?`,
      [capResult.gl_transaction_id]
    );
    assert.equal(glLines.length, 2, 'Balanced Dr/Cr GL lines must be posted');
    const drSum = glLines.reduce((s, r) => s + Number(r.debit_amount || 0), 0);
    const crSum = glLines.reduce((s, r) => s + Number(r.credit_amount || 0), 0);
    assert.equal(drSum, 105000.5);
    assert.equal(crSum, 105000.5);

    // Duplicate capitalization must be rejected
    await assert.rejects(
      () =>
        capitalizeProcurementReceipt(fx.db, {
          companyId: fx.companyId,
          receiptId: grn1.id,
          capitalizationDate: '2026-05-16',
          actorUserId: fx.checkerUserId,
        }),
      /already been capitalized/i
    );

    // Final receipt #2 (remaining qty 1) completes PR -> RECEIVED
    const grn2 = await recordProcurementReceipt(fx.db, {
      companyId: fx.companyId,
      procurementRequestId: prId,
      receivedDate: '2026-05-18',
      receivedQuantity: 1,
      acceptedQuantity: 1,
      unitCost: 50000.25,
      invoiceAmount: 50000.25,
      actorUserId: fx.makerUserId,
    });
    assert.equal(grn2.three_way_match_status, 'MATCHED');
    const prDone = await fx.db.queryOne<any>('SELECT status, received_quantity FROM procurement_requests WHERE id = ?', [prId]);
    assert.equal(prDone.status, 'RECEIVED');
    assert.equal(Number(prDone.received_quantity), 3);

    const receiptsList = await listProcurementReceipts(fx.db, fx.companyId, prId);
    assert.equal(receiptsList.length, 2);

    // 4. Warranties & Contract SLA Governance
    const asset1Id = capResult.minted_asset_ids[0];
    const asset2Id = capResult.minted_asset_ids[1];
    // Expire asset2 warranty to test window rejection
    await fx.db.execute(`UPDATE assets SET warranty_end_date = '2025-01-01' WHERE id = ?`, [asset2Id]);

    await assert.rejects(
      () =>
        createWarrantyClaim(fx.db, {
          companyId: fx.companyId,
          assetId: asset2Id,
          coverageType: 'OEM_WARRANTY',
          claimDate: '2026-05-20',
          issueSummary: 'Power supply fault after expiry',
          claimedAmount: 12000,
          actorUserId: fx.makerUserId,
        }),
      /expired|outside coverage/i
    );

    const claim1 = await createWarrantyClaim(fx.db, {
      companyId: fx.companyId,
      assetId: asset1Id,
      coverageType: 'OEM_WARRANTY',
      claimDate: '2026-05-20',
      issueSummary: 'NVMe controller hardware failure',
      claimedAmount: 18500.5,
      actorUserId: fx.makerUserId,
    });
    assert.equal(claim1.status, 'SUBMITTED');

    // Invalid jump SUBMITTED -> CLOSED must be rejected
    await assert.rejects(
      () =>
        updateWarrantyClaim(fx.db, {
          companyId: fx.companyId,
          claimId: claim1.id,
          nextStatus: 'CLOSED',
          actorUserId: fx.checkerUserId,
        }),
      /Invalid warranty claim transition/i
    );

    const ackClaim = await updateWarrantyClaim(fx.db, {
      companyId: fx.companyId,
      claimId: claim1.id,
      nextStatus: 'VENDOR_ACKNOWLEDGED',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(ackClaim.status, 'VENDOR_ACKNOWLEDGED');

    const approvedClaim = await updateWarrantyClaim(fx.db, {
      companyId: fx.companyId,
      claimId: claim1.id,
      nextStatus: 'REPLACEMENT_APPROVED',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(approvedClaim.status, 'REPLACEMENT_APPROVED');

    const resolvedClaim = await updateWarrantyClaim(fx.db, {
      companyId: fx.companyId,
      claimId: claim1.id,
      nextStatus: 'RESOLVED',
      recoveredAmount: 18500.5,
      resolutionNotes: 'OEM replaced motherboard and credited service fee',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(resolvedClaim.status, 'RESOLVED');
    assert.equal(Number(resolvedClaim.recovered_amount), 18500.5);

    const closedClaim = await updateWarrantyClaim(fx.db, {
      companyId: fx.companyId,
      claimId: claim1.id,
      nextStatus: 'CLOSED',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(closedClaim.status, 'CLOSED');
    assert.equal((await listWarrantyClaims(fx.db, fx.companyId)).length, 1);

    const contractId = Number(
      await fx.db.executeInsert(
        `INSERT INTO contracts (
          company_id, contract_number, title, contract_type, domain_scope, vendor_id,
          start_date, end_date, billing_cycle, recurring_cost, annual_value, status, created_at, updated_at
        ) VALUES (?, 'CNT-SLA-001', 'Enterprise Hardware Support SLA', 'SLA', 'ITAM', ?, '2026-04-01', '2027-03-31', 'ANNUAL', 240000, 240000, 'ACTIVE', ?, ?)`,
        [fx.companyId, fx.vendorId, now, now]
      )
    );
    const slaLog = await logContractSlaEvaluation(fx.db, {
      companyId: fx.companyId,
      contractId,
      evaluationPeriod: '2026-Q1',
      slaMetric: 'NBD Hardware Replacement',
      targetValue: '99.0%',
      actualValue: '96.5%',
      status: 'BREACHED',
      penaltyCreditAmount: 15000,
      actorUserId: fx.checkerUserId,
    });
    assert.equal(slaLog.status, 'BREACHED');
    assert.equal((await listContractSlaLogs(fx.db, fx.companyId, contractId)).length, 1);

    const govSummary = await getWarrantyAndContractGovernanceSummary(fx.db, fx.companyId);
    assert.equal(govSummary.total_claims, 1);
    assert.equal(govSummary.total_recovered_amount, 18500.5);
    assert.equal(govSummary.sla_breaches_count, 1);
    assert.equal(govSummary.total_penalty_credits, 15000);

    // 5. Physical Verification Governance: Batch Scans, Found Unrecorded Assets & SHA-256 Sign-Off
    const campId = Number(
      await fx.db.executeInsert(
        `INSERT INTO verification_campaigns (
          campaign_number, title, company_id, site_id, status, start_date, due_date,
          assigned_officer_id, total_assets, verified_count, discrepancies_count,
          created_at, created_by_user_id, updated_at
        ) VALUES ('PVC-W6B4-0001', 'Q1 Wall-to-Wall Audit', ?, ?, 'ACTIVE', '2026-05-01', '2026-05-31', ?, 2, 0, 0, ?, ?, ?)`,
        [fx.companyId, fx.siteId, fx.makerUserId, now, fx.makerUserId, now]
      )
    );
    await fx.db.execute(
      `INSERT INTO verification_campaign_assets (campaign_id, asset_id, status, self_verification_status) VALUES (?, ?, 'PENDING', 'PENDING'), (?, ?, 'PENDING', 'PENDING')`,
      [campId, asset1Id, campId, asset2Id]
    );

    const a1Row = await fx.db.queryOne<any>('SELECT asset_number, serial_number FROM assets WHERE id = ?', [asset1Id]);
    const a2Row = await fx.db.queryOne<any>('SELECT asset_number, serial_number FROM assets WHERE id = ?', [asset2Id]);

    const batchRes = await executeBatchVerificationScans(fx.db, {
      companyId: fx.companyId,
      campaignId: campId,
      scans: [
        { identifier: a1Row.asset_number, condition_verified: 'GOOD' },
        { identifier: a2Row.serial_number, condition_verified: 'EXCELLENT' },
        { identifier: 'GHOST-TAG-999', condition_verified: 'FAIR' },
      ],
      recordUnknownAsFound: true,
      actorUserId: fx.makerUserId,
    });
    assert.equal(batchRes.verified_in_batch, 2);
    assert.equal(batchRes.unknown_logged_as_found, 1);

    const foundList = await listFoundUnrecordedAssets(fx.db, fx.companyId, campId);
    assert.equal(foundList.length, 1);
    assert.equal(foundList[0].found_tag_or_serial, 'GHOST-TAG-999');

    // Sign-off must be blocked while unresolved found asset exists (unless allowVarianceSignoff)
    await assert.rejects(
      () =>
        closeVerificationCampaignWithSignoff(fx.db, {
          companyId: fx.companyId,
          campaignId: campId,
          actorUserId: fx.checkerUserId,
        }),
      /open found assets=1/i
    );

    // Resolve found asset
    await resolveFoundUnrecordedAsset(fx.db, {
      companyId: fx.companyId,
      foundAssetId: foundList[0].id,
      resolutionStatus: 'WRITTEN_OFF_UNOWNED',
      resolutionNotes: 'Confirmed vendor demo printer returned to supplier',
      actorUserId: fx.checkerUserId,
    });

    // Manual found asset registration check
    const manualFound = await recordFoundUnrecordedAsset(fx.db, {
      companyId: fx.companyId,
      campaignId: campId,
      foundTagOrSerial: 'MANUAL-TAG-101',
      observedName: 'Spare Cisco Switch',
      actorUserId: fx.makerUserId,
    });
    await resolveFoundUnrecordedAsset(fx.db, {
      companyId: fx.companyId,
      foundAssetId: manualFound.id,
      resolutionStatus: 'MATCHED_TO_EXISTING',
      matchedAssetId: asset1Id,
      resolutionNotes: 'Linked after label reprint',
      actorUserId: fx.checkerUserId,
    });

    // Maker-Checker guard on campaign sign-off (creator cannot self-certify)
    await assert.rejects(
      () =>
        closeVerificationCampaignWithSignoff(fx.db, {
          companyId: fx.companyId,
          campaignId: campId,
          actorUserId: fx.makerUserId,
        }),
      /Maker-Checker/i
    );

    // Independent checker signs off campaign and produces 64-char SHA-256 hash
    const signoff = await closeVerificationCampaignWithSignoff(fx.db, {
      companyId: fx.companyId,
      campaignId: campId,
      signoffNotes: 'All scoped assets verified and found assets reconciled.',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(signoff.status, 'COMPLETED');
    assert.match(signoff.signoff_hash, /^[a-f0-9]{64}$/);

    // 6. RBAC deny-by-default registration check for all Wave 6F endpoints
    const wave6fRoutes: Array<[string, string]> = [
      ['GET', '/platform/procurement/receipts'],
      ['POST', '/platform/procurement/1/receipts'],
      ['POST', '/platform/procurement/receipts/1/override-variance'],
      ['POST', '/platform/procurement/receipts/1/capitalize'],
      ['GET', '/platform/warranties/summary'],
      ['GET', '/platform/warranties/claims'],
      ['POST', '/platform/warranties/claims'],
      ['PUT', '/platform/warranties/claims/1'],
      ['GET', '/platform/contracts/sla-logs'],
      ['POST', '/platform/contracts/1/sla-logs'],
      ['GET', '/verification/found-assets'],
      ['POST', '/verification/found-assets'],
      ['PUT', '/verification/found-assets/1/resolve'],
      ['POST', '/verification/campaigns/1/batch-scan'],
      ['POST', '/verification/campaigns/1/signoff'],
    ];
    for (const [method, routePath] of wave6fRoutes) {
      assert.ok(
        matchRouteAuthorizationRule(method, routePath),
        `Wave 6F route ${method} ${routePath} must be registered in RBAC registry`
      );
    }
  } finally {
    await cleanupFixture(fx.db, fx.tmpDir);
  }
});

test('Check 2 — Wave 6G: Multi-Year CAPEX Plans, Commitments, Strict Ceilings, Freeze Locks, Revisions & RBAC', async () => {
  const fx = await createIsolatedFixture();
  try {
    const now = new Date().toISOString();

    // 1. Multi-Year CAPEX Plan creation + horizon validation
    await assert.rejects(
      () =>
        createCapexPlan(fx.db, {
          companyId: fx.companyId,
          title: 'Invalid Horizon Plan',
          assetDomain: 'ITAM',
          startFiscalYear: '2026-27',
          horizonYears: 3,
          allocations: [{ fiscal_year: '2030-31', planned_capex: 100000 }],
          actorUserId: fx.makerUserId,
        }),
      /outside plan horizon/i
    );

    const plan = await createCapexPlan(fx.db, {
      companyId: fx.companyId,
      title: 'Core ERP & Endpoint Modernization',
      assetDomain: 'ITAM',
      departmentId: fx.deptItId,
      siteId: fx.siteId,
      startFiscalYear: '2026-27',
      horizonYears: 3,
      expectedRoiPct: 22.5,
      paybackMonths: 18,
      priority: 'CRITICAL',
      allocations: [
        { fiscal_year: '2026-27', planned_capex: 500000.5, planned_opex: 50000 },
        { fiscal_year: '2027-28', planned_capex: 300000.25, planned_opex: 40000 },
        { fiscal_year: '2028-29', planned_capex: 200000.25, planned_opex: 30000 },
      ],
      actorUserId: fx.makerUserId,
    });
    assert.equal(plan.status, 'DRAFT');
    assert.equal(Number(plan.total_planned_capex), 1000001);

    await submitCapexPlan(fx.db, {
      companyId: fx.companyId,
      planId: plan.id,
      actorUserId: fx.makerUserId,
    });

    // Maker-Checker guard: creator cannot self-approve CAPEX plan
    await assert.rejects(
      () =>
        reviewCapexPlan(fx.db, {
          companyId: fx.companyId,
          planId: plan.id,
          decision: 'APPROVED',
          actorUserId: fx.makerUserId,
        }),
      /Maker-Checker/i
    );

    const approvedPlan = await reviewCapexPlan(fx.db, {
      companyId: fx.companyId,
      planId: plan.id,
      decision: 'APPROVED',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(approvedPlan.status, 'APPROVED');

    const activePlan = await reviewCapexPlan(fx.db, {
      companyId: fx.companyId,
      planId: plan.id,
      decision: 'ACTIVE',
      actorUserId: fx.checkerUserId,
    });
    assert.equal(activePlan.status, 'ACTIVE');
    assert.equal((await listCapexPlans(fx.db, fx.companyId)).length, 1);

    // 2. Seed two FY 2026-27 Budget Targets (IT = 200,000 CAPEX, ENG = 150,000 CAPEX)
    const itTargetId = Number(
      await fx.db.executeInsert(
        `INSERT INTO budget_targets (company_id, fiscal_year, asset_domain, department_id, site_id, is_locked, capex_budget, opex_budget, updated_by_user_id, updated_at)
         VALUES (?, '2026-27', 'ITAM', ?, ?, 0, 200000, 50000, ?, ?)`,
        [fx.companyId, fx.deptItId, fx.siteId, fx.checkerUserId, now]
      )
    );
    const engTargetId = Number(
      await fx.db.executeInsert(
        `INSERT INTO budget_targets (company_id, fiscal_year, asset_domain, department_id, site_id, is_locked, capex_budget, opex_budget, updated_by_user_id, updated_at)
         VALUES (?, '2026-27', 'EAM', ?, ?, 0, 150000, 40000, ?, ?)`,
        [fx.companyId, fx.deptEngId, fx.siteId, fx.checkerUserId, now]
      )
    );

    // 3. Budget Commitments Lifecycle (RESERVED -> COMMITTED -> ACTUALIZED) + Strict Budget Ceiling Guard
    const pr1Id = Number(
      await fx.db.executeInsert(
        `INSERT INTO procurement_requests (
          company_id, request_number, asset_domain, item_type, title, department_id, capex_plan_id,
          fiscal_year, strict_budget_check, requested_by_user_id, quantity, estimated_unit_cost, total_cost,
          status, created_at, updated_at
        ) VALUES (?, 'PR-2026-B01', 'ITAM', 'HARDWARE', 'Edge Servers', ?, ?, '2026-27', 1, ?, 1, 120000.50, 120000.50, 'APPROVED', ?, ?)`,
        [fx.companyId, fx.deptItId, plan.id, fx.makerUserId, now, now]
      )
    );

    await fx.db.withTransaction(async (tx) => {
      await syncProcurementBudgetCommitmentTx(tx, {
        companyId: fx.companyId,
        procurementRequestId: pr1Id,
        requestNumber: 'PR-2026-B01',
        fiscalYear: '2026-27',
        assetDomain: 'ITAM',
        expenseType: 'CAPEX',
        departmentId: fx.deptItId,
        capexPlanId: plan.id,
        targetStage: 'RESERVED',
        amountPaise: toPaise(120000.5),
        strictBudgetCheck: true,
        actorUserId: fx.checkerUserId,
      });
    });

    // Strict ceiling check: another PR for 100,000 exceeds remaining 79,999.50 -> must reject!
    const pr2Id = Number(
      await fx.db.executeInsert(
        `INSERT INTO procurement_requests (
          company_id, request_number, asset_domain, item_type, title, department_id,
          fiscal_year, strict_budget_check, requested_by_user_id, quantity, estimated_unit_cost, total_cost,
          status, created_at, updated_at
        ) VALUES (?, 'PR-2026-B02', 'ITAM', 'HARDWARE', 'Over-Budget Rack', ?, '2026-27', 1, ?, 1, 100000, 100000, 'SUBMITTED', ?, ?)`,
        [fx.companyId, fx.deptItId, fx.makerUserId, now, now]
      )
    );
    await assert.rejects(
      () =>
        fx.db.withTransaction(async (tx) => {
          await syncProcurementBudgetCommitmentTx(tx, {
            companyId: fx.companyId,
            procurementRequestId: pr2Id,
            requestNumber: 'PR-2026-B02',
            fiscalYear: '2026-27',
            assetDomain: 'ITAM',
            expenseType: 'CAPEX',
            departmentId: fx.deptItId,
            targetStage: 'RESERVED',
            amountPaise: toPaise(100000),
            strictBudgetCheck: true,
            actorUserId: fx.checkerUserId,
          });
        }),
      /Budget ceiling exceeded/i
    );

    // Advance PR1 RESERVED -> COMMITTED -> ACTUALIZED
    await fx.db.withTransaction(async (tx) => {
      await syncProcurementBudgetCommitmentTx(tx, {
        companyId: fx.companyId,
        procurementRequestId: pr1Id,
        requestNumber: 'PR-2026-B01',
        fiscalYear: '2026-27',
        assetDomain: 'ITAM',
        expenseType: 'CAPEX',
        departmentId: fx.deptItId,
        capexPlanId: plan.id,
        targetStage: 'COMMITTED',
        amountPaise: toPaise(120000.5),
        strictBudgetCheck: true,
        actorUserId: fx.checkerUserId,
      });
      await syncProcurementBudgetCommitmentTx(tx, {
        companyId: fx.companyId,
        procurementRequestId: pr1Id,
        requestNumber: 'PR-2026-B01',
        fiscalYear: '2026-27',
        assetDomain: 'ITAM',
        expenseType: 'CAPEX',
        departmentId: fx.deptItId,
        capexPlanId: plan.id,
        targetStage: 'ACTUALIZED',
        amountPaise: toPaise(120000.5),
        strictBudgetCheck: false,
        actorUserId: fx.checkerUserId,
      });
    });

    assert.equal((await listBudgetCommitments(fx.db, fx.companyId, '2026-27')).length, 1);

    // 4. Budget Target Lock & Governed Revisions (SUPPLEMENT, REDUCTION headroom guard, Zero-Sum VIREMENT)
    await toggleBudgetTargetLock(fx.db, {
      companyId: fx.companyId,
      targetId: itTargetId,
      locked: true,
      actorUserId: fx.checkerUserId,
    });

    // Locked target blocks revisions
    await assert.rejects(
      () =>
        applyBudgetRevision(fx.db, {
          companyId: fx.companyId,
          fiscalYear: '2026-27',
          revisionType: 'SUPPLEMENT',
          destinationTargetId: itTargetId,
          expenseType: 'CAPEX',
          amount: 25000,
          reason: 'Should fail while frozen',
          actorUserId: fx.checkerUserId,
        }),
      /locked|frozen/i
    );

    // Unlock target and apply governed SUPPLEMENT (+50,000 -> IT CAPEX = 250,000)
    await toggleBudgetTargetLock(fx.db, {
      companyId: fx.companyId,
      targetId: itTargetId,
      locked: false,
      actorUserId: fx.checkerUserId,
    });

    await applyBudgetRevision(fx.db, {
      companyId: fx.companyId,
      fiscalYear: '2026-27',
      revisionType: 'SUPPLEMENT',
      destinationTargetId: itTargetId,
      expenseType: 'CAPEX',
      amount: 50000,
      reason: 'Q2 Board supplemental IT allocation',
      actorUserId: fx.checkerUserId,
    });

    // REDUCTION below actualized/committed spend (250,000 - 150,000 = 100,000 < 120,000.50 actualized) must fail!
    await assert.rejects(
      () =>
        applyBudgetRevision(fx.db, {
          companyId: fx.companyId,
          fiscalYear: '2026-27',
          revisionType: 'REDUCTION',
          sourceTargetId: itTargetId,
          expenseType: 'CAPEX',
          amount: 150000,
          reason: 'Excessive reduction violating committed headroom',
          actorUserId: fx.checkerUserId,
        }),
      /below committed|headroom|insufficient/i
    );

    // Self-transfer virement must be rejected
    await assert.rejects(
      () =>
        applyBudgetRevision(fx.db, {
          companyId: fx.companyId,
          fiscalYear: '2026-27',
          revisionType: 'VIREMENT_TRANSFER',
          sourceTargetId: engTargetId,
          destinationTargetId: engTargetId,
          expenseType: 'CAPEX',
          amount: 10000,
          reason: 'Invalid self transfer',
          actorUserId: fx.checkerUserId,
        }),
      /different|same/i
    );

    // Exact Zero-Sum VIREMENT_TRANSFER: 30,000.25 from ENG (150,000 -> 119,999.75) to IT (250,000 -> 280,000.25)
    await applyBudgetRevision(fx.db, {
      companyId: fx.companyId,
      fiscalYear: '2026-27',
      revisionType: 'VIREMENT_TRANSFER',
      sourceTargetId: engTargetId,
      destinationTargetId: itTargetId,
      expenseType: 'CAPEX',
      amount: 30000.25,
      reason: 'CFO-approved zero-sum virement from Plant Eng to IT Modernization',
      actorUserId: fx.checkerUserId,
    });

    const revisions = await listBudgetRevisions(fx.db, fx.companyId, '2026-27');
    assert.equal(revisions.length, 2);

    // 5. Exact-BigInt Budget Control Summary & 3-Year CAPEX Rollup
    const ctrl = await computeBudgetControlSummary(fx.db, fx.companyId, '2026-27');
    // Total approved CAPEX = 280,000.25 (IT) + 119,999.75 (ENG) = 400,000.00 (exact zero-sum virement preserved!)
    // Total approved OPEX = 50,000 + 40,000 = 90,000.00 => Grand approved = 490,000.00
    const totalApprovedCapex = ctrl.lines.reduce((s, l) => s + Number(l.approved_capex || 0), 0);
    assert.equal(totalApprovedCapex, 400000);
    assert.equal(ctrl.totals.approved_budget, 490000);
    assert.equal(ctrl.totals.actual_spend, 120000.5);
    assert.equal(ctrl.totals.available_balance, 369999.5);

    const rollup = await computeMultiYearCapexRollup(fx.db, fx.companyId, '2026-27', 3);
    assert.equal(rollup.years.length, 3);
    assert.equal(rollup.years[0].fiscal_year, '2026-27');
    assert.equal(rollup.years[0].approved_plan_capex, 500000.5);
    assert.equal(rollup.years[1].approved_plan_capex, 300000.25);
    assert.equal(rollup.years[2].approved_plan_capex, 200000.25);

    // 6. RBAC deny-by-default registration check for all Wave 6G endpoints
    const wave6gRoutes: Array<[string, string]> = [
      ['GET', '/budget/capex-plans'],
      ['POST', '/budget/capex-plans'],
      ['POST', '/budget/capex-plans/1/submit'],
      ['POST', '/budget/capex-plans/1/review'],
      ['GET', '/budget/control-summary'],
      ['GET', '/budget/multi-year-rollup'],
      ['GET', '/budget/commitments'],
      ['GET', '/budget/revisions'],
      ['POST', '/budget/revisions'],
      ['POST', '/budget/targets/1/lock'],
    ];
    for (const [method, routePath] of wave6gRoutes) {
      assert.ok(
        matchRouteAuthorizationRule(method, routePath),
        `Wave 6G route ${method} ${routePath} must be registered in RBAC registry`
      );
    }
  } finally {
    await cleanupFixture(fx.db, fx.tmpDir);
  }
});
