/**
 * AssetPlus Enterprise Edition — Wave 6 Batch 1 Focused Isolated Verification
 *
 * Strictly executes ONLY the 2 required isolated checks against a temporary SQLite DB:
 *  - Check 1: Wave 6A Master-Data Normalization & Governance
 *  - Check 2: Wave 6B Financial Integrity, Multi-Book Isolation & Indian Income Tax Block WDV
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
  assertNoHierarchyCycle,
  checkMasterDependencies,
  generateFinancialPeriodsForFy,
  runLegacyMasterReferenceMigration,
} from './services/enterpriseMasterDataService.ts';
import {
  approveOpeningBalance,
  assertBalancedGlLines,
  assertDateInOpenFinancialPeriod,
  assertSingleBookScope,
  buildAssetMovementSchedule,
  buildGlReconciliationReport,
  buildSingleBookFixedAssetRegister,
  postControlledFinancialTransaction,
  recordOpeningBalance,
  upsertAndComputeTaxBlockLedger,
} from './services/enterpriseFinanceTaxService.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from './valuationService.ts';
import { ROUTE_AUTHORIZATION_RULES } from './rbac/routeAuthorizationRegistry.ts';

async function createIsolatedWave6Db() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave6-b1-'));
  const dbPath = path.join(tmpDir, 'wave6-test.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const provider = new SqliteDatabaseProvider(rawDb, dbPath, true);

  const migResult = await runPendingMigrations(provider, { appliedBy: 'wave6-test' });
  const checksumCheck = await verifyAppliedMigrationChecksums(provider);
  assert.equal(checksumCheck.valid, true, 'All migration checksums must be valid');
  assert.ok(migResult.applied.includes('2026.12.001'), 'Wave 6 Batch 1 migration 2026.12.001 must be applied');

  const now = new Date().toISOString();
  // Seed minimal isolated test fixture (2 companies, 2 sites, 2 users, 1 category, 1 class, 1 tax block)
  await provider.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1), ('USD', 'US Dollar', 2, 1)`
  );
  const compAId = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6-A', 'Alpha Industries Ltd', 'Alpha Industries Limited', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const compBId = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6-B', 'Beta Precision Ltd', 'Beta Precision Limited', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const siteAId = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'PUN-01', 'Pune Plant 1', 'IND', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const siteBId = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'BLR-01', 'Bengaluru Hub', 'IND', 1, ?, ?)`,
      [compBId, now, now]
    )
  );
  const makerUserId = Number(
    await provider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (?, 'w6maker', 'Wave6 Maker', 'hash-placeholder', 'Finance', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const checkerUserId = Number(
    await provider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at)
       VALUES (?, 'w6checker', 'Wave6 Checker', 'hash-placeholder', 'Administrator', 1, ?, ?)`,
      [compAId, now, now]
    )
  );
  const taxBlockId = Number(
    await provider.executeInsert(
      `INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
       VALUES ('PM-15', 'Plant & Machinery (General)', 0.15, 'IT Act Appendix I 15% block', 1, ?)`,
      [now]
    )
  );
  const catId = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, tax_block_id, created_at, updated_at)
       VALUES ('MACH', 'Plant & Machinery', 1, ?, ?, ?)`,
      [taxBlockId, now, now]
    )
  );
  const classId = Number(
    await provider.executeInsert(
      `INSERT INTO asset_classes (scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, is_active, created_at, updated_at)
       VALUES (?, 'CLS-PM', 'Industrial Machinery', 60, '0.00', 'SLM', 1, ?, ?)`,
      [compAId, now, now]
    )
  );

  return {
    provider,
    tmpDir,
    compAId,
    compBId,
    siteAId,
    siteBId,
    makerUserId,
    checkerUserId,
    taxBlockId,
    catId,
    classId,
    cleanup: async () => {
      await provider.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('Check 1 — Wave 6A Master-Data Normalization, Referential Integrity, Legacy Migration & Exception Report', async () => {
  const ctx = await createIsolatedWave6Db();
  const { provider, compAId, compBId, siteAId, siteBId, makerUserId, catId, classId } = ctx;
  const now = new Date().toISOString();

  try {
    // 1. Hierarchical locations (Building -> Floor -> Room) + cycle prevention + duplicate prevention
    const bldId = Number(
      await provider.executeInsert(
        `INSERT INTO locations (company_id, site_id, location_type, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, 'BUILDING', 'BLD-A', 'Main Assembly Building', 1, ?, ?)`,
        [compAId, siteAId, now, now]
      )
    );
    const flrId = Number(
      await provider.executeInsert(
        `INSERT INTO locations (company_id, site_id, parent_location_id, location_type, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, 'FLOOR', 'BLD-A-F1', 'Shop Floor 1', 1, ?, ?)`,
        [compAId, siteAId, bldId, now, now]
      )
    );
    // Two distinct rooms with identical display name ("Bay 1") to verify AMBIGUOUS detection (never guess!)
    await provider.executeInsert(
      `INSERT INTO locations (company_id, site_id, parent_location_id, location_type, code, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'ROOM', 'BAY-1-NORTH', 'Bay 1', 1, ?, ?)`,
      [compAId, siteAId, flrId, now, now]
    );
    await provider.executeInsert(
      `INSERT INTO locations (company_id, site_id, parent_location_id, location_type, code, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'ROOM', 'BAY-1-SOUTH', 'Bay 1', 1, ?, ?)`,
      [compAId, siteAId, flrId, now, now]
    );

    // Cycle check: setting Building's parent to its child Floor MUST fail
    await assert.rejects(
      () => assertNoHierarchyCycle(provider, 'locations', 'parent_location_id', bldId, flrId),
      /Circular parent-child hierarchy/
    );

    // Duplicate unique constraint check on (company_id, site_id, code)
    await assert.rejects(
      () =>
        provider.executeInsert(
          `INSERT INTO locations (company_id, site_id, location_type, code, name, is_active, created_at, updated_at)
           VALUES (?, ?, 'BUILDING', 'BLD-A', 'Duplicate Building', 1, ?, ?)`,
          [compAId, siteAId, now, now]
        ),
      /UNIQUE constraint failed/
    );

    // 2. Cost centre, Profit centre, GL Account & Manufacturer masters (plus company B isolation)
    const ccAId = Number(
      await provider.executeInsert(
        `INSERT INTO cost_centers (company_id, site_id, code, name, is_active, created_at, updated_at)
         VALUES (?, ?, 'CC-MFG-01', 'Manufacturing Line 1', 1, ?, ?)`,
        [compAId, siteAId, now, now]
      )
    );
    await provider.executeInsert(
      `INSERT INTO cost_centers (company_id, site_id, code, name, is_active, created_at, updated_at)
       VALUES (?, ?, 'CC-MFG-01', 'Beta Line 1 (Same code in different company is allowed)', 1, ?, ?)`,
      [compBId, siteBId, now, now]
    );
    const glAssetId = Number(
      await provider.executeInsert(
        `INSERT INTO gl_accounts (company_id, account_code, account_name, account_type, is_postable, is_active, created_at, updated_at)
         VALUES (?, '150100', 'Plant & Machinery Gross', 'ASSET', 1, 1, ?, ?)`,
        [compAId, now, now]
      )
    );
    const mfgId = Number(
      await provider.executeInsert(
        `INSERT INTO manufacturers (scope_company_id, code, name, is_active, created_at, updated_at)
         VALUES (NULL, 'SIEMENS', 'Siemens AG', 1, ?, ?)`,
        [now, now]
      )
    );

    // 3. Seed 3 legacy assets to test: (a) exact unambiguous match, (b) ambiguous location, (c) unmapped text
    const assetExactId = Number(
      await provider.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, name, category_id, asset_class_id, site_id,
           manufacturer, current_location_text, legacy_cost_center_text, legacy_gl_account_text,
           acquisition_date, acquisition_cost, currency_code, status, created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'AST-W6-001', 'CNC Lathe 1', ?, ?, ?, 'Siemens AG', 'Shop Floor 1', 'CC-MFG-01', '150100', '2025-04-01', '500000.00', 'INR', 'ACTIVE', ?, ?, ?, ?)`,
        [compAId, catId, classId, siteAId, now, makerUserId, now, makerUserId]
      )
    );
    const assetAmbId = Number(
      await provider.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, name, category_id, asset_class_id, site_id,
           current_location_text, acquisition_date, acquisition_cost, currency_code, status, created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'AST-W6-002', 'Hydraulic Press', ?, ?, ?, 'Bay 1', '2025-04-01', '250000.00', 'INR', 'ACTIVE', ?, ?, ?, ?)`,
        [compAId, catId, classId, siteAId, now, makerUserId, now, makerUserId]
      )
    );
    const assetUnmappedId = Number(
      await provider.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, name, category_id, asset_class_id, site_id,
           current_location_text, legacy_cost_center_text, acquisition_date, acquisition_cost, currency_code, status, created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'AST-W6-003', 'Legacy Compressor', ?, ?, ?, 'Old Annex Shed', 'UNKNOWN-CC-99', '2025-04-01', '100000.00', 'INR', 'ACTIVE', ?, ?, ?, ?)`,
        [compAId, catId, classId, siteAId, now, makerUserId, now, makerUserId]
      )
    );

    // 4. Dry-run first (must NOT mutate assets)
    const drySummary = await runLegacyMasterReferenceMigration(provider, {
      companyId: compAId,
      dryRun: true,
      actorUserId: makerUserId,
    });
    assert.equal(drySummary.mappedCount, 4, 'Exact asset should match location, cost_center, gl_account, manufacturer');
    assert.equal(drySummary.ambiguousCount, 1, 'Bay 1 must be flagged AMBIGUOUS');
    assert.equal(drySummary.unmappedCount, 2, 'Old Annex Shed & UNKNOWN-CC-99 must be flagged UNMAPPED');

    const assetExactAfterDry = await provider.queryOne<any>('SELECT location_id FROM assets WHERE id = ?', [assetExactId]);
    assert.equal(assetExactAfterDry.location_id, null, 'Dry-run must not write to assets');

    // 5. Commit migration and verify non-destructive normalization + durable exception log
    const commitSummary = await runLegacyMasterReferenceMigration(provider, {
      companyId: compAId,
      dryRun: false,
      actorUserId: makerUserId,
    });
    assert.equal(commitSummary.mappedCount, 4);

    const exactRow = await provider.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetExactId]);
    assert.equal(Number(exactRow.location_id), flrId);
    assert.equal(Number(exactRow.cost_center_id), ccAId);
    assert.equal(Number(exactRow.gl_account_id), glAssetId);
    assert.equal(Number(exactRow.manufacturer_id), mfgId);
    // Preserve all original legacy text columns and existing asset relationships
    assert.equal(exactRow.current_location_text, 'Shop Floor 1');
    assert.equal(exactRow.legacy_cost_center_text, 'CC-MFG-01');
    assert.equal(exactRow.legacy_gl_account_text, '150100');
    assert.equal(Number(exactRow.company_id), compAId);
    assert.equal(Number(exactRow.site_id), siteAId);

    // Ambiguous & unmapped assets MUST remain NULL (never silently guessed!)
    const ambRow = await provider.queryOne<any>('SELECT location_id FROM assets WHERE id = ?', [assetAmbId]);
    const unmapRow = await provider.queryOne<any>('SELECT location_id, cost_center_id FROM assets WHERE id = ?', [assetUnmappedId]);
    assert.equal(ambRow.location_id, null);
    assert.equal(unmapRow.location_id, null);
    assert.equal(unmapRow.cost_center_id, null);

    const storedExceptions = await provider.queryAll<any>(
      'SELECT * FROM master_data_migration_exceptions WHERE company_id = ? AND status = \'OPEN\'',
      [compAId]
    );
    assert.equal(storedExceptions.length, 3, 'All 3 unmapped/ambiguous exceptions must be persisted');
    assert.ok(storedExceptions.some((e) => e.exception_type === 'AMBIGUOUS' && e.raw_value === 'Bay 1'));
    assert.ok(storedExceptions.some((e) => e.exception_type === 'UNMAPPED' && e.raw_value === 'Old Annex Shed'));

    // 6. Dependency-aware deactivation check
    const flrDeps = await checkMasterDependencies(provider, 'locations', flrId);
    assert.equal(flrDeps.canDeactivate, false, 'Location referenced by active child rooms and asset cannot be deactivated');
    const ccDeps = await checkMasterDependencies(provider, 'cost_centers', ccAId);
    assert.equal(ccDeps.canDeactivate, false, 'Cost centre referenced by active asset cannot be deactivated');

    // 7. RBAC route registry check for Wave 6A & Wave 6B endpoints
    const testPaths = [
      '/master/enterprise/locations',
      '/master/enterprise/legacy-migration/run',
      '/financials/enterprise/opening-balances',
      '/financials/enterprise/tax-block-ledger',
      '/financials/enterprise/reports/movement-schedule',
    ];
    for (const p of testPaths) {
      const matched = ROUTE_AUTHORIZATION_RULES.some((r) => r.pattern.test(p));
      assert.equal(matched, true, `RBAC registry must explicitly cover ${p}`);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('Check 2 — Wave 6B Opening Balances, Multi-Book Independence, IT Act Block WDV, GL Balancing & Period Locks', async () => {
  const ctx = await createIsolatedWave6Db();
  const { provider, compAId, siteAId, makerUserId, checkerUserId, taxBlockId, catId, classId } = ctx;
  const now = new Date().toISOString();

  try {
    // 1. Create two independent financial books: Statutory (SLM) & Management/Group (WDV)
    const statBookId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
         VALUES (?, 'STAT-IND', 'Statutory Books (Companies Act)', 'STATUTORY', 'INR', 4, 1, 1, ?, ?)`,
        [compAId, now, now]
      )
    );
    const mgmtBookId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_primary, is_active, created_at, updated_at)
         VALUES (?, 'MGMT-GRP', 'Management Group IFRS Book', 'MANAGEMENT', 'INR', 4, 0, 1, ?, ?)`,
        [compAId, now, now]
      )
    );

    // 2. Multi-book aggregation must be strictly forbidden
    assert.throws(() => assertSingleBookScope('ALL'), /MULTI_BOOK_AGGREGATION_FORBIDDEN/);
    assert.throws(() => assertSingleBookScope(`${statBookId},${mgmtBookId}`), /MULTI_BOOK_AGGREGATION_FORBIDDEN/);
    assert.equal(assertSingleBookScope(statBookId), statBookId);

    // 3. Create legacy onboarded asset
    const assetId = Number(
      await provider.executeInsert(
        `INSERT INTO assets (
           company_id, asset_number, name, category_id, asset_class_id, site_id,
           acquisition_date, acquisition_cost, currency_code, status, created_at, created_by_user_id, updated_at, updated_by_user_id
         ) VALUES (?, 'AST-FIN-001', 'Legacy Press Machine', ?, ?, ?, '2023-04-01', '120000.00', 'INR', 'ACTIVE', ?, ?, ?, ?)`,
        [compAId, catId, classId, siteAId, now, makerUserId, now, makerUserId]
      )
    );

    // 4. Record authorized Opening Balance on Statutory Book (Cost 120,000, Opening Acc Dep 48,000, Opening NBV 72,000 as of 2025-03-31, 36m remaining)
    const obRec = await recordOpeningBalance(provider, {
      companyId: compAId,
      assetId,
      financialBookId: statBookId,
      originalAcquisitionCost: '120000.00',
      capitalizedCost: '120000.00',
      openingAccumulatedDepreciation: '48000.00',
      openingNetBookValue: '72000.00',
      residualValue: '0.00',
      openingBalanceEffectiveDate: '2025-03-31',
      historicalCapitalizationDate: '2023-04-01',
      usefulLifeMonths: 60,
      remainingUsefulLifeMonths: 36,
      bookMethod: 'SLM',
      supportingDocRef: 'AUD-OB-2025-001',
      actorUserId: makerUserId,
    });
    assert.equal(obRec.profile.opening_balance_status, 'DRAFT');

    // Duplicate opening balance on same (asset, book) must be rejected
    await assert.rejects(
      () =>
        recordOpeningBalance(provider, {
          companyId: compAId,
          assetId,
          financialBookId: statBookId,
          originalAcquisitionCost: '120000.00',
          capitalizedCost: '120000.00',
          openingAccumulatedDepreciation: '48000.00',
          openingNetBookValue: '72000.00',
          openingBalanceEffectiveDate: '2025-03-31',
          historicalCapitalizationDate: '2023-04-01',
          usefulLifeMonths: 60,
          remainingUsefulLifeMonths: 36,
          bookMethod: 'SLM',
          supportingDocRef: 'AUD-OB-DUP',
          actorUserId: makerUserId,
        }),
      /DUPLICATE_OPENING_BALANCE/
    );

    // Maker cannot self-approve opening balance
    await assert.rejects(
      () => approveOpeningBalance(provider, { companyId: compAId, profileId: Number(obRec.profile.id), approverUserId: makerUserId }),
      /MAKER_CHECKER_VIOLATION/
    );

    // Distinct checker approves opening balance
    const obApproved = await approveOpeningBalance(provider, {
      companyId: compAId,
      profileId: Number(obRec.profile.id),
      approverUserId: checkerUserId,
    });
    assert.equal(obApproved.profile.opening_balance_status, 'APPROVED');

    // Verify ZERO pre-cutover double depreciation at cutoff (2025-03-31) and exact prospective depreciation at 2026-03-31
    const assetRow = await provider.queryOne<any>('SELECT * FROM assets WHERE id = ?', [assetId]);
    const valCtxStat = await loadValuationContextForAssetsAsync([assetId], provider, {
      companyId: compAId,
      financialBookId: statBookId,
    });
    const valAtCutoff = resolveAssetValuationAsOf(assetRow, '2025-03-31', {
      profiles: valCtxStat.profilesByAssetId.get(assetId) ?? [],
      adjustments: valCtxStat.adjustmentsByAssetId.get(assetId) ?? [],
      disposal: valCtxStat.disposalsByAssetId.get(assetId) ?? null,
      financialBookId: statBookId,
    });
    assert.equal(valAtCutoff.accumulatedDepreciation, 48000, 'Zero double depreciation before opening balance cutoff');
    assert.equal(valAtCutoff.netBookValue, 72000, 'NBV at cutoff must match exact opening NBV');

    const valAfter12Months = resolveAssetValuationAsOf(assetRow, '2026-03-31', {
      profiles: valCtxStat.profilesByAssetId.get(assetId) ?? [],
      adjustments: valCtxStat.adjustmentsByAssetId.get(assetId) ?? [],
      disposal: valCtxStat.disposalsByAssetId.get(assetId) ?? null,
      financialBookId: statBookId,
    });
    assert.equal(valAfter12Months.accumulatedDepreciation, 72000, '12m prospective SLM on 72k/36m = 24k -> 48k + 24k = 72k');
    assert.equal(valAfter12Months.netBookValue, 48000);

    // 5. Independent Management Book profile on the SAME asset (WDV 40%, different opening balance)
    const mgmtOb = await recordOpeningBalance(provider, {
      companyId: compAId,
      assetId,
      financialBookId: mgmtBookId,
      originalAcquisitionCost: '120000.00',
      capitalizedCost: '120000.00',
      openingAccumulatedDepreciation: '60000.00',
      openingNetBookValue: '60000.00',
      residualValue: '0.00',
      openingBalanceEffectiveDate: '2025-03-31',
      historicalCapitalizationDate: '2023-04-01',
      usefulLifeMonths: 60,
      remainingUsefulLifeMonths: 36,
      bookMethod: 'WDV',
      bookWdvRate: 0.40,
      supportingDocRef: 'IFRS-OB-2025-001',
      actorUserId: makerUserId,
    });
    await approveOpeningBalance(provider, {
      companyId: compAId,
      profileId: Number(mgmtOb.profile.id),
      approverUserId: checkerUserId,
    });

    const statReg = await buildSingleBookFixedAssetRegister(provider, {
      companyId: compAId,
      financialBookId: statBookId,
      asOfDate: '2026-03-31',
    });
    const mgmtReg = await buildSingleBookFixedAssetRegister(provider, {
      companyId: compAId,
      financialBookId: mgmtBookId,
      asOfDate: '2026-03-31',
    });
    assert.equal(statReg.totals.netBookValue, '48000.00');
    assert.notEqual(
      statReg.totals.netBookValue,
      mgmtReg.totals.netBookValue,
      'Independent Statutory and Management books must calculate distinct NBVs without forcing consistency'
    );

    const movement = await buildAssetMovementSchedule(provider, {
      companyId: compAId,
      financialBookId: statBookId,
      periodStart: '2025-04-01',
      periodEnd: '2026-03-31',
    });
    assert.equal(movement.grossBlock.reconciled, true);
    assert.equal(movement.accumulatedDepreciation.reconciled, true);
    assert.equal(movement.netBookValue.reconciled, true);
    assert.equal(movement.netBookValue.opening, '72000.00');
    assert.equal(movement.netBookValue.closing, '48000.00');

    // 6. Indian Income Tax Block WDV Ledger (Section 32, <180 days half-rate, Section 50 STCG & STCL)
    await provider.executeInsert(
      `INSERT INTO income_tax_rate_rules (company_id, tax_block_id, effective_from, statutory_rate, half_year_rule_days, half_year_multiplier, legal_reference, is_active, created_at, updated_at)
       VALUES (?, ?, '2020-04-01', '0.1500', 180, '0.50', 'IT Act Appendix I', 1, ?, ?)`,
      [compAId, taxBlockId, now, now]
    );

    const taxNormal = await upsertAndComputeTaxBlockLedger(provider, {
      companyId: compAId,
      fiscalYear: '2025-26',
      taxBlockId,
      explicitOpeningWdv: '1000000.00',
      additionsGte180Days: '200000.00',
      additionsLt180Days: '100000.00',
      disposalConsideration: '50000.00',
      actorUserId: makerUserId,
    });
    assert.equal(taxNormal.statutoryDisclosure.isFilingReadyStatutoryReturn, false);
    assert.ok(taxNormal.statutoryDisclosure.unsupportedStatutoryScenarios.length >= 4);
    assert.equal(taxNormal.ledger.depreciation_base_full, '1150000.00');
    assert.equal(taxNormal.ledger.depreciation_base_half, '100000.00');
    assert.equal(taxNormal.ledger.normal_depreciation, '180000.00', '15% of 11.5L (1,72,500) + 7.5% of 1L (7,500) = 1,80,000');
    assert.equal(taxNormal.ledger.closing_wdv, '1070000.00');
    assert.equal(taxNormal.ledger.short_term_capital_gain_sec50, '0.00');
    assert.equal(taxNormal.ledger.short_term_capital_loss_sec50, '0.00');

    // Section 50(2) Block Cessation -> STCL when all assets in block cease with positive WDV
    const taxCeased = await upsertAndComputeTaxBlockLedger(provider, {
      companyId: compAId,
      fiscalYear: '2026-27',
      taxBlockId,
      // Auto rolls forward 10,70,000.00 from 2025-26!
      additionsGte180Days: '0.00',
      additionsLt180Days: '0.00',
      disposalConsideration: '800000.00',
      blockCeasedSec50: true,
      actorUserId: makerUserId,
    });
    assert.equal(taxCeased.ledger.opening_wdv, '1070000.00', 'Must roll forward prior FY closing WDV');
    assert.equal(taxCeased.ledger.normal_depreciation, '0.00');
    assert.equal(taxCeased.ledger.closing_wdv, '0.00');
    assert.equal(taxCeased.ledger.short_term_capital_loss_sec50, '270000.00');

    // Section 50(1) STCG when disposal exceeds available pool
    const taxStcg = await upsertAndComputeTaxBlockLedger(provider, {
      companyId: compAId,
      fiscalYear: '2027-28',
      taxBlockId,
      explicitOpeningWdv: '100000.00',
      additionsGte180Days: '50000.00',
      additionsLt180Days: '0.00',
      disposalConsideration: '220000.00',
      actorUserId: makerUserId,
    });
    assert.equal(taxStcg.ledger.normal_depreciation, '0.00');
    assert.equal(taxStcg.ledger.closing_wdv, '0.00');
    assert.equal(taxStcg.ledger.short_term_capital_gain_sec50, '70000.00');

    // 7. Financial Transaction Controls: Unbalanced GL rejection, Duplicate Posting, Policy Guard, Impairment Cap, Closed Period Lock
    assert.throws(
      () =>
        assertBalancedGlLines([
          { accountCode: '1500', accountName: 'FA', description: 'Dr', debitAmount: '100.01', creditAmount: '0.00' },
          { accountCode: '2100', accountName: 'AP', description: 'Cr', debitAmount: '0.00', creditAmount: '100.00' },
        ]),
      /GL_UNBALANCED/
    );

    // Revaluation rejected when policy is disabled
    await assert.rejects(
      () =>
        postControlledFinancialTransaction(provider, {
          companyId: compAId,
          financialBookId: statBookId,
          assetId,
          postingKey: 'REVAL-DENIED-1',
          transactionType: 'REVALUATION_UP',
          effectiveDate: '2025-06-15',
          amount: '10000.00',
          reason: 'Attempted unauthorized revaluation',
          actorUserId: makerUserId,
        }),
      /REVALUATION_POLICY_DISABLED/
    );

    // Post valid impairment of 5,000 -> verify duplicate posting blocked -> verify reversal cap enforced
    await postControlledFinancialTransaction(provider, {
      companyId: compAId,
      financialBookId: statBookId,
      assetId,
      postingKey: 'IMP-2025-001',
      transactionType: 'IMPAIRMENT',
      effectiveDate: '2025-06-15',
      amount: '5000.00',
      reason: 'Market value decline',
      actorUserId: makerUserId,
    });
    await assert.rejects(
      () =>
        postControlledFinancialTransaction(provider, {
          companyId: compAId,
          financialBookId: statBookId,
          assetId,
          postingKey: 'IMP-2025-001',
          transactionType: 'IMPAIRMENT',
          effectiveDate: '2025-06-15',
          amount: '5000.00',
          reason: 'Duplicate attempt',
          actorUserId: makerUserId,
        }),
      /DUPLICATE_POSTING_KEY/
    );
    await assert.rejects(
      () =>
        postControlledFinancialTransaction(provider, {
          companyId: compAId,
          financialBookId: statBookId,
          assetId,
          postingKey: 'IMP-REV-TOO-HIGH',
          transactionType: 'IMPAIRMENT_REVERSAL',
          effectiveDate: '2025-07-15',
          amount: '6000.00',
          reason: 'Exceeds prior impairment',
          actorUserId: makerUserId,
        }),
      /IMPAIRMENT_REVERSAL_EXCEEDS_CAP/
    );

    // Generate financial periods, close Apr 2025 period, verify posting into closed period is blocked!
    const calId = Number(
      await provider.executeInsert(
        `INSERT INTO financial_calendars (company_id, calendar_code, calendar_name, fy_start_month, fy_end_month, period_frequency, is_default, is_active, created_at, updated_at)
         VALUES (?, 'IND-FY', 'Indian April-March Calendar', 4, 3, 'MONTHLY', 1, 1, ?, ?)`,
        [compAId, now, now]
      )
    );
    const genRes = await generateFinancialPeriodsForFy(provider, {
      companyId: compAId,
      calendarId: calId,
      financialBookId: statBookId,
      fiscalYearStartYear: 2025,
      actorUserId: checkerUserId,
    });
    assert.equal(genRes.createdCount, 12);

    await provider.execute(
      `UPDATE financial_periods SET status = 'CLOSED', closed_by_user_id = ?, closed_at = ? WHERE company_id = ? AND financial_book_id = ? AND period_code = '2025-26-P01'`,
      [checkerUserId, now, compAId, statBookId]
    );
    await assert.rejects(
      () => assertDateInOpenFinancialPeriod(provider, compAId, statBookId, '2025-04-15'),
      /FINANCIAL_PERIOD_CLOSED/
    );

    // Final exact GL reconciliation check across all posted Statutory Book entries
    const glRecon = await buildGlReconciliationReport(provider, {
      companyId: compAId,
      financialBookId: statBookId,
    });
    assert.equal(glRecon.summary.isBalanced, true, 'All posted GL debits must exactly equal credits');
    assert.equal(glRecon.summary.variance, '0.00');
  } finally {
    await ctx.cleanup();
  }
});
