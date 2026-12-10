/**
 * AssetPlus Enterprise Edition — Wave 6 Batch 3 Focused Isolated Verification
 *
 * Strictly executes ONLY 2 focused isolated checks against temporary SQLite DBs:
 *  - Check 1: Wave 6D ITAM & Software Asset Management (Discovery & Drift, CMDB Dependencies
 *    & Cycle Prevention, Exact-BigInt SAM Compliance/True-Up, License Key Masking,
 *    Idle-Seat Reclamation Policy/Scan/Batch Reclaim, Incident SLA & RBAC Coverage)
 *  - Check 2: Wave 6E EAM & Maintenance Management (TIME/METER PM Schedules, Duplicate Open-WO
 *    Suppression, Monotonic Meter Validation & Rollover, Auto-Triggered Meter WOs,
 *    Work-Order State Machine & Checklists, Atomic Spare-Part Issue/Return & Cross-Tenant Guard,
 *    Reliability KPIs MTBF/MTTR/PM Compliance, Recall Campaigns, RMA Asset Sync & RBAC Coverage)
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
import {
  getMigrationsForProvider,
  runPendingMigrations,
  verifyAppliedMigrationChecksums,
} from './database/versionedMigrations.ts';
import {
  computeIncidentSlaDueAt,
  computeSamComplianceSummary,
  createCmdbRelationship,
  deactivateCmdbRelationship,
  executeBatchLicenseReclamation,
  ingestHardwareDiscoveryBatch,
  listCmdbRelationships,
  listDiscoveryRuns,
  maskLicenseKey,
  runIdleLicenseReclamationScan,
  upsertSamReclamationPolicy,
} from './services/itamEnterpriseService.ts';
import {
  addWorkOrderTask,
  computeEamReliabilityMetrics,
  createPmSchedule,
  generateDuePmWorkOrders,
  initiateRecallCampaign,
  issueSparePartToWorkOrder,
  listPmSchedules,
  listSparePartMovements,
  listWorkOrderTasks,
  recordMeterReadingAndEvaluateTriggers,
  recordSparePartRestock,
  returnSparePartFromWorkOrder,
  syncAssetStatusForRmaTx,
  transitionWorkOrderLifecycle,
  updateWorkOrderTask,
} from './services/eamMaintenanceService.ts';
import { ROUTE_AUTHORIZATION_RULES } from './rbac/routeAuthorizationRegistry.ts';

async function createIsolatedBatch3Db() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assetplus-wave6-b3-'));
  const dbPath = path.join(tmpDir, 'wave6-b3-test.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const provider = new SqliteDatabaseProvider(rawDb, dbPath, true);

  const migResult = await runPendingMigrations(provider, { appliedBy: 'wave6-b3-test' });
  const checksumCheck = await verifyAppliedMigrationChecksums(provider);
  assert.equal(checksumCheck.valid, true, 'All historical + Wave 6 migration checksums must remain valid');
  assert.ok(migResult.applied.includes('2026.12.003'), 'Wave 6 Batch 3 migration 2026.12.003 must be applied');

  // Verify SQL Server parity migration definition also exists
  const mssqlMigs = getMigrationsForProvider('mssql');
  assert.ok(
    mssqlMigs.some((m) => m.version === '2026.12.003' && m.provider === 'mssql'),
    'SQL Server parity migration 2026.12.003 must be defined'
  );

  const now = new Date().toISOString();
  await provider.execute(
    `INSERT OR IGNORE INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`
  );

  const compA = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6B3-A', 'Wave6 Batch3 Company A', 'Wave6 Batch3 Company A Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );
  const compB = Number(
    await provider.executeInsert(
      `INSERT INTO companies (code, name, legal_name, base_currency_code, is_active, created_at, updated_at)
       VALUES ('W6B3-B', 'Wave6 Batch3 Company B', 'Wave6 Batch3 Company B Ltd', 'INR', 1, ?, ?)`,
      [now, now]
    )
  );

  const siteA = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'SITE-A', 'Plant Alpha', 'IND', 1, ?, ?)`,
      [compA, now, now]
    )
  );
  const siteB = Number(
    await provider.executeInsert(
      `INSERT INTO sites (company_id, code, name, country_code, is_active, created_at, updated_at)
       VALUES (?, 'SITE-B', 'Plant Beta', 'IND', 1, ?, ?)`,
      [compB, now, now]
    )
  );

  const catIt = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('IT-SRV', 'IT Servers & Endpoints', 1, ?, ?)`,
      [now, now]
    )
  );
  const catEam = Number(
    await provider.executeInsert(
      `INSERT INTO asset_categories (code, name, is_active, created_at, updated_at)
       VALUES ('EAM-CNC', 'CNC & Plant Machinery', 1, ?, ?)`,
      [now, now]
    )
  );

  const userId = Number(
    await provider.executeInsert(
      `INSERT INTO users (company_id, username, display_name, email, role_code, password_hash, is_active, created_at, updated_at)
       VALUES (?, 'w6b3_admin', 'Wave6 Batch3 Admin', 'w6b3@example.com', 'Administrator', 'hash_placeholder', 1, ?, ?)`,
      [compA, now, now]
    )
  );

  const empA1 = Number(
    await provider.executeInsert(
      `INSERT INTO employees (company_id, site_id, employee_number, first_name, last_name, display_name, email, employment_status, created_at, updated_at)
       VALUES (?, ?, 'EMP-A01', 'Aarav', 'Mehta', 'Aarav Mehta', 'aarav@example.com', 'ACTIVE', ?, ?)`,
      [compA, siteA, now, now]
    )
  );
  const empA2 = Number(
    await provider.executeInsert(
      `INSERT INTO employees (company_id, site_id, employee_number, first_name, last_name, display_name, email, employment_status, created_at, updated_at)
       VALUES (?, ?, 'EMP-A02', 'Diya', 'Kapoor', 'Diya Kapoor', 'diya@example.com', 'ACTIVE', ?, ?)`,
      [compA, siteA, now, now]
    )
  );

  return {
    provider,
    rawDb,
    tmpDir,
    compA,
    compB,
    siteA,
    siteB,
    catIt,
    catEam,
    userId,
    empA1,
    empA2,
    cleanup: () => {
      try {
        rawDb.close();
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function assertRouteRuleMatched(method: string, routePath: string) {
  const matched = ROUTE_AUTHORIZATION_RULES.find(
    (r) => r.methods.includes(method.toUpperCase() as any) && r.pattern.test(routePath)
  );
  assert.ok(matched, `RBAC route registry must authorize ${method} /api${routePath}`);
}

test('Wave 6D — ITAM Discovery & Drift, CMDB Cycle Guard, Exact-BigInt SAM Compliance & Idle Reclamation', async () => {
  const ctx = await createIsolatedBatch3Db();
  try {
    const now = new Date().toISOString();

    // Seed 3 ITAM assets in CompA + 1 in CompB
    const insertItAsset = async (companyId: number, siteId: number, num: string, name: string, serial: string) =>
      Number(
        await ctx.provider.executeInsert(
          `INSERT INTO assets (company_id, site_id, category_id, asset_number, name, serial_number, asset_domain, status, acquisition_date, acquisition_cost, currency_code, created_by_user_id, updated_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'ITAM', 'IN_USE', '2025-01-15', '125000.00', 'INR', ?, ?, ?, ?)`,
          [companyId, siteId, ctx.catIt, num, name, serial, ctx.userId, ctx.userId, now, now]
        )
      );

    const appSrv = await insertItAsset(ctx.compA, ctx.siteA, 'IT-A-001', 'ERP App Server', 'SN-APP-01');
    const dbSrv = await insertItAsset(ctx.compA, ctx.siteA, 'IT-A-002', 'ERP DB Cluster', 'SN-DB-01');
    const hostSrv = await insertItAsset(ctx.compA, ctx.siteA, 'IT-A-003', 'Hypervisor Host 01', 'SN-HV-01');
    const compBAsset = await insertItAsset(ctx.compB, ctx.siteB, 'IT-B-001', 'Tenant B Endpoint', 'SN-TB-01');

    // Seed a software license with 2 seats @ 1499.95 each and a raw license key
    const licId = Number(
      await ctx.provider.executeInsert(
        `INSERT INTO itam_software_licenses
         (company_id, software_name, publisher, version, license_type, license_key, total_seats, allocated_seats, unit_cost, renewal_date, compliance_status, created_at, updated_at)
         VALUES (?, 'AutoCAD Mechanical', 'Autodesk', '2026', 'PER_SEAT', 'AUTK-9912-8843-7721', 2, 2, 1499.95, '2027-06-30', 'COMPLIANT', ?, ?)`,
        [ctx.compA, now, now]
      )
    );

    // Verify license key masking
    assert.equal(maskLicenseKey('AUTK-9912-8843-7721'), '****-****-7721');
    assert.equal(maskLicenseKey('1234'), '****');

    // 1. Hardware Discovery Ingestion (Baseline -> Drift -> Unauthorized Software -> Unmatched)
    const run1 = await ingestHardwareDiscoveryBatch(ctx.provider, {
      companyId: ctx.compA,
      sourceSystem: 'INTUNE_AGENT',
      actorUserId: ctx.userId,
      records: [
        {
          serial_number: 'SN-APP-01',
          os_name: 'Ubuntu',
          os_version: '22.04',
          ram_gb: 32,
          mdm_enrolled: true,
          installed_software: [
            { software_name: 'AutoCAD Mechanical', publisher: 'Autodesk', version: '2026' },
            { software_name: 'Shadow VPN Tool', publisher: 'Unknown', version: '1.0' },
          ],
        },
        {
          asset_id: dbSrv,
          os_name: 'Ubuntu',
          os_version: '22.04',
          ram_gb: 64,
          mdm_enrolled: true,
          installed_software: [{ software_name: 'AutoCAD Mechanical', publisher: 'Autodesk' }],
        },
        {
          asset_id: hostSrv,
          os_name: 'ESXi',
          os_version: '8.0',
          ram_gb: 128,
          mdm_enrolled: true,
          installed_software: [{ software_name: 'AutoCAD Mechanical', publisher: 'Autodesk' }],
        },
        // Cross-tenant asset must NOT match in CompA
        { asset_id: compBAsset, os_name: 'Windows 11' },
      ],
    });
    assert.equal(run1.matched_count, 3);
    assert.equal(run1.unmatched_count, 1, 'Cross-tenant asset must remain unmatched');
    assert.equal(run1.drifted_count, 0, 'Initial baseline snapshot has no prior drift');
    assert.equal(run1.software_detected_count, 4);

    // Second discovery sync introduces RAM drift + MDM unenrolled on appSrv
    const run2 = await ingestHardwareDiscoveryBatch(ctx.provider, {
      companyId: ctx.compA,
      sourceSystem: 'INTUNE_AGENT',
      actorUserId: ctx.userId,
      records: [
        {
          asset_id: appSrv,
          os_name: 'Ubuntu',
          os_version: '24.04',
          ram_gb: 16,
          mdm_enrolled: false,
        },
      ],
    });
    assert.equal(run2.drifted_count, 1, 'OS/RAM/MDM change must trigger drift');
    assert.equal(run2.matched_assets[0].compliance_status, 'NON_COMPLIANT');
    const discHistory = await listDiscoveryRuns(ctx.provider, ctx.compA);
    assert.equal(discHistory.runs.length, 2);
    assert.equal(discHistory.recent_drifts.length, 1);

    // 2. CMDB Relationships + Self-Link, Cross-Tenant & Circular Dependency Prevention
    const rel1 = await createCmdbRelationship(ctx.provider, {
      companyId: ctx.compA,
      sourceAssetId: appSrv,
      targetAssetId: dbSrv,
      relationshipType: 'DEPENDS_ON',
      criticality: 'CRITICAL',
      actorUserId: ctx.userId,
    });
    await createCmdbRelationship(ctx.provider, {
      companyId: ctx.compA,
      sourceAssetId: dbSrv,
      targetAssetId: hostSrv,
      relationshipType: 'HOSTED_ON',
      criticality: 'CRITICAL',
      actorUserId: ctx.userId,
    });

    // Reject self-link
    await assert.rejects(
      () =>
        createCmdbRelationship(ctx.provider, {
          companyId: ctx.compA,
          sourceAssetId: appSrv,
          targetAssetId: appSrv,
          relationshipType: 'DEPENDS_ON',
          actorUserId: ctx.userId,
        }),
      /identical/i
    );
    // Reject cross-tenant link
    await assert.rejects(
      () =>
        createCmdbRelationship(ctx.provider, {
          companyId: ctx.compA,
          sourceAssetId: appSrv,
          targetAssetId: compBAsset,
          relationshipType: 'CONNECTS_TO',
          actorUserId: ctx.userId,
        }),
      /selected company/i
    );
    // Reject 3-node directional cycle (hostSrv -> appSrv closes cycle appSrv -> dbSrv -> hostSrv -> appSrv)
    await assert.rejects(
      () =>
        createCmdbRelationship(ctx.provider, {
          companyId: ctx.compA,
          sourceAssetId: hostSrv,
          targetAssetId: appSrv,
          relationshipType: 'DEPENDS_ON',
          actorUserId: ctx.userId,
        }),
      /Circular CMDB dependency/i
    );

    const activeRels = await listCmdbRelationships(ctx.provider, ctx.compA);
    assert.equal(activeRels.length, 2);
    await deactivateCmdbRelationship(ctx.provider, ctx.compA, rel1.id, ctx.userId);
    assert.equal((await listCmdbRelationships(ctx.provider, ctx.compA)).length, 1);

    // 3. SAM Compliance, Exact-BigInt True-Up & Automated Idle-Seat Reclamation
    // Seed 2 allocations: 1 idle for 60 days, 1 active today
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    const today = now.slice(0, 10);
    const idleAllocId = Number(
      await ctx.provider.executeInsert(
        `INSERT INTO itam_software_allocations (company_id, license_id, employee_id, assigned_at, last_used_at, status)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE')`,
        [ctx.compA, licId, ctx.empA1, sixtyDaysAgo, sixtyDaysAgo]
      )
    );
    await ctx.provider.executeInsert(
      `INSERT INTO itam_software_allocations (company_id, license_id, employee_id, assigned_at, last_used_at, status)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE')`,
      [ctx.compA, licId, ctx.empA2, today, today]
    );

    await upsertSamReclamationPolicy(ctx.provider, {
      companyId: ctx.compA,
      policyName: 'Default 45-Day Idle Policy',
      inactivityDaysThreshold: 45,
      actorUserId: ctx.userId,
    });

    const scan = await runIdleLicenseReclamationScan(ctx.provider, {
      companyId: ctx.compA,
      actorUserId: ctx.userId,
    });
    assert.equal(scan.newly_flagged_count, 1);
    assert.equal(scan.candidate_count, 1);
    assert.equal(scan.projected_savings_exact, '1499.95');

    // 3 discovered installs vs 2 seats -> shortfall 1 seat -> exact true-up 1499.95
    const samSummary = await computeSamComplianceSummary(ctx.provider, ctx.compA);
    assert.equal(samSummary.summary.under_licensed_count, 1);
    assert.equal(samSummary.summary.total_entitlement_spend_exact, '2999.90');
    assert.equal(samSummary.summary.total_true_up_exposure_exact, '1499.95');
    assert.equal(samSummary.summary.total_reclaimable_savings_exact, '1499.95');
    assert.equal(samSummary.summary.unauthorized_software_titles, 1);
    assert.equal(samSummary.licenses[0].masked_license_key, '****-****-7721');

    // Execute batch reclamation for the idle seat
    const batchOut = await executeBatchLicenseReclamation(ctx.provider, {
      companyId: ctx.compA,
      allocationIds: [idleAllocId],
      reason: 'Unused for 60 days',
      actorUserId: ctx.userId,
    });
    assert.equal(batchOut.reclaimed_count, 1);
    assert.equal(batchOut.recovered_savings_exact, '1499.95');

    const licAfter = await ctx.provider.queryOne<{ allocated_seats: number }>(
      `SELECT allocated_seats FROM itam_software_licenses WHERE id = ?`,
      [licId]
    );
    assert.equal(Number(licAfter?.allocated_seats), 1);

    // 4. Incident SLA Calculation & RBAC Route Registry Coverage
    const p1Due = computeIncidentSlaDueAt('P1', '2026-12-07T08:00:00.000Z');
    assert.equal(p1Due, '2026-12-07T12:00:00.000Z');

    assertRouteRuleMatched('GET', '/itam/discovery/runs');
    assertRouteRuleMatched('POST', '/itam/discovery/ingest');
    assertRouteRuleMatched('GET', '/itam/cmdb/relationships');
    assertRouteRuleMatched('POST', '/itam/cmdb/relationships');
    assertRouteRuleMatched('DELETE', '/itam/cmdb/relationships/12');
    assertRouteRuleMatched('GET', '/itam/sam/compliance');
    assertRouteRuleMatched('GET', '/itam/sam/policies');
    assertRouteRuleMatched('POST', '/itam/sam/policies');
    assertRouteRuleMatched('POST', '/itam/sam/reclamation-scan');
    assertRouteRuleMatched('POST', '/itam/sam/reclaim-batch');
  } finally {
    ctx.cleanup();
  }
});

test('Wave 6E — EAM PM Plans, Meter Rollover & Triggers, WO Lifecycle, Spare-Parts Ledger, Reliability & Recall Campaigns', async () => {
  const ctx = await createIsolatedBatch3Db();
  try {
    const now = new Date().toISOString();

    const insertEamAsset = async (
      companyId: number,
      siteId: number,
      num: string,
      name: string,
      mfr: string,
      model: string
    ) => {
      const id = Number(
        await ctx.provider.executeInsert(
          `INSERT INTO assets (company_id, site_id, category_id, asset_number, name, manufacturer, model, asset_domain, status, acquisition_date, acquisition_cost, currency_code, created_by_user_id, updated_by_user_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'EAM', 'IN_USE', '2024-04-01', '850000.00', 'INR', ?, ?, ?, ?)`,
          [companyId, siteId, ctx.catEam, num, name, mfr, model, ctx.userId, ctx.userId, now, now]
        )
      );
      await ctx.provider.execute(
        `INSERT INTO eam_asset_profiles (asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit, pm_frequency_days, updated_at)
         VALUES (?, 'MACHINERY', 'CRITICAL', 'HOURS', 1000, 'hrs', 90, ?)`,
        [id, now]
      );
      return id;
    };

    const cnc1 = await insertEamAsset(ctx.compA, ctx.siteA, 'EAM-A-001', 'CNC Press 01', 'Siemens', 'SINUMERIK-840D');
    const cnc2 = await insertEamAsset(ctx.compA, ctx.siteA, 'EAM-A-002', 'CNC Press 02', 'Siemens', 'SINUMERIK-840D');

    // Spare parts in CompA and CompB
    const partA = Number(
      await ctx.provider.executeInsert(
        `INSERT INTO eam_spare_parts (company_id, part_number, name, compatible_eam_class, quantity_on_hand, reorder_point, unit_cost, unit_of_measure, updated_at)
         VALUES (?, 'SP-A-01', 'Hydraulic Seal Kit', 'MACHINERY', 6, 4, 2450.55, 'SET', ?)`,
        [ctx.compA, now]
      )
    );
    const partB = Number(
      await ctx.provider.executeInsert(
        `INSERT INTO eam_spare_parts (company_id, part_number, name, compatible_eam_class, quantity_on_hand, reorder_point, unit_cost, unit_of_measure, updated_at)
         VALUES (?, 'SP-B-01', 'Tenant B Bearing', 'MACHINERY', 10, 2, 500.00, 'PCS', ?)`,
        [ctx.compB, now]
      )
    );

    // 1. Create TIME_BASED and METER_BASED PM schedules
    await createPmSchedule(ctx.provider, {
      companyId: ctx.compA,
      assetId: cnc1,
      title: 'Quarterly Hydraulic Inspection',
      woType: 'PREVENTIVE',
      triggerType: 'TIME_BASED',
      frequencyDays: 90,
      nextDueDate: '2026-12-01',
      leadTimeDays: 7,
      priority: 'HIGH',
      checklist: ['Check hydraulic pressure', 'Inspect relief valves'],
      actorUserId: ctx.userId,
    });

    await createPmSchedule(ctx.provider, {
      companyId: ctx.compA,
      assetId: cnc1,
      title: '500-Hour Spindle Overhaul',
      woType: 'PREVENTIVE',
      triggerType: 'METER_BASED',
      meterInterval: 500,
      nextDueMeter: 1500,
      priority: 'HIGH',
      checklist: ['Measure spindle runout'],
      actorUserId: ctx.userId,
    });

    const schedules = await listPmSchedules(ctx.provider, ctx.compA);
    assert.equal(schedules.length, 2);

    // Generate due PM work orders (time-based schedule is due; second run suppresses duplicate)
    const gen1 = await generateDuePmWorkOrders(ctx.provider, {
      companyId: ctx.compA,
      asOfDate: '2026-12-05',
      actorUserId: ctx.userId,
    });
    assert.equal(gen1.generated_count, 1);
    const pmWoId = gen1.generated_work_orders[0].work_order_id;

    const gen2 = await generateDuePmWorkOrders(ctx.provider, {
      companyId: ctx.compA,
      asOfDate: '2026-12-05',
      actorUserId: ctx.userId,
    });
    assert.equal(gen2.generated_count, 0, 'Duplicate open PM WO must be suppressed');
    assert.equal(gen2.suppressed_duplicate_count, 1);

    // Verify seeded checklist tasks + task addition/completion
    const initialTasks = await listWorkOrderTasks(ctx.provider, ctx.compA, pmWoId);
    assert.equal(initialTasks.length, 2);
    const addedTask = await addWorkOrderTask(ctx.provider, ctx.compA, pmWoId, 'Sign off safety permit');
    await updateWorkOrderTask(ctx.provider, {
      companyId: ctx.compA,
      workOrderId: pmWoId,
      taskId: Number((addedTask as any).id),
      isCompleted: true,
      actorUserId: ctx.userId,
    });

    // 2. Monotonic Meter Validation, Rollover & Automatic Meter-Threshold Trigger
    // Decreasing meter without rollover flag must be rejected
    await assert.rejects(
      () =>
        recordMeterReadingAndEvaluateTriggers(ctx.provider, {
          companyId: ctx.compA,
          assetId: cnc1,
          readingValue: 900,
          actorUserId: ctx.userId,
        }),
      /cannot be lower/i
    );

    // Reaching 1550 hrs triggers the 1500-hr METER_BASED PM schedule automatically
    const meterHigh = await recordMeterReadingAndEvaluateTriggers(ctx.provider, {
      companyId: ctx.compA,
      assetId: cnc1,
      readingValue: 1550,
      notes: 'Shift B log',
      actorUserId: ctx.userId,
    });
    assert.equal(meterHigh.delta_value, 550);
    assert.equal(meterHigh.triggered_work_orders.length, 1);

    // Explicit meter rollover after gauge replacement succeeds when notes reason is supplied
    const rollover = await recordMeterReadingAndEvaluateTriggers(ctx.provider, {
      companyId: ctx.compA,
      assetId: cnc1,
      readingValue: 12,
      isRollover: true,
      notes: 'Hour meter sensor replaced under calibration ticket',
      actorUserId: ctx.userId,
    });
    assert.equal(rollover.is_rollover, true);
    assert.equal(rollover.reading_value, 12);

    // 3. Atomic Spare-Parts Issue, Cross-Tenant Rejection, Return, Restock & Exact-BigInt Cost
    await assert.rejects(
      () =>
        issueSparePartToWorkOrder(ctx.provider, {
          companyId: ctx.compA,
          workOrderId: pmWoId,
          sparePartId: partB,
          quantity: 1,
          actorUserId: ctx.userId,
        }),
      /not found in this company/i
    );

    // Issue 3 units -> balance drops 6 -> 3 (triggers low-stock <= 4), parts_cost = 7351.65
    const issueRes = await issueSparePartToWorkOrder(ctx.provider, {
      companyId: ctx.compA,
      workOrderId: pmWoId,
      sparePartId: partA,
      quantity: 3,
      actorUserId: ctx.userId,
    });
    assert.equal(issueRes.balance_after, 3);
    assert.equal(issueRes.parts_cost_exact, '7351.65');

    // Return 1 unused unit -> balance 3 -> 4, parts_cost = 4901.10
    const returnRes = await returnSparePartFromWorkOrder(ctx.provider, {
      companyId: ctx.compA,
      workOrderId: pmWoId,
      sparePartId: partA,
      quantity: 1,
      reason: 'Unused seal returned',
      actorUserId: ctx.userId,
    });
    assert.equal(returnRes.balance_after, 4);
    assert.equal(returnRes.parts_cost_exact, '4901.10');

    // Restock 2 units -> balance 4 -> 6
    await recordSparePartRestock(ctx.provider, {
      companyId: ctx.compA,
      sparePartId: partA,
      quantityAdded: 2,
      referenceCode: 'PO-MRO-881',
      actorUserId: ctx.userId,
    });

    const movements = await listSparePartMovements(ctx.provider, ctx.compA, partA);
    assert.equal(movements.length, 3, 'Issue + Return + Restock must produce 3 movement ledger entries');

    // 4. Work-Order State Machine, Downtime & Exact Total Cost + Reliability KPIs
    await transitionWorkOrderLifecycle(ctx.provider, {
      workOrderId: pmWoId,
      companyId: ctx.compA,
      status: 'IN_PROGRESS',
      actorUserId: ctx.userId,
    });
    const completedWo: any = await transitionWorkOrderLifecycle(ctx.provider, {
      workOrderId: pmWoId,
      companyId: ctx.compA,
      status: 'COMPLETED',
      actualHours: 3.5,
      downtimeHours: 2.0,
      laborCost: 1500.45,
      completionNotes: 'Hydraulics serviced and pressure verified',
      actorUserId: ctx.userId,
    });
    // 4901.10 parts + 1500.45 labor = 6401.55 exact
    assert.equal(Number(completedWo.total_cost), 6401.55);

    await transitionWorkOrderLifecycle(ctx.provider, {
      workOrderId: pmWoId,
      companyId: ctx.compA,
      status: 'CLOSED',
      actorUserId: ctx.userId,
    });
    // Reject reopening a CLOSED work order
    await assert.rejects(
      () =>
        transitionWorkOrderLifecycle(ctx.provider, {
          workOrderId: pmWoId,
          companyId: ctx.compA,
          status: 'OPEN',
          actorUserId: ctx.userId,
        }),
      /Invalid work order transition/i
    );

    // Seed 1 completed corrective WO to verify MTBF & MTTR
    const corrWoId = Number(
      await ctx.provider.executeInsert(
        `INSERT INTO eam_work_orders
         (company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, actual_hours, downtime_hours, labor_cost, parts_cost, total_cost, summary, created_by_user_id, created_at, updated_at)
         VALUES (?, 'WO-CORR-01', ?, 'CORRECTIVE', 'EMERGENCY', 'OPEN', '2026-12-06', 0, 0, 0, 0, 0, 'Servo fault', ?, ?, ?)`,
        [ctx.compA, cnc2, ctx.userId, now, now]
      )
    );
    await transitionWorkOrderLifecycle(ctx.provider, {
      workOrderId: corrWoId,
      companyId: ctx.compA,
      status: 'COMPLETED',
      actualHours: 4,
      downtimeHours: 4,
      laborCost: 2000.0,
      failureCode: 'SERVO_OVERTEMP',
      rootCause: 'Cooling fan obstructed',
      actorUserId: ctx.userId,
    });

    const metrics = await computeEamReliabilityMetrics(ctx.provider, ctx.compA);
    assert.equal(metrics.corrective_failures, 1);
    assert.equal(metrics.mttr_hours, 4);
    assert.equal(metrics.total_downtime_hours, 6);
    assert.equal(metrics.total_maintenance_spend_exact, '8401.55');
    assert.ok(metrics.mtbf_hours > 0);

    // 5. Manufacturer Recall Campaign Idempotency & RMA Asset Status Sync
    const camp1 = await initiateRecallCampaign(ctx.provider, {
      companyId: ctx.compA,
      recallReference: 'SIEMENS-SB-2026-09',
      manufacturer: 'Siemens',
      model: 'SINUMERIK-840D',
      issueSummary: 'Firmware safety relay patch required',
      actorUserId: ctx.userId,
    });
    assert.equal(camp1.matched_assets_count, 2);
    assert.equal(camp1.created_count, 2);

    const camp2 = await initiateRecallCampaign(ctx.provider, {
      companyId: ctx.compA,
      recallReference: 'SIEMENS-SB-2026-09',
      manufacturer: 'Siemens',
      model: 'SINUMERIK-840D',
      issueSummary: 'Firmware safety relay patch required',
      actorUserId: ctx.userId,
    });
    assert.equal(camp2.created_count, 0, 'Re-running recall campaign must skip already tracked assets');
    assert.equal(camp2.skipped_existing_count, 2);

    // Verify RMA asset status sync
    await ctx.provider.withTransaction(async (tx) => {
      await syncAssetStatusForRmaTx(tx, cnc1, 'SHIPPED_TO_VENDOR', ctx.userId);
    });
    const inRepairRow = await ctx.provider.queryOne<{ status: string }>(
      `SELECT status FROM assets WHERE id = ?`,
      [cnc1]
    );
    assert.equal(inRepairRow?.status, 'IN_REPAIR');

    await ctx.provider.withTransaction(async (tx) => {
      await syncAssetStatusForRmaTx(tx, cnc1, 'CLOSED', ctx.userId);
    });
    const restoredRow = await ctx.provider.queryOne<{ status: string }>(
      `SELECT status FROM assets WHERE id = ?`,
      [cnc1]
    );
    assert.equal(restoredRow?.status, 'IN_STOCK');

    // 6. Verify RBAC Route Registry Coverage for Wave 6E
    assertRouteRuleMatched('GET', '/eam/pm-schedules');
    assertRouteRuleMatched('POST', '/eam/pm-schedules');
    assertRouteRuleMatched('POST', '/eam/pm-schedules/generate-due');
    assertRouteRuleMatched('GET', '/eam/work-orders/5/tasks');
    assertRouteRuleMatched('POST', '/eam/work-orders/5/tasks');
    assertRouteRuleMatched('PUT', '/eam/work-orders/5/tasks/9');
    assertRouteRuleMatched('POST', '/eam/work-orders/5/return-part');
    assertRouteRuleMatched('GET', '/eam/spare-parts/movements');
    assertRouteRuleMatched('GET', '/eam/reliability-metrics');
    assertRouteRuleMatched('POST', '/eam/rma-recalls/campaign');
  } finally {
    ctx.cleanup();
  }
});
