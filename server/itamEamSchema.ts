/**
 * ServiceNow-Inspired Unified Platform Schema & Additive Migrations
 * Extends InAsset's central `assets` Base Asset table with Shared Platform tables
 * (Stockrooms, Contracts, Procurement) and specialized ITAM (HAM/SAM) + EAM tables.
 */

import { db } from './db.ts';

export function initItamEamSchema() {
  const now = new Date().toISOString();

  // 1. Shared Common Platform Tables (Stockrooms, Contracts, Procurement Requests)
  db.exec(`
    CREATE TABLE IF NOT EXISTS stockrooms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      site_id INTEGER NOT NULL REFERENCES sites(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      stockroom_type TEXT NOT NULL DEFAULT 'IT_STOCKROOM' CHECK (stockroom_type IN ('IT_STOCKROOM','EAM_PARTS_STORE','CENTRAL_DEPOT')),
      manager_employee_id INTEGER REFERENCES employees(id),
      capacity INTEGER NOT NULL DEFAULT 100,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, code)
    );

    CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      contract_number TEXT NOT NULL,
      title TEXT NOT NULL,
      contract_type TEXT NOT NULL CHECK (contract_type IN ('AMC','WAN_LINK','CLOUD_IAAS','LEASE','SOFTWARE_EA','WARRANTY','SLA')),
      domain_scope TEXT NOT NULL DEFAULT 'SHARED' CHECK (domain_scope IN ('ITAM','EAM','SHARED')),
      vendor_id INTEGER REFERENCES vendors(id),
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      billing_cycle TEXT NOT NULL DEFAULT 'ANNUAL' CHECK (billing_cycle IN ('MONTHLY','QUARTERLY','ANNUAL','ONE_TIME')),
      recurring_cost REAL NOT NULL DEFAULT 0,
      annual_value REAL NOT NULL DEFAULT 0,
      notice_period_days INTEGER NOT NULL DEFAULT 30,
      currency_code TEXT NOT NULL DEFAULT 'INR',
      auto_renew INTEGER NOT NULL DEFAULT 0 CHECK (auto_renew IN (0,1)),
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRING_SOON','EXPIRED','TERMINATED')),
      site_id INTEGER REFERENCES sites(id),
      location_number TEXT,
      department_id INTEGER REFERENCES departments(id),
      provider_name TEXT,
      bandwidth TEXT,
      account_reference TEXT,
      link_role TEXT CHECK (link_role IS NULL OR link_role IN ('PRIMARY','BACKUP')),
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, contract_number)
    );

    CREATE TABLE IF NOT EXISTS contract_renewals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
      previous_start_date TEXT,
      previous_end_date TEXT NOT NULL,
      new_start_date TEXT NOT NULL,
      new_end_date TEXT NOT NULL,
      previous_recurring_cost REAL NOT NULL DEFAULT 0,
      new_recurring_cost REAL NOT NULL DEFAULT 0,
      previous_annual_value REAL NOT NULL DEFAULT 0,
      new_annual_value REAL NOT NULL DEFAULT 0,
      escalation_pct REAL NOT NULL DEFAULT 0,
      po_number TEXT,
      notes TEXT,
      renewed_by_user_id INTEGER REFERENCES users(id),
      renewed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS procurement_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      request_number TEXT NOT NULL,
      asset_domain TEXT NOT NULL CHECK (asset_domain IN ('ITAM','EAM')),
      item_type TEXT NOT NULL CHECK (item_type IN ('HARDWARE','SOFTWARE','EAM_ASSET','SPARE_PART')),
      title TEXT NOT NULL,
      category_id INTEGER REFERENCES asset_categories(id),
      vendor_id INTEGER REFERENCES vendors(id),
      target_stockroom_id INTEGER REFERENCES stockrooms(id),
      requested_by_user_id INTEGER REFERENCES users(id),
      approved_by_user_id INTEGER REFERENCES users(id),
      quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
      estimated_unit_cost REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      justification TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','ORDERED','RECEIVED','REJECTED')),
      po_number TEXT,
      needed_by_date TEXT,
      received_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, request_number)
    );
  `);

  // 1b. Safe migration for pre-existing contracts tables lacking WAN_LINK / CLOUD_IAAS CHECK constraint or Phase 1 commercial columns
  try {
    const tbl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'contracts'").get() as { sql?: string } | undefined;
    if (tbl?.sql && !tbl.sql.includes("'WAN_LINK'")) {
      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(`
          CREATE TABLE contracts_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id),
            contract_number TEXT NOT NULL,
            title TEXT NOT NULL,
            contract_type TEXT NOT NULL CHECK (contract_type IN ('AMC','WAN_LINK','CLOUD_IAAS','LEASE','SOFTWARE_EA','WARRANTY','SLA')),
            domain_scope TEXT NOT NULL DEFAULT 'SHARED' CHECK (domain_scope IN ('ITAM','EAM','SHARED')),
            vendor_id INTEGER REFERENCES vendors(id),
            start_date TEXT NOT NULL,
            end_date TEXT NOT NULL,
            billing_cycle TEXT NOT NULL DEFAULT 'ANNUAL' CHECK (billing_cycle IN ('MONTHLY','QUARTERLY','ANNUAL','ONE_TIME')),
            recurring_cost REAL NOT NULL DEFAULT 0,
            annual_value REAL NOT NULL DEFAULT 0,
            notice_period_days INTEGER NOT NULL DEFAULT 30,
            currency_code TEXT NOT NULL DEFAULT 'INR',
            auto_renew INTEGER NOT NULL DEFAULT 0 CHECK (auto_renew IN (0,1)),
            status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRING_SOON','EXPIRED','TERMINATED')),
            site_id INTEGER REFERENCES sites(id),
            location_number TEXT,
            department_id INTEGER REFERENCES departments(id),
            provider_name TEXT,
            bandwidth TEXT,
            account_reference TEXT,
            link_role TEXT CHECK (link_role IS NULL OR link_role IN ('PRIMARY','BACKUP')),
            notes TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(company_id, contract_number)
          );

          INSERT INTO contracts_v2 (
            id, company_id, contract_number, title, contract_type, domain_scope, vendor_id,
            start_date, end_date, billing_cycle, recurring_cost, annual_value, notice_period_days,
            currency_code, auto_renew, status, notes, created_at, updated_at
          )
          SELECT
            id, company_id, contract_number, title, contract_type, domain_scope, vendor_id,
            start_date, end_date, 'ANNUAL', annual_value, annual_value, 30,
            currency_code, auto_renew, status, notes, created_at, updated_at
          FROM contracts;

          DROP TABLE contracts;
          ALTER TABLE contracts_v2 RENAME TO contracts;
        `);
        db.exec('COMMIT;');
      } catch (migErr) {
        db.exec('ROLLBACK;');
        throw migErr;
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  } catch (err) {
    console.error('Contracts v2 migration warning:', err);
  }

  // Additive column guards for contracts table
  try { db.exec("ALTER TABLE contracts ADD COLUMN billing_cycle TEXT NOT NULL DEFAULT 'ANNUAL';"); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN recurring_cost REAL NOT NULL DEFAULT 0;'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN notice_period_days INTEGER NOT NULL DEFAULT 30;'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN site_id INTEGER REFERENCES sites(id);'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN location_number TEXT;'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN department_id INTEGER REFERENCES departments(id);'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN provider_name TEXT;'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN bandwidth TEXT;'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN account_reference TEXT;'); } catch {}
  try { db.exec('ALTER TABLE contracts ADD COLUMN link_role TEXT;'); } catch {}
  try { db.exec("UPDATE contracts SET recurring_cost = annual_value WHERE recurring_cost = 0 AND annual_value > 0;"); } catch {}

  // 2. Additive Base Asset Columns (Unified Single Source of Truth)
  try { db.exec("ALTER TABLE assets ADD COLUMN asset_domain TEXT NOT NULL DEFAULT 'ITAM';"); } catch {}
  try { db.exec("ALTER TABLE assets ADD COLUMN asset_sub_type TEXT NOT NULL DEFAULT 'HARDWARE';"); } catch {}
  try { db.exec('ALTER TABLE assets ADD COLUMN parent_asset_id INTEGER REFERENCES assets(id);'); } catch {}
  try { db.exec('ALTER TABLE assets ADD COLUMN stockroom_id INTEGER REFERENCES stockrooms(id);'); } catch {}
  try { db.exec('ALTER TABLE assets ADD COLUMN contract_id INTEGER REFERENCES contracts(id);'); } catch {}

  // 3. Module A: ITAM Extension Tables (HAM & SAM)
  db.exec(`
    CREATE TABLE IF NOT EXISTS itam_hardware_profiles (
      asset_id INTEGER PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
      os_name TEXT,
      os_version TEXT,
      firmware_version TEXT,
      ip_address TEXT,
      mac_address TEXT,
      cpu_spec TEXT,
      ram_gb INTEGER,
      storage_gb INTEGER,
      mdm_enrolled INTEGER NOT NULL DEFAULT 1 CHECK (mdm_enrolled IN (0,1)),
      compliance_status TEXT NOT NULL DEFAULT 'COMPLIANT' CHECK (compliance_status IN ('COMPLIANT','DRIFT','NON_COMPLIANT','UNKNOWN')),
      last_discovery_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS itam_software_licenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_id INTEGER REFERENCES assets(id),
      software_name TEXT NOT NULL,
      publisher TEXT NOT NULL,
      version TEXT,
      license_type TEXT NOT NULL DEFAULT 'PER_SEAT' CHECK (license_type IN ('PER_SEAT','CONCURRENT','SUBSCRIPTION','SITE')),
      license_key TEXT,
      total_seats INTEGER NOT NULL DEFAULT 1 CHECK (total_seats >= 0),
      allocated_seats INTEGER NOT NULL DEFAULT 0 CHECK (allocated_seats >= 0),
      unit_cost REAL NOT NULL DEFAULT 0,
      renewal_date TEXT,
      vendor_id INTEGER REFERENCES vendors(id),
      contract_id INTEGER REFERENCES contracts(id),
      compliance_status TEXT NOT NULL DEFAULT 'COMPLIANT' CHECK (compliance_status IN ('COMPLIANT','OVER_ALLOCATED','EXPIRING_SOON','EXPIRED')),
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS itam_software_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      license_id INTEGER NOT NULL REFERENCES itam_software_licenses(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      hardware_asset_id INTEGER REFERENCES assets(id),
      assigned_at TEXT NOT NULL,
      last_used_at TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RECLAIM_CANDIDATE','RECLAIMED')),
      reclaimed_at TEXT,
      reclaim_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS itam_lifecycle_workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      workflow_number TEXT NOT NULL,
      workflow_type TEXT NOT NULL CHECK (workflow_type IN ('ONBOARDING','OFFBOARDING')),
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      department_id INTEGER REFERENCES departments(id),
      target_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','COMPLETED','CANCELLED')),
      hardware_asset_ids_json TEXT,
      license_ids_json TEXT,
      checklist_json TEXT,
      assigned_to_user_id INTEGER REFERENCES users(id),
      completed_at TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, workflow_number)
    );

    CREATE TABLE IF NOT EXISTS itam_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      ticket_number TEXT NOT NULL,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      reported_by_employee_id INTEGER REFERENCES employees(id),
      assigned_to_user_id INTEGER REFERENCES users(id),
      category TEXT NOT NULL DEFAULT 'HARDWARE_FAULT' CHECK (category IN ('HARDWARE_FAULT','SOFTWARE_ISSUE','NETWORK','SECURITY','ACCESS')),
      priority TEXT NOT NULL DEFAULT 'P3' CHECK (priority IN ('P1','P2','P3','P4')),
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED','CLOSED')),
      title TEXT NOT NULL,
      description TEXT,
      resolution_notes TEXT,
      opened_at TEXT NOT NULL,
      resolved_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, ticket_number)
    );
  `);

  // 4. Module B: EAM Extension Tables (Non-IT Physical Assets)
  db.exec(`
    CREATE TABLE IF NOT EXISTS eam_asset_profiles (
      asset_id INTEGER PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
      eam_class TEXT NOT NULL DEFAULT 'MACHINERY' CHECK (eam_class IN ('BUILDING','FLOOR','HVAC','MACHINERY','VEHICLE','UTILITY','SAFETY_EQUIPMENT')),
      criticality TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (criticality IN ('CRITICAL','HIGH','MEDIUM','LOW')),
      meter_type TEXT NOT NULL DEFAULT 'HOURS' CHECK (meter_type IN ('HOURS','KILOMETERS','CYCLES','KWH','NONE')),
      current_meter_reading REAL NOT NULL DEFAULT 0,
      meter_unit TEXT DEFAULT 'hrs',
      pm_frequency_days INTEGER DEFAULT 90,
      pm_frequency_meter REAL,
      last_pm_date TEXT,
      next_pm_due_date TEXT,
      last_calibration_date TEXT,
      next_calibration_due_date TEXT,
      safety_inspection_due_date TEXT,
      safety_compliance_status TEXT NOT NULL DEFAULT 'CERTIFIED' CHECK (safety_compliance_status IN ('CERTIFIED','DUE_SOON','OVERDUE')),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS eam_meter_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      reading_value REAL NOT NULL,
      meter_unit TEXT NOT NULL DEFAULT 'hrs',
      recorded_at TEXT NOT NULL,
      recorded_by_user_id INTEGER REFERENCES users(id),
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS eam_spare_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      part_number TEXT NOT NULL,
      name TEXT NOT NULL,
      compatible_eam_class TEXT NOT NULL DEFAULT 'MACHINERY',
      stockroom_id INTEGER REFERENCES stockrooms(id),
      vendor_id INTEGER REFERENCES vendors(id),
      quantity_on_hand INTEGER NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
      reorder_point INTEGER NOT NULL DEFAULT 5 CHECK (reorder_point >= 0),
      unit_cost REAL NOT NULL DEFAULT 0,
      unit_of_measure TEXT NOT NULL DEFAULT 'PCS',
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, part_number)
    );

    CREATE TABLE IF NOT EXISTS eam_work_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      wo_number TEXT NOT NULL,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      wo_type TEXT NOT NULL DEFAULT 'PREVENTIVE' CHECK (wo_type IN ('PREVENTIVE','CORRECTIVE','CALIBRATION','SAFETY_INSPECTION')),
      priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('EMERGENCY','HIGH','MEDIUM','LOW')),
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DISPATCHED','IN_PROGRESS','ON_HOLD','COMPLETED','CLOSED')),
      scheduled_date TEXT NOT NULL,
      dispatched_at TEXT,
      completed_at TEXT,
      technician_employee_id INTEGER REFERENCES employees(id),
      technician_name TEXT,
      estimated_hours REAL DEFAULT 2,
      actual_hours REAL DEFAULT 0,
      labor_cost REAL DEFAULT 0,
      parts_cost REAL DEFAULT 0,
      summary TEXT NOT NULL,
      completion_notes TEXT,
      created_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, wo_number)
    );

    CREATE TABLE IF NOT EXISTS eam_work_order_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id INTEGER NOT NULL REFERENCES eam_work_orders(id) ON DELETE CASCADE,
      spare_part_id INTEGER NOT NULL REFERENCES eam_spare_parts(id),
      quantity_used INTEGER NOT NULL CHECK (quantity_used > 0),
      unit_cost_at_use REAL NOT NULL DEFAULT 0,
      deducted_at TEXT NOT NULL,
      deducted_by_user_id INTEGER REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS eam_rma_recalls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      rma_number TEXT NOT NULL,
      record_type TEXT NOT NULL DEFAULT 'RMA' CHECK (record_type IN ('RMA','MANUFACTURER_RECALL')),
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      vendor_id INTEGER REFERENCES vendors(id),
      recall_reference TEXT,
      issue_summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'INITIATED' CHECK (status IN ('INITIATED','SHIPPED_TO_VENDOR','IN_REPAIR','REPLACED','CLOSED')),
      replacement_serial TEXT,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, rma_number)
    );

    CREATE TABLE IF NOT EXISTS budget_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      fiscal_year TEXT NOT NULL,
      asset_domain TEXT NOT NULL CHECK (asset_domain IN ('ITAM','EAM')),
      department_id INTEGER REFERENCES departments(id),
      site_id INTEGER REFERENCES sites(id),
      capex_budget REAL NOT NULL DEFAULT 0,
      opex_budget REAL NOT NULL DEFAULT 0,
      notes TEXT,
      updated_by_user_id INTEGER REFERENCES users(id),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS budget_forecast_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      fiscal_year TEXT NOT NULL,
      asset_domain TEXT NOT NULL CHECK (asset_domain IN ('ITAM','EAM')),
      expense_type TEXT NOT NULL CHECK (expense_type IN ('CAPEX','OPEX')),
      category TEXT NOT NULL DEFAULT 'OTHER',
      title TEXT NOT NULL,
      description TEXT,
      department_id INTEGER REFERENCES departments(id),
      site_id INTEGER REFERENCES sites(id),
      vendor_id INTEGER REFERENCES vendors(id),
      billing_cycle TEXT NOT NULL DEFAULT 'ONE_TIME' CHECK (billing_cycle IN ('ONE_TIME','MONTHLY','QUARTERLY','ANNUAL')),
      planned_month TEXT NOT NULL,
      unit_cost REAL NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
      amount REAL NOT NULL DEFAULT 0,
      priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('CRITICAL','HIGH','MEDIUM','LOW')),
      approval_status TEXT NOT NULL DEFAULT 'PROPOSED' CHECK (approval_status IN ('DRAFT','PROPOSED','APPROVED','DEFERRED')),
      notes TEXT,
      created_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // 5. Application access is exclusively derived from Enterprise RBAC assignments (legacy app_access_json is deprecated and never mutated).

  seedItamEamData(now);

  // 6. Performance indexes for ITAM, EAM, Contracts, Stockrooms & Budget queries
  const itamEamIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_assets_domain ON assets(asset_domain, company_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_contract ON assets(contract_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_stockroom ON assets(stockroom_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_parent ON assets(parent_asset_id);',
    'CREATE INDEX IF NOT EXISTS idx_contracts_company_type ON contracts(company_id, contract_type, status);',
    'CREATE INDEX IF NOT EXISTS idx_contracts_end_date ON contracts(end_date, status);',
    'CREATE INDEX IF NOT EXISTS idx_stockrooms_company ON stockrooms(company_id, is_active);',
    'CREATE INDEX IF NOT EXISTS idx_itam_hw_asset ON itam_hardware_profiles(asset_id);',
    'CREATE INDEX IF NOT EXISTS idx_itam_sw_alloc_license ON itam_software_allocations(license_id, status);',
    'CREATE INDEX IF NOT EXISTS idx_itam_sw_alloc_emp ON itam_software_allocations(employee_id);',
    'CREATE INDEX IF NOT EXISTS idx_eam_wo_company_status ON eam_work_orders(company_id, status);',
    'CREATE INDEX IF NOT EXISTS idx_eam_wo_asset ON eam_work_orders(asset_id);',
    'CREATE INDEX IF NOT EXISTS idx_budget_targets_fy ON budget_targets(company_id, fiscal_year);',
    'CREATE INDEX IF NOT EXISTS idx_budget_items_fy ON budget_forecast_items(company_id, fiscal_year, asset_domain);',
  ];
  for (const stmt of itamEamIndexes) {
    try {
      db.exec(stmt);
    } catch {
      // Ignore if optional column/table does not exist
    }
  }
}

function seedItamEamData(now: string) {
  try {
    const company = db.prepare('SELECT id FROM companies ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;
    if (!company) return;
    const companyId = company.id;

    const sites = db.prepare('SELECT id, code FROM sites WHERE company_id = ? ORDER BY id ASC').all(companyId) as Array<{ id: number; code: string }>;
    const site1 = sites[0]?.id || 1;
    const site2 = sites[1]?.id || site1;
    const site3 = sites[2]?.id || site1;

    const employees = db.prepare('SELECT id, display_name FROM employees WHERE company_id = ? ORDER BY id ASC').all(companyId) as Array<{ id: number; display_name: string }>;
    const emp1 = employees[0]?.id || null;
    const emp2 = employees[1]?.id || emp1;
    const emp3 = employees[2]?.id || emp1;
    const emp4 = employees[3]?.id || emp2;

    const vendors = db.prepare('SELECT id, name FROM vendors ORDER BY id ASC').all() as Array<{ id: number; name: string }>;
    const vendor1 = vendors[0]?.id || null;
    const vendor2 = vendors[1]?.id || vendor1;

    const depts = db.prepare('SELECT id FROM departments WHERE company_id = ? ORDER BY id ASC').all(companyId) as Array<{ id: number }>;
    const dept1 = depts[0]?.id || null;
    const dept2 = depts[1]?.id || dept1;

    const adminUser = db.prepare("SELECT id FROM users WHERE role_code = 'Administrator' ORDER BY id ASC LIMIT 1").get() as { id: number } | undefined;
    const actorId = adminUser?.id || 1;

    // A. Seed EAM Asset Categories if missing
    const ensureCategory = (code: string, name: string, description: string): number => {
      const existing = db.prepare('SELECT id FROM asset_categories WHERE code = ?').get(code) as { id: number } | undefined;
      if (existing) return existing.id;
      const info = db
        .prepare('INSERT INTO asset_categories (code, name, description, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run(code, name, description, now, now);
      return Number(info.lastInsertRowid);
    };

    const catFacility = ensureCategory('EAM-FACILITY', 'Facilities & Buildings', 'Plant buildings, floors, and structural zones');
    const catHvac = ensureCategory('EAM-HVAC', 'HVAC & Utilities', 'Chillers, air handling units, compressors, and power generators');
    const catMachinery = ensureCategory('EAM-MACHINERY', 'Plant Machinery', 'CNC presses, assembly robots, and production tooling');
    const catVehicle = ensureCategory('EAM-VEHICLE', 'Fleet & Plant Vehicles', 'Forklifts, material handlers, and utility vehicles');
    const catSafety = ensureCategory('EAM-SAFETY', 'Safety & Calibration Equipment', 'Fire suppression, gas detectors, and precision gauges');

    // B. Seed Shared Stockrooms
    const stockroomCount = (db.prepare('SELECT COUNT(*) as c FROM stockrooms WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (stockroomCount === 0) {
      const insertStockroom = db.prepare(`
        INSERT INTO stockrooms (company_id, site_id, code, name, stockroom_type, manager_employee_id, capacity, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `);
      insertStockroom.run(companyId, site1, 'BLR-IT-STORE', 'Bangalore ITC — IT Hardware Stockroom', 'IT_STOCKROOM', emp1, 250, now, now);
      insertStockroom.run(companyId, site2, 'PUN-EAM-PARTS', 'Pune Plant 1 — MRO & Spare Parts Store', 'EAM_PARTS_STORE', emp2, 600, now, now);
      insertStockroom.run(companyId, site3, 'PUN-CENTRAL', 'Pune Plant 2 — Central Asset Depot', 'CENTRAL_DEPOT', emp3, 400, now, now);
    }

    const stockrooms = db.prepare('SELECT id, code FROM stockrooms WHERE company_id = ? ORDER BY id ASC').all(companyId) as Array<{ id: number; code: string }>;
    const itStockroomId = stockrooms.find((s) => s.code === 'BLR-IT-STORE')?.id || stockrooms[0]?.id || null;
    const eamStockroomId = stockrooms.find((s) => s.code === 'PUN-EAM-PARTS')?.id || stockrooms[0]?.id || null;

    // C. Seed Shared Vendor Contracts (Legacy core + Phase 1 WAN Links, Cloud IaaS, Master IT AMC & Leased IT Equipment)
    const ensureContract = (rec: {
      contract_number: string;
      title: string;
      contract_type: string;
      domain_scope: string;
      vendor_id: number | null;
      start_date: string;
      end_date: string;
      billing_cycle: string;
      recurring_cost: number;
      annual_value: number;
      notice_period_days: number;
      auto_renew: number;
      status: string;
      site_id?: number | null;
      location_number?: string | null;
      department_id?: number | null;
      provider_name?: string | null;
      bandwidth?: string | null;
      account_reference?: string | null;
      link_role?: string | null;
      notes?: string | null;
    }): number => {
      const existing = db
        .prepare('SELECT id FROM contracts WHERE company_id = ? AND contract_number = ?')
        .get(companyId, rec.contract_number) as { id: number } | undefined;
      if (existing) return existing.id;
      const info = db
        .prepare(`
          INSERT INTO contracts (
            company_id, contract_number, title, contract_type, domain_scope, vendor_id,
            start_date, end_date, billing_cycle, recurring_cost, annual_value, notice_period_days,
            currency_code, auto_renew, status, site_id, location_number, department_id,
            provider_name, bandwidth, account_reference, link_role, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          companyId,
          rec.contract_number,
          rec.title,
          rec.contract_type,
          rec.domain_scope,
          rec.vendor_id,
          rec.start_date,
          rec.end_date,
          rec.billing_cycle,
          rec.recurring_cost,
          rec.annual_value,
          rec.notice_period_days,
          rec.auto_renew,
          rec.status,
          rec.site_id ?? null,
          rec.location_number ?? null,
          rec.department_id ?? null,
          rec.provider_name ?? null,
          rec.bandwidth ?? null,
          rec.account_reference ?? null,
          rec.link_role ?? null,
          rec.notes ?? null,
          now,
          now
        );
      return Number(info.lastInsertRowid);
    };

    const msContractId = ensureContract({
      contract_number: 'CNT-2026-001',
      title: 'Microsoft 365 E3 Enterprise Agreement',
      contract_type: 'SOFTWARE_EA',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      billing_cycle: 'ANNUAL',
      recurring_cost: 1850000,
      annual_value: 1850000,
      notice_period_days: 45,
      auto_renew: 1,
      status: 'EXPIRING_SOON',
      site_id: site1,
      department_id: dept1,
      provider_name: 'Microsoft India',
      account_reference: 'EA-MS-774820',
      notes: 'Covers 120 productivity seats + Intune MDM',
    });

    ensureContract({
      contract_number: 'CNT-2026-002',
      title: 'Dell ProSupport Plus 4-Hour Hardware SLA',
      contract_type: 'SLA',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2025-04-01',
      end_date: '2028-03-31',
      billing_cycle: 'ANNUAL',
      recurring_cost: 640000,
      annual_value: 640000,
      notice_period_days: 30,
      auto_renew: 1,
      status: 'ACTIVE',
      site_id: site1,
      provider_name: 'Dell Technologies',
      notes: 'On-site next-business-day replacement for Latitude & PowerEdge fleet',
    });

    const hvacContractId = ensureContract({
      contract_number: 'CNT-2026-003',
      title: 'Carrier Industrial Chiller & HVAC Comprehensive AMC',
      contract_type: 'AMC',
      domain_scope: 'EAM',
      vendor_id: vendor2,
      start_date: '2026-04-01',
      end_date: '2027-03-31',
      billing_cycle: 'QUARTERLY',
      recurring_cost: 230000,
      annual_value: 920000,
      notice_period_days: 45,
      auto_renew: 1,
      status: 'ACTIVE',
      site_id: site2,
      notes: 'Quarterly preventive maintenance + emergency compressor coverage for Pune Plants',
    });

    ensureContract({
      contract_number: 'CNT-2026-004',
      title: 'Hydraulic Press & Calibration Compliance Contract',
      contract_type: 'AMC',
      domain_scope: 'EAM',
      vendor_id: vendor2,
      start_date: '2025-11-01',
      end_date: '2026-11-30',
      billing_cycle: 'ANNUAL',
      recurring_cost: 510000,
      annual_value: 510000,
      notice_period_days: 30,
      auto_renew: 0,
      status: 'EXPIRING_SOON',
      site_id: site2,
      notes: 'ISO-9001 pressure gauge calibration and safety interlock certification',
    });

    // Phase 1 Basic Commercial ISP / WAN Links (no technical network engineering fields)
    ensureContract({
      contract_number: 'CNT-WAN-001',
      title: 'Bangalore ITC Primary Internet Leased Line (1 Gbps)',
      contract_type: 'WAN_LINK',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      billing_cycle: 'MONTHLY',
      recurring_cost: 48000,
      annual_value: 576000,
      notice_period_days: 30,
      auto_renew: 1,
      status: 'EXPIRING_SOON',
      site_id: site1,
      location_number: 'LOC-BLR-001',
      department_id: dept1,
      provider_name: 'Bharti Airtel Business',
      bandwidth: '1 Gbps',
      account_reference: 'AIR-CIR-884210',
      link_role: 'PRIMARY',
      notes: 'Primary corporate WAN/ISP commercial circuit for Bangalore ITC',
    });

    ensureContract({
      contract_number: 'CNT-WAN-002',
      title: 'Bangalore ITC Secondary Fiber Backup Link (500 Mbps)',
      contract_type: 'WAN_LINK',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-03-01',
      end_date: '2027-02-28',
      billing_cycle: 'MONTHLY',
      recurring_cost: 26500,
      annual_value: 318000,
      notice_period_days: 45,
      auto_renew: 1,
      status: 'ACTIVE',
      site_id: site1,
      location_number: 'LOC-BLR-001',
      department_id: dept1,
      provider_name: 'Tata Tele Business Services',
      bandwidth: '500 Mbps',
      account_reference: 'TTBS-ILL-551904',
      link_role: 'BACKUP',
      notes: 'Commercial failover ISP link for Bangalore ITC',
    });

    // Phase 1 Cloud Infrastructure (IaaS / PaaS) — Separate from user-based SaaS in SAM
    ensureContract({
      contract_number: 'CNT-CLD-001',
      title: 'AWS Production & ERP Infrastructure Account',
      contract_type: 'CLOUD_IAAS',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      billing_cycle: 'MONTHLY',
      recurring_cost: 185000,
      annual_value: 2220000,
      notice_period_days: 30,
      auto_renew: 1,
      status: 'EXPIRING_SOON',
      department_id: dept1,
      provider_name: 'Amazon Web Services (AWS)',
      account_reference: 'AWS-7492-1104-8821',
      notes: 'Monthly usage-based IaaS/PaaS budget cap for ERP & Core Apps',
    });

    ensureContract({
      contract_number: 'CNT-CLD-002',
      title: 'Microsoft Azure Analytics & DR Hosting',
      contract_type: 'CLOUD_IAAS',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-04-01',
      end_date: '2027-03-31',
      billing_cycle: 'MONTHLY',
      recurring_cost: 95000,
      annual_value: 1140000,
      notice_period_days: 30,
      auto_renew: 1,
      status: 'ACTIVE',
      department_id: dept2,
      provider_name: 'Microsoft Azure',
      account_reference: 'AZ-SUB-9921-PROD',
      notes: 'Monthly cloud budget cap for BI pipelines and cold DR snapshots',
    });

    // Phase 1 Master IT Hardware AMC (Multi-asset coverage, prevents double-counting)
    const itMasterAmcId = ensureContract({
      contract_number: 'CNT-AMC-IT-001',
      title: 'IT Server & Core Hardware Fleet Master AMC',
      contract_type: 'AMC',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-04-01',
      end_date: '2027-03-31',
      billing_cycle: 'QUARTERLY',
      recurring_cost: 115000,
      annual_value: 460000,
      notice_period_days: 45,
      auto_renew: 1,
      status: 'ACTIVE',
      site_id: site1,
      department_id: dept1,
      provider_name: 'Wipro Enterprise IT Support',
      account_reference: 'AMC-WIP-2026-88',
      notes: 'Master AMC covering corporate servers & critical workstations (authoritative OpEx source)',
    });

    // Phase 1 Rented / Leased IT Equipment Contract (Printers, Desktops, Laptops)
    const itLeaseId = ensureContract({
      contract_number: 'CNT-LSE-IT-001',
      title: 'HP Enterprise Managed Print & Flex Laptop Rental Pool',
      contract_type: 'LEASE',
      domain_scope: 'ITAM',
      vendor_id: vendor1,
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      billing_cycle: 'MONTHLY',
      recurring_cost: 64000,
      annual_value: 768000,
      notice_period_days: 60,
      auto_renew: 0,
      status: 'EXPIRING_SOON',
      site_id: site1,
      location_number: 'LOC-BLR-001',
      department_id: dept1,
      provider_name: 'HP Financial Services India',
      account_reference: 'HPFS-RENT-2026-77',
      notes: 'Rented multifunction printers and contractor flex laptops — 60-day return notice required',
    });

    // Link a few existing unlinked IT assets to Master AMC & Lease contract idempotently
    try {
      const amcLinkedCount = (db.prepare('SELECT COUNT(*) as c FROM assets WHERE contract_id = ?').get(itMasterAmcId) as { c: number }).c;
      if (amcLinkedCount === 0) {
        const unlinkedIt = db
          .prepare("SELECT id FROM assets WHERE company_id = ? AND asset_domain = 'ITAM' AND contract_id IS NULL AND status != 'DISPOSED' ORDER BY id ASC LIMIT 2")
          .all(companyId) as Array<{ id: number }>;
        for (const a of unlinkedIt) {
          db.prepare('UPDATE assets SET contract_id = ?, amc_start_date = ?, amc_end_date = ? WHERE id = ?')
            .run(itMasterAmcId, '2026-04-01', '2027-03-31', a.id);
        }
      }
      const leaseLinkedCount = (db.prepare('SELECT COUNT(*) as c FROM assets WHERE contract_id = ?').get(itLeaseId) as { c: number }).c;
      if (leaseLinkedCount === 0) {
        const unlinkedForLease = db
          .prepare("SELECT id FROM assets WHERE company_id = ? AND asset_domain = 'ITAM' AND contract_id IS NULL AND status != 'DISPOSED' ORDER BY id DESC LIMIT 2")
          .all(companyId) as Array<{ id: number }>;
        for (const a of unlinkedForLease) {
          db.prepare("UPDATE assets SET contract_id = ?, ownership_type = 'LEASED' WHERE id = ?")
            .run(itLeaseId, a.id);
        }
      }
    } catch {}

    // D. Seed Shared Procurement Requests
    const procCount = (db.prepare('SELECT COUNT(*) as c FROM procurement_requests WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (procCount === 0) {
      const laptopCat = db.prepare("SELECT id FROM asset_categories WHERE lower(name) LIKE '%laptop%' OR lower(code) LIKE '%lap%' LIMIT 1").get() as { id: number } | undefined;
      const insertProc = db.prepare(`
        INSERT INTO procurement_requests (
          company_id, request_number, asset_domain, item_type, title, category_id, vendor_id, target_stockroom_id,
          requested_by_user_id, approved_by_user_id, quantity, estimated_unit_cost, total_cost,
          justification, status, po_number, needed_by_date, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertProc.run(
        companyId, 'PR-2026-101', 'ITAM', 'HARDWARE', 'Dell Latitude 7450 Engineering Batch (Q4 Onboarding)',
        laptopCat?.id || 1, vendor1, itStockroomId, actorId, actorId, 5, 118000, 590000,
        'New engineering hires joining Bangalore ITC in December 2026', 'ORDERED', 'PO-INBAN-2026-441', '2026-12-05', now, now
      );
      insertProc.run(
        companyId, 'PR-2026-102', 'EAM', 'SPARE_PART', 'HEPA MERV-15 Filter Packs & Hydraulic Seal Kits',
        catHvac, vendor2, eamStockroomId, actorId, null, 20, 4800, 96000,
        'Replenish MRO stockroom ahead of Q4 Chiller & Press PM cycle', 'SUBMITTED', null, '2026-11-30', now, now
      );
      insertProc.run(
        companyId, 'PR-2026-103', 'EAM', 'EAM_ASSET', 'Fluke Ti480 Pro Thermal Imaging Camera',
        catSafety, vendor2, eamStockroomId, actorId, actorId, 1, 385000, 385000,
        'Predictive maintenance diagnostics for Pune Plant 1 electrical switchgear', 'APPROVED', null, '2026-12-15', now, now
      );
    }

    // E. Backfill ITAM Hardware Profiles for existing IT assets
    const existingItAssets = db
      .prepare("SELECT id, asset_number, name, status FROM assets WHERE company_id = ? AND asset_domain = 'ITAM'")
      .all(companyId) as Array<{ id: number; asset_number: string; name: string; status: string }>;

    const osOptions = [
      { os: 'Windows 11 Enterprise', ver: '24H2 (26100.2033)', fw: 'BIOS 1.18.2', cpu: 'Intel Core Ultra 7 165U', ram: 32, storage: 512 },
      { os: 'macOS Sequoia', ver: '15.1.1', fw: 'iBoot 11881.41.5', cpu: 'Apple M3 Pro', ram: 18, storage: 512 },
      { os: 'Ubuntu Server LTS', ver: '24.04.1', fw: 'iDRAC 7.10.30', cpu: 'Intel Xeon Gold 6430', ram: 128, storage: 4096 },
      { os: 'Windows 11 Pro', ver: '23H2 (22631.4317)', fw: 'UEFI 1.14.0', cpu: 'Intel Core i7-1365U', ram: 16, storage: 512 },
    ];

    const checkHwProfile = db.prepare('SELECT asset_id FROM itam_hardware_profiles WHERE asset_id = ?');
    const insertHwProfile = db.prepare(`
      INSERT INTO itam_hardware_profiles (
        asset_id, os_name, os_version, firmware_version, ip_address, mac_address,
        cpu_spec, ram_gb, storage_gb, mdm_enrolled, compliance_status, last_discovery_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    existingItAssets.forEach((asset, idx) => {
      const lower = (asset.name || '').toLowerCase();
      const spec = lower.includes('macbook')
        ? osOptions[1]
        : lower.includes('server') || lower.includes('poweredge')
        ? osOptions[2]
        : osOptions[idx % 2 === 0 ? 0 : 3];
      const compliance = idx % 5 === 3 ? 'DRIFT' : idx % 7 === 6 ? 'NON_COMPLIANT' : 'COMPLIANT';
      const ip = `10.24.${10 + Math.floor(idx / 20)}.${20 + (idx % 200)}`;
      const macHex = (idx + 17).toString(16).padStart(2, '0').toUpperCase();
      const mac = `A4:5E:60:C1:2B:${macHex}`;
      if (!checkHwProfile.get(asset.id)) {
        insertHwProfile.run(
          asset.id, spec.os, spec.ver, spec.fw, ip, mac,
          spec.cpu, spec.ram, spec.storage, compliance === 'NON_COMPLIANT' ? 0 : 1, compliance, now, now
        );
      }
      // Link stockroom for IN_STOCK IT assets if unset
      if (asset.status === 'IN_STOCK' && itStockroomId) {
        db.prepare('UPDATE assets SET stockroom_id = COALESCE(stockroom_id, ?) WHERE id = ?').run(itStockroomId, asset.id);
      }
    });

    // F. Seed ITAM Software Licenses (SAM) & Allocations (with reclaim candidates)
    const swCount = (db.prepare('SELECT COUNT(*) as c FROM itam_software_licenses WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (swCount === 0) {
      const insertSw = db.prepare(`
        INSERT INTO itam_software_licenses (
          company_id, software_name, publisher, version, license_type, license_key,
          total_seats, allocated_seats, unit_cost, renewal_date, vendor_id, contract_id,
          compliance_status, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const sw1 = Number(insertSw.run(
        companyId, 'Microsoft 365 E3', 'Microsoft', '2026 Cloud', 'SUBSCRIPTION', 'MS365-EA-****-9941',
        50, 46, 31500, '2026-12-31', vendor1, msContractId, 'EXPIRING_SOON', 'Core productivity & Intune suite', now, now
      ).lastInsertRowid);
      const sw2 = Number(insertSw.run(
        companyId, 'AutoCAD Mechanical', 'Autodesk', '2026.1', 'PER_SEAT', 'ADSK-MECH-****-4102',
        12, 13, 148000, '2027-03-15', vendor1, null, 'OVER_ALLOCATED', 'CAD engineering seats — 1 seat over-allocated, reclaim idle licenses', now, now
      ).lastInsertRowid);
      const sw3 = Number(insertSw.run(
        companyId, 'Adobe Creative Cloud All Apps', 'Adobe', 'CC 2026', 'SUBSCRIPTION', 'ADBE-CC-****-7720',
        10, 8, 68000, '2027-01-20', vendor1, null, 'COMPLIANT', 'Marketing & technical documentation team', now, now
      ).lastInsertRowid);
      const sw4 = Number(insertSw.run(
        companyId, 'CrowdStrike Falcon Endpoint', 'CrowdStrike', '7.18', 'SITE', 'CS-FLCN-****-3308',
        150, 118, 5400, '2027-06-30', vendor1, null, 'COMPLIANT', 'Enterprise EDR security agent across all IT endpoints', now, now
      ).lastInsertRowid);
      const sw5 = Number(insertSw.run(
        companyId, 'JetBrains All Products Pack', 'JetBrains', '2026.2', 'PER_SEAT', 'JB-ALL-****-5581',
        15, 11, 24500, '2026-12-10', vendor1, null, 'EXPIRING_SOON', 'Developer IDE entitlements', now, now
      ).lastInsertRowid);

      const hw1 = existingItAssets[0]?.id || null;
      const hw2 = existingItAssets[1]?.id || hw1;
      const hw3 = existingItAssets[2]?.id || hw1;

      const insertAlloc = db.prepare(`
        INSERT INTO itam_software_allocations (
          company_id, license_id, employee_id, hardware_asset_id, assigned_at, last_used_at, status, reclaim_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      if (emp1) {
        insertAlloc.run(companyId, sw1, emp1, hw1, '2026-01-15', '2026-11-18', 'ACTIVE', null);
        insertAlloc.run(companyId, sw2, emp1, hw1, '2026-02-01', '2026-11-19', 'ACTIVE', null);
        insertAlloc.run(companyId, sw4, emp1, hw1, '2026-01-15', '2026-11-19', 'ACTIVE', null);
      }
      if (emp2) {
        insertAlloc.run(companyId, sw2, emp2, hw2, '2025-09-10', '2026-08-02', 'RECLAIM_CANDIDATE', 'No active session detected for 109 days');
        insertAlloc.run(companyId, sw3, emp2, hw2, '2025-11-05', '2026-09-12', 'RECLAIM_CANDIDATE', 'No active session detected for 68 days');
      }
      if (emp3) {
        insertAlloc.run(companyId, sw1, emp3, hw3, '2026-03-01', '2026-11-17', 'ACTIVE', null);
        insertAlloc.run(companyId, sw5, emp3, hw3, '2026-04-12', '2026-09-01', 'RECLAIM_CANDIDATE', 'No active IDE telemetry for 79 days');
      }
    }

    // G. Seed ITAM Lifecycle Workflows (Onboarding / Offboarding)
    const wfCount = (db.prepare('SELECT COUNT(*) as c FROM itam_lifecycle_workflows WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (wfCount === 0 && emp1) {
      const insertWf = db.prepare(`
        INSERT INTO itam_lifecycle_workflows (
          company_id, workflow_number, workflow_type, employee_id, department_id, target_date, status,
          hardware_asset_ids_json, license_ids_json, checklist_json, assigned_to_user_id, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const stockIt = db.prepare("SELECT id FROM assets WHERE company_id = ? AND asset_domain = 'ITAM' AND status = 'IN_STOCK' LIMIT 1").get(companyId) as { id: number } | undefined;
      const firstSw = db.prepare('SELECT id FROM itam_software_licenses WHERE company_id = ? ORDER BY id ASC LIMIT 2').all(companyId) as Array<{ id: number }>;

      insertWf.run(
        companyId, 'ITWF-2026-001', 'ONBOARDING', emp4 || emp1, dept1, '2026-11-25', 'PENDING',
        JSON.stringify(stockIt ? [stockIt.id] : []),
        JSON.stringify(firstSw.map((s) => s.id)),
        JSON.stringify([
          { step: 'Issue Corporate Laptop from Bangalore ITC Stockroom', done: false },
          { step: 'Provision Microsoft 365 E3 & Endpoint EDR Seats', done: false },
          { step: 'Enroll Device in MDM & Verify BitLocker Compliance', done: false },
        ]),
        actorId, 'Standard Engineering Starter Kit provisioning', now, now
      );

      insertWf.run(
        companyId, 'ITWF-2026-002', 'OFFBOARDING', emp2 || emp1, dept2, '2026-11-28', 'IN_PROGRESS',
        JSON.stringify([]),
        JSON.stringify([]),
        JSON.stringify([
          { step: 'Collect Assigned Corporate Hardware & Return to Stockroom', done: false },
          { step: 'Reclaim Autodesk & Adobe Software Licenses', done: false },
          { step: 'Revoke Active Directory & MDM Device Certificates', done: true },
        ]),
        actorId, 'Scheduled department transition & asset recovery', now, now
      );
    }

    // H. Seed ITAM Incidents / Tickets linked to Base Assets
    const incCount = (db.prepare('SELECT COUNT(*) as c FROM itam_incidents WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (incCount === 0 && existingItAssets.length > 0) {
      const insertInc = db.prepare(`
        INSERT INTO itam_incidents (
          company_id, ticket_number, asset_id, reported_by_employee_id, assigned_to_user_id,
          category, priority, status, title, description, resolution_notes, opened_at, resolved_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertInc.run(
        companyId, 'INC-2026-401', existingItAssets[0].id, emp1, actorId,
        'HARDWARE_FAULT', 'P2', 'IN_PROGRESS', 'USB-C Docking Port Intermittent Power Drop',
        'External dual monitors disconnect under high CPU load; diagnostic scheduled with Dell ProSupport.',
        null, '2026-11-16T09:30:00Z', null, now
      );
      insertInc.run(
        companyId, 'INC-2026-402', existingItAssets[Math.min(1, existingItAssets.length - 1)].id, emp2, actorId,
        'SECURITY', 'P1', 'OPEN', 'MDM Policy Drift — Disk Encryption Heartbeat Missing',
        'Endpoint failed daily compliance attestation; requires re-sync with CrowdStrike & Intune.',
        null, '2026-11-18T14:15:00Z', null, now
      );
      insertInc.run(
        companyId, 'INC-2026-403', existingItAssets[Math.min(2, existingItAssets.length - 1)].id, emp3, actorId,
        'SOFTWARE_ISSUE', 'P3', 'RESOLVED', 'AutoCAD Mechanical License Server Timeout',
        'VPN split-tunneling blocked floating license check-out.',
        'Updated firewall split-tunnel rule and refreshed Autodesk SSO token.', '2026-11-10T11:00:00Z', '2026-11-11T16:20:00Z', now
      );
    }

    // I. Seed EAM Base Assets (Parent-Child Hierarchy: Building > Floor > HVAC / Machinery / Vehicles)
    const eamCount = (db.prepare("SELECT COUNT(*) as c FROM assets WHERE company_id = ? AND asset_domain = 'EAM'").get(companyId) as { c: number }).c;
    if (eamCount === 0) {
      const firstClass = db.prepare('SELECT id FROM asset_classes ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;
      const assetClassId = firstClass?.id || null;

      const insertEamAsset = db.prepare(`
        INSERT INTO assets (
          company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
          serial_number, manufacturer, model, site_id, department_id, assigned_employee_id,
          acquisition_vendor_id, acquisition_date, acquisition_cost, currency_code,
          capitalization_type, ownership_type, status, condition_code,
          warranty_end_date, current_location_text, notes,
          asset_domain, asset_sub_type, parent_asset_id, stockroom_id, contract_id,
          created_at, created_by_user_id, updated_at, updated_by_user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'CAPITALIZED', 'OWNED', ?, 'GOOD', ?, ?, ?, 'EAM', ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertEamProfile = db.prepare(`
        INSERT INTO eam_asset_profiles (
          asset_id, eam_class, criticality, meter_type, current_meter_reading, meter_unit,
          pm_frequency_days, pm_frequency_meter, last_pm_date, next_pm_due_date,
          last_calibration_date, next_calibration_due_date, safety_inspection_due_date,
          safety_compliance_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // 1. Root Building
      const bldgId = Number(insertEamAsset.run(
        companyId, 'EAM-PUN-BLD-001', 'TAG-EAM-001', 'Pune Plant 1 — Main Manufacturing Building A',
        '48,000 sq.ft automotive interior systems manufacturing facility', catFacility, assetClassId,
        'FAC-PUN-BLDA-2019', 'Inteva Industrial', 'Block-A Structural', site2, dept1, null,
        vendor2, '2019-06-01', '42500000.00', 'IN_USE', '2029-06-01', 'Chakan Phase II, Plot A-12',
        'Primary parent facility node for Pune Plant 1 equipment hierarchy',
        'FACILITY', null, null, hvacContractId, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        bldgId, 'BUILDING', 'CRITICAL', 'KWH', 142850, 'kWh', 180, null,
        '2026-06-15', '2026-12-12', null, null, '2027-01-15', 'CERTIFIED', now
      );

      // 2. Child Floor under Building A
      const floorId = Number(insertEamAsset.run(
        companyId, 'EAM-PUN-FLR-002', 'TAG-EAM-002', 'Ground Floor — Assembly & Molding Bay',
        'Climate-controlled production floor housing hydraulic presses and HVAC loops', catFacility, assetClassId,
        'FAC-PUN-BLDA-GF', 'Inteva Industrial', 'Zone-GF-Bay1', site2, dept1, null,
        vendor2, '2019-06-01', '8500000.00', 'IN_USE', '2029-06-01', 'Building A > Ground Floor',
        'Child zone of Main Manufacturing Building A',
        'FACILITY', bldgId, null, hvacContractId, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        floorId, 'FLOOR', 'HIGH', 'NONE', 0, '', 90, null,
        '2026-09-01', '2026-11-30', null, null, '2026-12-01', 'DUE_SOON', now
      );

      // 3. Child HVAC Unit under Ground Floor
      const hvacId = Number(insertEamAsset.run(
        companyId, 'EAM-PUN-HVAC-003', 'TAG-EAM-003', 'Carrier AquaForce 30XA Industrial Chiller #01',
        '350-ton air-cooled screw chiller serving Assembly & Molding Bay', catHvac, assetClassId,
        'SN-CARR-30XA-8821', 'Carrier', 'AquaForce 30XA-350', site2, dept1, emp2,
        vendor2, '2023-04-10', '6800000.00', 'IN_USE', '2028-04-09', 'Building A > Ground Floor > Utility Deck',
        'Monitored for compressor hours & seasonal coil cleaning',
        'EQUIPMENT', floorId, null, hvacContractId, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        hvacId, 'HVAC', 'CRITICAL', 'HOURS', 14820, 'hrs', 60, 1500,
        '2026-09-10', '2026-11-09', '2026-05-15', '2026-11-15', '2026-12-20', 'OVERDUE', now
      );

      // 4. Child CNC Hydraulic Press under Ground Floor
      const pressId = Number(insertEamAsset.run(
        companyId, 'EAM-PUN-MCH-004', 'TAG-EAM-004', 'Schuler 400T CNC Hydraulic Forming Press #04',
        'High-tonnage door-trim thermoforming press with dual light curtains', catMachinery, assetClassId,
        'SN-SCHL-400T-1904', 'Schuler', 'HP-400-CNC', site2, dept2, emp2,
        vendor2, '2022-08-18', '14200000.00', 'IN_REPAIR', '2027-08-17', 'Building A > Ground Floor > Bay 2',
        'Currently scheduled for hydraulic seal & pressure sensor replacement',
        'MACHINERY', floorId, null, hvacContractId, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        pressId, 'MACHINERY', 'CRITICAL', 'CYCLES', 486200, 'cycles', 30, 50000,
        '2026-10-15', '2026-11-14', '2026-06-01', '2026-12-01', '2026-11-25', 'DUE_SOON', now
      );

      // 5. Standby 500kVA Diesel Generator (Child of Building A)
      const genId = Number(insertEamAsset.run(
        companyId, 'EAM-PUN-UTL-005', 'TAG-EAM-005', 'Cummins C500D5 500kVA Standby Diesel Generator',
        'Primary emergency backup power generator for Pune Plant 1', catHvac, assetClassId,
        'SN-CUMM-500K-7731', 'Cummins', 'C500D5-P', site2, dept1, emp3,
        vendor2, '2021-11-05', '4950000.00', 'IN_USE', '2026-11-04', 'Building A > Outdoor Utility Yard',
        'Monthly load-bank test and oil viscosity check required',
        'EQUIPMENT', bldgId, null, hvacContractId, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        genId, 'UTILITY', 'HIGH', 'HOURS', 3410, 'hrs', 90, 500,
        '2026-09-20', '2026-12-19', '2026-07-01', '2027-01-01', '2027-02-01', 'CERTIFIED', now
      );

      // 6. Plant Electric Forklift (Vehicle)
      const forkliftId = Number(insertEamAsset.run(
        companyId, 'EAM-PUN-VEH-006', 'TAG-EAM-006', 'Toyota 8FBE20 2-Ton Electric Forklift FL-02',
        'Warehouse & assembly-line pallet transport forklift', catVehicle, assetClassId,
        'SN-TOYO-8FBE-3349', 'Toyota Material Handling', '8FBE20', site2, dept2, emp3,
        vendor2, '2024-02-14', '2150000.00', 'IN_USE', '2027-02-13', 'Building A > Logistics Dock',
        'Quarterly brake, mast chain, and battery cell safety check',
        'VEHICLE', bldgId, null, null, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        forkliftId, 'VEHICLE', 'MEDIUM', 'KILOMETERS', 12450, 'km', 90, 2500,
        '2026-09-05', '2026-12-04', null, null, '2026-11-28', 'DUE_SOON', now
      );

      // 7. Calibration & Safety Instrument in Bangalore ITC
      const safetyId = Number(insertEamAsset.run(
        companyId, 'EAM-BLR-SAF-007', 'TAG-EAM-007', 'Honeywell Industrial Fire & Gas Suppression Panel',
        'Automated clean-agent fire suppression controller for Bangalore server room', catSafety, assetClassId,
        'SN-HON-FG-9012', 'Honeywell', 'Notifier NFS2-3030', site1, dept1, emp1,
        vendor2, '2023-07-01', '1850000.00', 'IN_USE', '2028-06-30', 'Bangalore ITC > Server Room',
        'Semi-annual statutory fire-safety audit and sensor calibration',
        'EQUIPMENT', null, null, hvacContractId, now, actorId, now, actorId
      ).lastInsertRowid);
      insertEamProfile.run(
        safetyId, 'SAFETY_EQUIPMENT', 'CRITICAL', 'NONE', 0, '', 180, null,
        '2026-07-10', '2027-01-06', '2026-07-10', '2027-01-06', '2027-01-06', 'CERTIFIED', now
      );

      // Seed Meter Readings History
      const insertMeter = db.prepare(`
        INSERT INTO eam_meter_readings (company_id, asset_id, reading_value, meter_unit, recorded_at, recorded_by_user_id, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insertMeter.run(companyId, hvacId, 14110, 'hrs', '2026-09-10T10:00:00Z', actorId, 'Post-PM baseline reading');
      insertMeter.run(companyId, hvacId, 14820, 'hrs', '2026-11-15T09:15:00Z', actorId, 'Approaching 1,500-hour coil service interval');
      insertMeter.run(companyId, pressId, 462000, 'cycles', '2026-10-15T14:00:00Z', actorId, 'Monthly press stroke counter');
      insertMeter.run(companyId, pressId, 486200, 'cycles', '2026-11-18T11:30:00Z', actorId, 'Cycle count prior to seal kit overhaul');
      insertMeter.run(companyId, forkliftId, 11890, 'km', '2026-10-01T08:00:00Z', actorId, 'Monthly logistics odometer log');
      insertMeter.run(companyId, forkliftId, 12450, 'km', '2026-11-17T17:00:00Z', actorId, 'Routine shift handover check');

      // Seed EAM Spare Parts Inventory
      const insertPart = db.prepare(`
        INSERT INTO eam_spare_parts (
          company_id, part_number, name, compatible_eam_class, stockroom_id, vendor_id,
          quantity_on_hand, reorder_point, unit_cost, unit_of_measure, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const part1 = Number(insertPart.run(companyId, 'SP-HVAC-001', 'HEPA MERV-15 Chiller Intake Filter', 'HVAC', eamStockroomId, vendor2, 4, 8, 3850, 'PCS', now).lastInsertRowid);
      const part2 = Number(insertPart.run(companyId, 'SP-MCH-002', 'High-Pressure Hydraulic Piston Seal Kit (400T)', 'MACHINERY', eamStockroomId, vendor2, 6, 4, 14500, 'KIT', now).lastInsertRowid);
      insertPart.run(companyId, 'SP-UTL-003', 'Cummins 15W-40 Heavy Duty Generator Oil (20L)', 'UTILITY', eamStockroomId, vendor2, 12, 5, 6200, 'DRUM', now);
      insertPart.run(companyId, 'SP-VEH-004', 'Forklift Solid Cushion Drive Tire 18x7-8', 'VEHICLE', eamStockroomId, vendor2, 3, 4, 9400, 'PCS', now);
      insertPart.run(companyId, 'SP-MCH-005', 'Optical Safety Light Curtain Emitter Sensor', 'SAFETY_EQUIPMENT', eamStockroomId, vendor2, 5, 2, 18200, 'PCS', now);
      insertPart.run(companyId, 'SP-HVAC-006', 'Compressor Refrigerant Pressure Transducer', 'HVAC', eamStockroomId, vendor2, 2, 3, 11600, 'PCS', now);

      // Seed EAM Work Orders (Preventive, Corrective, Calibration, Safety)
      const insertWo = db.prepare(`
        INSERT INTO eam_work_orders (
          company_id, wo_number, asset_id, wo_type, priority, status, scheduled_date, dispatched_at,
          technician_employee_id, technician_name, estimated_hours, actual_hours, labor_cost, parts_cost,
          summary, created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const wo1 = Number(insertWo.run(
        companyId, 'WO-2026-301', pressId, 'CORRECTIVE', 'EMERGENCY', 'IN_PROGRESS', '2026-11-19', '2026-11-19T07:30:00Z',
        emp2, 'Vikram Deshmukh (Senior Plant Tech)', 6, 3.5, 8400, 14500,
        'Replace leaking main cylinder hydraulic piston seal & bleed manifold', actorId, now, now
      ).lastInsertRowid);
      db.prepare(`
        INSERT INTO eam_work_order_parts (work_order_id, spare_part_id, quantity_used, unit_cost_at_use, deducted_at, deducted_by_user_id)
        VALUES (?, ?, 1, 14500, ?, ?)
      `).run(wo1, part2, now, actorId);

      insertWo.run(
        companyId, 'WO-2026-302', hvacId, 'PREVENTIVE', 'HIGH', 'DISPATCHED', '2026-11-20', '2026-11-19T08:00:00Z',
        emp3, 'Suresh Kulkarni (HVAC Field Engineer)', 4, 0, 0, 0,
        'Overdue 60-day condenser coil wash, intake filter swap & refrigerant pressure test', actorId, now, now
      );
      insertWo.run(
        companyId, 'WO-2026-303', forkliftId, 'SAFETY_INSPECTION', 'MEDIUM', 'OPEN', '2026-11-26', null,
        null, null, 2, 0, 0, 0,
        'Quarterly brake drum wear check, fork tine crack inspection & horn/beacon test', actorId, now, now
      );
      insertWo.run(
        companyId, 'WO-2026-304', hvacId, 'CALIBRATION', 'HIGH', 'OPEN', '2026-11-21', null,
        emp2, 'Vikram Deshmukh (Senior Plant Tech)', 3, 0, 0, 0,
        'Annual chilled-water pressure transducer & temperature gauge ISO calibration', actorId, now, now
      );

      // Seed EAM RMA & Manufacturer Recalls
      const insertRma = db.prepare(`
        INSERT INTO eam_rma_recalls (
          company_id, rma_number, record_type, asset_id, vendor_id, recall_reference,
          issue_summary, status, replacement_serial, opened_at, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertRma.run(
        companyId, 'RMA-2026-011', 'RMA', pressId, vendor2, 'SCHL-RMA-88412',
        'Proportional hydraulic relief valve assembly returned under OEM warranty', 'IN_REPAIR',
        null, '2026-11-12', 'Vendor bench-testing solenoid module at Pune service center', now
      );
      insertRma.run(
        companyId, 'RCL-2026-004', 'MANUFACTURER_RECALL', forkliftId, vendor2, 'TOYO-SB-2026-19',
        'Manufacturer Safety Bulletin: Inspect steering contactor harness on 8FBE20 series', 'INITIATED',
        null, '2026-11-17', 'Replacement harness kit requested from Toyota Material Handling India', now
      );

      // Keep asset sequence ahead of seeded records
      db.prepare("UPDATE asset_number_sequences SET last_value = MAX(last_value, 25) WHERE company_id = ? AND sequence_name = 'ASSET'").run(companyId);
    }

    // J. Seed Phase 2 Department CapEx & OpEx Budget Targets (ITAM & EAM) for FY 2026-27 and FY 2027-28
    const budgetTargetCount = (db.prepare('SELECT COUNT(*) as c FROM budget_targets WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (budgetTargetCount === 0) {
      const depts = db
        .prepare('SELECT id, name FROM departments WHERE company_id = ? ORDER BY id ASC')
        .all(companyId) as Array<{ id: number; name: string }>;
      const d1 = depts[0]?.id || dept1;
      const d2 = depts[1]?.id || dept2 || d1;
      const d3 = depts[2]?.id || d2;

      const insertTarget = db.prepare(`
        INSERT INTO budget_targets (
          company_id, fiscal_year, asset_domain, department_id, site_id,
          capex_budget, opex_budget, notes, updated_by_user_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // FY 2026-27 Targets
      if (d1) {
        insertTarget.run(companyId, '2026-27', 'ITAM', d1, site1, 1850000, 5600000, 'Core IT refresh, WAN circuits, Cloud IaaS, M365 EA & IT leases', actorId, now);
        insertTarget.run(companyId, '2026-27', 'EAM', d1, site2, 2400000, 1450000, 'Plant 1 HVAC & Facility AMC + preventive MRO maintenance', actorId, now);
      }
      if (d2 && d2 !== d1) {
        insertTarget.run(companyId, '2026-27', 'ITAM', d2, site1, 950000, 1900000, 'Engineering workstations, CAD/SAM renewals & Azure analytics cap', actorId, now);
        insertTarget.run(companyId, '2026-27', 'EAM', d2, site2, 3200000, 1150000, 'Machinery calibration, hydraulic press overhaul & fleet MRO', actorId, now);
      }
      if (d3 && d3 !== d2 && d3 !== d1) {
        insertTarget.run(companyId, '2026-27', 'ITAM', d3, site1, 550000, 820000, 'Departmental endpoint refresh & software allocations', actorId, now);
      }

      // FY 2027-28 Targets (Next FY Planning)
      if (d1) {
        insertTarget.run(companyId, '2027-28', 'ITAM', d1, site1, 2200000, 6100000, 'FY27-28 IT refresh wave + escalated WAN/Cloud/Lease renewals', actorId, now);
        insertTarget.run(companyId, '2027-28', 'EAM', d1, site2, 2800000, 1600000, 'FY27-28 Plant utility overhaul & multi-year AMC escalation', actorId, now);
      }
      if (d2 && d2 !== d1) {
        insertTarget.run(companyId, '2027-28', 'ITAM', d2, site1, 1150000, 2100000, 'FY27-28 Engineering refresh & SAM/Cloud growth cap', actorId, now);
        insertTarget.run(companyId, '2027-28', 'EAM', d2, site2, 3600000, 1280000, 'FY27-28 Production machinery lifecycle replacement reserve', actorId, now);
      }
    }

    // K. Seed Custom Planned Forecast Items (CapEx Projects & Recurring OpEx Initiatives)
    const forecastItemCount = (db.prepare('SELECT COUNT(*) as c FROM budget_forecast_items WHERE company_id = ?').get(companyId) as { c: number }).c;
    if (forecastItemCount === 0) {
      const depts = db
        .prepare('SELECT id FROM departments WHERE company_id = ? ORDER BY id ASC')
        .all(companyId) as Array<{ id: number }>;
      const d1 = depts[0]?.id || dept1;
      const d2 = depts[1]?.id || dept2 || d1;

      const insertItem = db.prepare(`
        INSERT INTO budget_forecast_items (
          company_id, fiscal_year, asset_domain, expense_type, category, title, description,
          department_id, site_id, vendor_id, billing_cycle, planned_month,
          unit_cost, quantity, amount, priority, approval_status, notes,
          created_by_user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insertItem.run(
        companyId, '2026-27', 'ITAM', 'CAPEX', 'INFRASTRUCTURE_PROJECT',
        'Campus Wi-Fi 6E Access Point & Switch Upgrade',
        'Replace legacy 802.11ac access points across Bangalore HQ floors 2–4',
        d1, site1, vendor1, 'ONE_TIME', '2026-07',
        42000, 12, 504000, 'HIGH', 'APPROVED',
        'Approved in Q1 IT steering committee review', actorId, now, now
      );
      insertItem.run(
        companyId, '2026-27', 'ITAM', 'OPEX', 'SECURITY_COMPLIANCE',
        'Quarterly VAPT & Endpoint SOC Monitoring Retainer',
        'External vulnerability assessment and managed threat response coverage',
        d1, site1, vendor1, 'QUARTERLY', '2026-04',
        95000, 1, 95000, 'HIGH', 'APPROVED',
        'Aligned with ISO 27001 surveillance audit cadence', actorId, now, now
      );
      insertItem.run(
        companyId, '2026-27', 'EAM', 'CAPEX', 'PLANT_UPGRADE',
        'VFD Energy-Efficiency Retrofit for Plant Chillers',
        'Install variable frequency drives on HVAC chiller compressors at Pune Plant 1',
        d2, site2, vendor2, 'ONE_TIME', '2026-09',
        285000, 2, 570000, 'MEDIUM', 'PROPOSED',
        'Projected 14% kWh reduction with 22-month payback', actorId, now, now
      );
      insertItem.run(
        companyId, '2026-27', 'EAM', 'OPEX', 'MAINTENANCE_PROJECT',
        'Annual Thermography & Ultrasonic Predictive Audit',
        'Non-destructive testing across switchgear panels and CNC spindles',
        d2, site2, vendor2, 'ANNUAL', '2026-10',
        145000, 1, 145000, 'MEDIUM', 'APPROVED',
        'Scheduled ahead of Q3 peak production run', actorId, now, now
      );
    }
  } catch (err) {
    console.error('Error seeding ITAM/EAM data:', err);
  }
}
