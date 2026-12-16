/**
 * InAsset SQLite Database Connection & Schema Initialization
 * Conforms to 12_SQLITE_DDL_PROPOSAL.md and 04_DATA_DICTIONARY_AND_SCHEMA_PROPOSAL.md
 * Using Node 22 native DatabaseSync
 */

import crypto from 'node:crypto';
import { DB_DIR, DB_PATH, DOCS_DIR, BACKUPS_DIR } from './database/paths.ts';
import { getSqliteDatabaseSync } from './database/sqliteConnection.ts';

export { DB_DIR, DB_PATH, DOCS_DIR, BACKUPS_DIR };

export const db = getSqliteDatabaseSync();

/**
 * Initializes SQLite database tables and default reference seeds.
 *
 * Note (Phase 2 Architecture):
 *  - Authoritative, version-controlled schema DDL for BOTH SQLite and Microsoft SQL Server
 *    now lives in `server/database/versionedMigrations.ts` (backed by `baselineSchema.ts`),
 *    allowing fresh installation directly on SQL Server or SQLite without ad-hoc DDL.
 *  - `initDatabase()` remains idempotent for legacy SQLite startup and reference seeding
 *    while preserving all existing business data untouched.
 */
export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS currency_codes (
      code TEXT PRIMARY KEY CHECK (length(code)=3 AND code=upper(code)),
      name TEXT NOT NULL,
      minor_unit INTEGER NOT NULL CHECK (minor_unit >= 0),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
    );

    CREATE TABLE IF NOT EXISTS companies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL COLLATE NOCASE UNIQUE,
      name TEXT NOT NULL,
      legal_name TEXT,
      base_currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      address_line1 TEXT,
      address_line2 TEXT,
      city TEXT,
      state_region TEXT,
      country_code TEXT,
      postal_code TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, id),
      UNIQUE(company_id, code)
    );

    CREATE TABLE IF NOT EXISTS departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      parent_department_id INTEGER,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, id),
      UNIQUE(company_id, code),
      FOREIGN KEY(company_id, parent_department_id) REFERENCES departments(company_id, id)
    );

    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      employee_number TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT,
      display_name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      department_id INTEGER,
      site_id INTEGER,
      manager_employee_id INTEGER,
      employment_status TEXT NOT NULL CHECK (employment_status IN ('ACTIVE','INACTIVE','LEFT')),
      joined_on TEXT,
      left_on TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, id),
      UNIQUE(company_id, employee_number),
      FOREIGN KEY(company_id, department_id) REFERENCES departments(company_id, id),
      FOREIGN KEY(company_id, site_id) REFERENCES sites(company_id, id),
      FOREIGN KEY(company_id, manager_employee_id) REFERENCES employees(company_id, id)
    );

    CREATE TABLE IF NOT EXISTS vendors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_company_id INTEGER REFERENCES companies(id),
      vendor_code TEXT NOT NULL,
      name TEXT NOT NULL,
      legal_name TEXT,
      tax_registration_number TEXT,
      contact_name TEXT,
      email TEXT,
      phone TEXT,
      address_text TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS asset_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_category_id INTEGER REFERENCES asset_categories(id),
      code TEXT NOT NULL COLLATE NOCASE UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS asset_classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_company_id INTEGER REFERENCES companies(id),
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      default_useful_life_months INTEGER,
      default_residual_percent TEXT,
      default_book_method TEXT CHECK (default_book_method IS NULL OR default_book_method IN ('SLM','WDV')),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER REFERENCES companies(id),
      employee_id INTEGER,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role_code TEXT NOT NULL CHECK (role_code IN ('Administrator','Finance','AssetManager','Viewer')),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      failed_login_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (company_id IS NOT NULL OR role_code='Administrator')
    );
  `);

  // Migrate users table with Active Directory, Email, and Sub-Role fields
  try { db.exec("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'LOCAL';"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN ad_domain TEXT;"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN ad_upn TEXT;"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN email TEXT;"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN sub_role TEXT;"); } catch {}
  try { db.exec("ALTER TABLE users ADD COLUMN app_access_json TEXT;"); } catch {}

  try {
    db.prepare(`
      UPDATE users
      SET email = COALESCE(email, username || '@intevaproducts.com'),
          ad_upn = COALESCE(ad_upn, username || '@corp.intevaproducts.com'),
          ad_domain = COALESCE(ad_domain, 'CORP.INTEVAPRODUCTS.COM'),
          sub_role = CASE
            WHEN role_code = 'Administrator' THEN 'SuperAdmin'
            WHEN username LIKE '%maker%' THEN 'Maker'
            WHEN username LIKE '%checker%' THEN 'Checker'
            WHEN role_code = 'AssetManager' THEN 'Manager'
            ELSE 'Auditor'
          END
      WHERE email IS NULL OR sub_role IS NULL;
    `).run();
  } catch {}

  // Migrate companies table with Logo, GSTIN, PAN, TAN, CIN, Address, and Contact fields
  try { db.exec("ALTER TABLE companies ADD COLUMN logo_url TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN gstin TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN pan TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN tan TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN cin TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN address_line1 TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN address_line2 TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN city TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN state_region TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN postal_code TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN country_code TEXT DEFAULT 'IND';"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN contact_person TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN contact_email TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN contact_phone TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN website TEXT;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN fiscal_year_start_month INTEGER DEFAULT 4;"); } catch {}
  try { db.exec("ALTER TABLE companies ADD COLUMN industry TEXT;"); } catch {}

  // Migrate Acme Corporation to Inteva Production Pvt. Ltd. (INBAN) and configure the 3 Inteva India sites
  try {
    db.prepare(`
      UPDATE companies
      SET code = 'INBAN',
          name = 'Inteva Production Pvt. Ltd.',
          legal_name = 'Inteva Products India Private Limited',
          gstin = '29AABCI9603R1ZM',
          pan = 'AABCI9603R',
          tan = 'BLRI01234F',
          cin = 'U29253KA2008PTC132456',
          city = 'Bengaluru',
          state_region = 'Karnataka',
          postal_code = '560066',
          address_line1 = 'Prestige Shantiniketan, Crescent 4, Whitefield',
          contact_person = 'Rajiv Malhotra (Head of Operations & Finance)',
          contact_email = 'india.asset@intevaproducts.com',
          contact_phone = '+91 80 6677 8899',
          website = 'https://www.intevaproducts.com',
          logo_url = COALESCE(logo_url, '/assetplus-logo-light.png'),
          industry = 'Automotive Systems & Component Manufacturing'
      WHERE code = 'ACME' OR id = 1;
    `).run();

    // Configure 3 sites of Inteva in India (Bangalore ITC, Pune Plant 1, Pune Plant 2)
    db.prepare(`
      UPDATE sites
      SET code = 'BLR-ITC',
          name = 'Bangalore ITC',
          city = 'Bengaluru',
          state_region = 'Karnataka',
          address_line1 = 'Prestige Shantiniketan, Crescent 4, ITPL Main Road, Whitefield',
          postal_code = '560066'
      WHERE id = 1 OR code IN ('BLR-HQ', 'BLR-ITC');
    `).run();

    db.prepare(`
      UPDATE sites
      SET code = 'PUN-PL1',
          name = 'Pune Plant 1',
          city = 'Pune',
          state_region = 'Maharashtra',
          address_line1 = 'Plot No. A-12, Chakan Industrial Area, Phase II',
          postal_code = '410501'
      WHERE id = 2 OR code IN ('MUM-HUB', 'PUN-PL1');
    `).run();

    db.prepare(`
      UPDATE sites
      SET code = 'PUN-PL2',
          name = 'Pune Plant 2',
          city = 'Pune',
          state_region = 'Maharashtra',
          address_line1 = 'Plot No. B-8, MIDC Industrial Estate, Talegaon',
          postal_code = '410507'
      WHERE id = 3 OR code IN ('DEL-DC', 'PUN-PL2');
    `).run();

    // Update asset tags and numbers to INBAN
    db.prepare(`
      UPDATE assets
      SET asset_number = REPLACE(asset_number, 'INA-ACME-', 'INA-INBAN-'),
          asset_tag = REPLACE(asset_tag, 'TAG-ACME-', 'TAG-INBAN-')
      WHERE company_id = 1;
    `).run();

    // Update employee emails to @intevaproducts.com
    db.prepare(`
      UPDATE employees
      SET email = REPLACE(email, '@acme.corp', '@intevaproducts.com')
      WHERE company_id = 1;
    `).run();
  } catch (err) {
    console.error('Error during Inteva migration:', err);
  }


  db.exec(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      session_token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS asset_number_sequences (
      company_id INTEGER NOT NULL REFERENCES companies(id),
      sequence_name TEXT NOT NULL,
      last_value INTEGER NOT NULL DEFAULT 0 CHECK (last_value >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(company_id, sequence_name)
    );

    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_number TEXT NOT NULL,
      asset_tag TEXT,
      name TEXT NOT NULL,
      description TEXT,
      category_id INTEGER NOT NULL REFERENCES asset_categories(id),
      asset_class_id INTEGER REFERENCES asset_classes(id),
      serial_number TEXT,
      manufacturer TEXT,
      model TEXT,
      hostname TEXT,
      site_id INTEGER NOT NULL,
      department_id INTEGER,
      assigned_employee_id INTEGER,
      acquisition_vendor_id INTEGER REFERENCES vendors(id),
      amc_vendor_id INTEGER REFERENCES vendors(id),
      purchase_order_number TEXT,
      acquisition_date TEXT,
      acquisition_cost TEXT NOT NULL,
      currency_code TEXT NOT NULL REFERENCES currency_codes(code),
      capitalization_type TEXT NOT NULL DEFAULT 'CAPITALIZED',
      ownership_type TEXT NOT NULL DEFAULT 'OWNED',
      status TEXT NOT NULL DEFAULT 'IN_STOCK',
      condition_code TEXT NOT NULL DEFAULT 'GOOD',
      warranty_start_date TEXT,
      warranty_end_date TEXT,
      amc_start_date TEXT,
      amc_end_date TEXT,
      amc_cost TEXT,
      amc_currency_code TEXT REFERENCES currency_codes(code),
      operational_useful_life_months INTEGER,
      current_location_text TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      created_by_user_id INTEGER NOT NULL REFERENCES users(id),
      updated_at TEXT NOT NULL,
      updated_by_user_id INTEGER NOT NULL REFERENCES users(id),
      UNIQUE(company_id, id),
      UNIQUE(company_id, asset_number),
      FOREIGN KEY(company_id, site_id) REFERENCES sites(company_id, id),
      FOREIGN KEY(company_id, department_id) REFERENCES departments(company_id, id),
      FOREIGN KEY(company_id, assigned_employee_id) REFERENCES employees(company_id, id)
    );

    CREATE TABLE IF NOT EXISTS asset_custody_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      asset_id INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('ISSUE','TRANSFER','RETURN','ACKNOWLEDGE','CORRECTION')),
      from_employee_id INTEGER,
      to_employee_id INTEGER,
      effective_at TEXT NOT NULL,
      return_condition TEXT,
      notes TEXT,
      actor_user_id INTEGER NOT NULL REFERENCES users(id),
      acknowledged_by_employee_id INTEGER,
      acknowledged_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(company_id, asset_id) REFERENCES assets(company_id, id),
      FOREIGN KEY(company_id, from_employee_id) REFERENCES employees(company_id, id),
      FOREIGN KEY(company_id, to_employee_id) REFERENCES employees(company_id, id)
    );

    CREATE TABLE IF NOT EXISTS asset_movement_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      asset_id INTEGER NOT NULL,
      from_site_id INTEGER,
      to_site_id INTEGER NOT NULL,
      from_location_text TEXT,
      to_location_text TEXT,
      effective_at TEXT NOT NULL,
      reason TEXT,
      notes TEXT,
      performed_by_user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      FOREIGN KEY(company_id, asset_id) REFERENCES assets(company_id, id),
      FOREIGN KEY(company_id, from_site_id) REFERENCES sites(company_id, id),
      FOREIGN KEY(company_id, to_site_id) REFERENCES sites(company_id, id)
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER REFERENCES companies(id),
      target_type TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      actor_user_id INTEGER REFERENCES users(id),
      occurred_at TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      reason TEXT,
      correlation_id TEXT
    );

    CREATE TABLE IF NOT EXISTS asset_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      asset_id INTEGER NOT NULL,
      document_category TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      storage_key TEXT NOT NULL UNIQUE,
      content_type TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      sha256_hash TEXT NOT NULL,
      document_date TEXT,
      expiry_date TEXT,
      vendor_id INTEGER REFERENCES vendors(id),
      notes TEXT,
      uploaded_by_user_id INTEGER NOT NULL REFERENCES users(id),
      uploaded_at TEXT NOT NULL,
      deleted_by_user_id INTEGER REFERENCES users(id),
      deleted_at TEXT,
      FOREIGN KEY(company_id, asset_id) REFERENCES assets(company_id, id)
    );

    CREATE TABLE IF NOT EXISTS financial_books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      book_code TEXT NOT NULL,
      book_name TEXT NOT NULL,
      book_type TEXT NOT NULL DEFAULT 'STATUTORY',
      currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
      financial_year_start_month INTEGER NOT NULL DEFAULT 4 CHECK (financial_year_start_month BETWEEN 1 AND 12),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(company_id, id),
      UNIQUE(company_id, book_code)
    );

    CREATE TABLE IF NOT EXISTS asset_financial_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
      profile_revision INTEGER NOT NULL DEFAULT 1 CHECK (profile_revision > 0),
      capitalization_date TEXT NOT NULL,
      in_service_date TEXT,
      capitalization_basis TEXT NOT NULL CHECK (capitalization_basis IN ('CAPITALIZED','EXPENSED')),
      depreciable_cost TEXT NOT NULL,
      currency_code TEXT NOT NULL REFERENCES currency_codes(code),
      residual_value TEXT NOT NULL,
      useful_life_months INTEGER NOT NULL CHECK (useful_life_months > 0),
      book_method TEXT NOT NULL CHECK (book_method IN ('SLM','WDV')),
      book_wdv_rate TEXT,
      wdv_rate_basis TEXT,
      depreciation_start_convention TEXT NOT NULL DEFAULT 'NEXT_MONTH',
      depreciation_rounding TEXT NOT NULL DEFAULT 'PER_PERIOD',
      effective_from TEXT NOT NULL,
      change_reason TEXT NOT NULL,
      created_by_user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      approved_by_user_id INTEGER REFERENCES users(id),
      approved_at TEXT,
      UNIQUE(asset_id, profile_revision)
    );

    CREATE TABLE IF NOT EXISTS financial_year_closes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      fiscal_year TEXT NOT NULL,
      revision_number INTEGER NOT NULL DEFAULT 1 CHECK (revision_number > 0),
      status TEXT NOT NULL CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','REOPENED','WITHDRAWN')),
      prepared_by_user_id INTEGER NOT NULL REFERENCES users(id),
      submitted_at TEXT,
      approved_by_user_id INTEGER REFERENCES users(id),
      approved_at TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS financial_close_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      close_id INTEGER NOT NULL REFERENCES financial_year_closes(id),
      event_number INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      actor_user_id INTEGER NOT NULL REFERENCES users(id),
      reason TEXT,
      occurred_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS financial_close_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      financial_book_id INTEGER NOT NULL,
      close_id INTEGER NOT NULL REFERENCES financial_year_closes(id),
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      profile_id INTEGER NOT NULL REFERENCES asset_financial_profiles(id),
      method TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      opening_cost TEXT NOT NULL,
      opening_nbv TEXT NOT NULL,
      period_depreciation TEXT NOT NULL,
      adjustment_amount TEXT NOT NULL DEFAULT '0.00',
      accumulated_depreciation TEXT NOT NULL,
      closing_nbv TEXT NOT NULL,
      currency_code TEXT NOT NULL REFERENCES currency_codes(code),
      snapshot_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS financial_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      financial_book_id INTEGER NOT NULL,
      close_id INTEGER NOT NULL REFERENCES financial_year_closes(id),
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      profile_id INTEGER NOT NULL REFERENCES asset_financial_profiles(id),
      adjustment_type TEXT NOT NULL,
      signed_amount TEXT NOT NULL,
      currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
      status TEXT NOT NULL CHECK (status IN ('DRAFT','APPROVED','REJECTED')),
      reason TEXT NOT NULL,
      created_by_user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      reviewed_by_user_id INTEGER REFERENCES users(id),
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS posting_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      financial_book_id INTEGER NOT NULL,
      close_id INTEGER NOT NULL REFERENCES financial_year_closes(id),
      batch_number TEXT NOT NULL,
      revision_number INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('DRAFT','RECORDED','REVERSED')),
      created_by_user_id INTEGER NOT NULL REFERENCES users(id),
      approved_by_user_id INTEGER REFERENCES users(id),
      reverses_batch_id INTEGER REFERENCES posting_batches(id),
      created_at TEXT NOT NULL,
      approved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS posting_batch_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL,
      financial_book_id INTEGER NOT NULL,
      close_id INTEGER NOT NULL REFERENCES financial_year_closes(id),
      posting_batch_id INTEGER NOT NULL REFERENCES posting_batches(id),
      line_number INTEGER NOT NULL,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      account_code TEXT NOT NULL,
      account_name TEXT NOT NULL,
      description TEXT,
      debit_amount TEXT NOT NULL DEFAULT '0.00',
      credit_amount TEXT NOT NULL DEFAULT '0.00',
      currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code)
    );

    CREATE TABLE IF NOT EXISTS asset_disposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      disposal_number TEXT NOT NULL,
      disposal_type TEXT NOT NULL CHECK (disposal_type IN ('SALE','SCRAP','WRITE_OFF','DONATION','LOST_THEFT','BUYBACK')),
      disposal_date TEXT NOT NULL,
      gross_book_value TEXT NOT NULL,
      accumulated_depreciation TEXT NOT NULL,
      net_book_value TEXT NOT NULL,
      sale_proceeds TEXT NOT NULL DEFAULT '0.00',
      disposal_expenses TEXT NOT NULL DEFAULT '0.00',
      profit_loss_amount TEXT NOT NULL,
      currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
      buyer_or_vendor_name TEXT,
      invoice_reference TEXT,
      certificate_number TEXT,
      reason TEXT NOT NULL,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'RECORDED' CHECK (status IN ('DRAFT','RECORDED','APPROVED')),
      recorded_by_user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      buyback_policy_id INTEGER,
      buyback_rate_pct REAL,
      asset_age_years REAL,
      asset_age_months INTEGER,
      capitalized_cost_snapshot TEXT,
      UNIQUE(company_id, disposal_number)
    );

    CREATE TABLE IF NOT EXISTS buyback_policies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      policy_name TEXT NOT NULL DEFAULT 'Corporate Employee IT Asset Buyback Policy',
      min_age_years REAL NOT NULL DEFAULT 5.0,
      mid_tier_max_years REAL NOT NULL DEFAULT 6.0,
      tier_5_to_6_pct REAL NOT NULL DEFAULT 7.5,
      tier_over_6_pct REAL NOT NULL DEFAULT 5.0,
      effective_from TEXT NOT NULL,
      effective_to TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      change_reason TEXT NOT NULL,
      created_by_user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS asset_catalog_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      catalog_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      manufacturer TEXT NOT NULL,
      model TEXT NOT NULL,
      category_id INTEGER REFERENCES asset_categories(id),
      asset_class_id INTEGER REFERENCES asset_classes(id),
      specifications_json TEXT,
      benchmark_cost REAL NOT NULL DEFAULT 0.0,
      currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
      standard_useful_life_months INTEGER NOT NULL DEFAULT 36,
      preferred_vendor_id INTEGER REFERENCES vendors(id),
      image_url TEXT,
      notes TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS asset_alert_snoozes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      alert_type TEXT NOT NULL,
      snoozed_until TEXT NOT NULL,
      snoozed_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      UNIQUE(asset_id, alert_type)
    );

    -- Persistent Unified Alert Records (Asset Lifecycle, Master Contracts, Leases, IT Compliance, EAM PM)
    CREATE TABLE IF NOT EXISTS alert_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      alert_key TEXT NOT NULL UNIQUE,
      source_type TEXT NOT NULL CHECK (source_type IN ('ASSET', 'CONTRACT', 'ITAM_COMPLIANCE', 'EAM_SAFETY')),
      asset_domain TEXT NOT NULL DEFAULT 'SHARED' CHECK (asset_domain IN ('ITAM', 'EAM', 'SHARED')),
      asset_id INTEGER REFERENCES assets(id) ON DELETE CASCADE,
      contract_id INTEGER,
      alert_type TEXT NOT NULL,
      category_group TEXT NOT NULL CHECK (category_group IN ('CONTRACT', 'LIFECYCLE', 'AMC_WARRANTY', 'MAINTENANCE', 'COMPLIANCE')),
      severity TEXT NOT NULL CHECK (severity IN ('CRITICAL', 'WARNING', 'UPCOMING')),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      metric_label TEXT,
      metric_value TEXT,
      due_date TEXT,
      days_remaining INTEGER NOT NULL DEFAULT 0,
      action_type TEXT,
      action_label TEXT,
      metadata_json TEXT,
      workflow_status TEXT NOT NULL DEFAULT 'OPEN' CHECK (workflow_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'SNOOZED', 'RESOLVED', 'AUTO_RESOLVED')),
      assigned_to_user_id INTEGER REFERENCES users(id),
      acknowledged_by_user_id INTEGER REFERENCES users(id),
      acknowledged_at TEXT,
      snoozed_until TEXT,
      resolved_by_user_id INTEGER REFERENCES users(id),
      resolved_at TEXT,
      resolution_note TEXT,
      sla_hours INTEGER NOT NULL DEFAULT 72,
      sla_due_at TEXT NOT NULL,
      sla_breached INTEGER NOT NULL DEFAULT 0 CHECK (sla_breached IN (0, 1)),
      escalation_level INTEGER NOT NULL DEFAULT 0,
      escalated_at TEXT,
      escalated_to_user_id INTEGER REFERENCES users(id),
      first_detected_at TEXT NOT NULL,
      last_evaluated_at TEXT NOT NULL,
      as_of_date TEXT NOT NULL,
      is_active_condition INTEGER NOT NULL DEFAULT 1 CHECK (is_active_condition IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- Persistent Alert Triage & Escalation Audit Trail
    CREATE TABLE IF NOT EXISTS alert_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_id INTEGER NOT NULL REFERENCES alert_records(id) ON DELETE CASCADE,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      actor_user_id INTEGER REFERENCES users(id),
      actor_name TEXT NOT NULL,
      event_type TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Scheduled & Manual Alert Evaluation Run History
    CREATE TABLE IF NOT EXISTS alert_evaluation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER,
      trigger_type TEXT NOT NULL CHECK (trigger_type IN ('STARTUP', 'SCHEDULED', 'MANUAL')),
      triggered_by_user_id INTEGER REFERENCES users(id),
      as_of_date TEXT NOT NULL,
      total_detected INTEGER NOT NULL DEFAULT 0,
      new_alerts INTEGER NOT NULL DEFAULT 0,
      auto_resolved INTEGER NOT NULL DEFAULT 0,
      sla_escalated INTEGER NOT NULL DEFAULT 0,
      deduplicated_amc_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- Scheduled Report Definitions (Separated from Interactive Reports & Raw Extracts)
    CREATE TABLE IF NOT EXISTS scheduled_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      name TEXT NOT NULL,
      report_category TEXT NOT NULL CHECK (report_category IN ('RAW_EXTRACT', 'EXECUTIVE_REPORT', 'SIGN_OFF_PACK', 'AUDIT_EVIDENCE_PACK')),
      report_key TEXT NOT NULL,
      output_format TEXT NOT NULL DEFAULT 'XLSX' CHECK (output_format IN ('CSV', 'XLSX', 'JSON_MANIFEST')),
      asset_domain TEXT NOT NULL DEFAULT 'ALL' CHECK (asset_domain IN ('ALL', 'ITAM', 'EAM')),
      frequency TEXT NOT NULL DEFAULT 'WEEKLY' CHECK (frequency IN ('DAILY', 'WEEKLY', 'MONTHLY')),
      day_of_week INTEGER DEFAULT 1,
      day_of_month INTEGER DEFAULT 1,
      time_of_day TEXT NOT NULL DEFAULT '08:00',
      recipients_json TEXT NOT NULL DEFAULT '[]',
      filters_json TEXT NOT NULL DEFAULT '{}',
      is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
      last_run_at TEXT,
      last_run_status TEXT,
      next_run_at TEXT,
      created_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_report_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schedule_id INTEGER NOT NULL REFERENCES scheduled_reports(id) ON DELETE CASCADE,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      trigger_type TEXT NOT NULL CHECK (trigger_type IN ('SCHEDULED', 'MANUAL')),
      triggered_by_user_id INTEGER REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('COMPLETED', 'FAILED')),
      row_count INTEGER NOT NULL DEFAULT 0,
      artifact_filename TEXT,
      sha256_hash TEXT,
      summary_text TEXT,
      recipients_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- Transfer Notification Dispatcher Log
    CREATE TABLE IF NOT EXISTS transfer_notification_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      custody_event_id INTEGER REFERENCES asset_custody_events(id),
      recipient_email TEXT NOT NULL,
      recipient_type TEXT NOT NULL CHECK (recipient_type IN ('OLD_CUSTODIAN','NEW_CUSTODIAN','DEPARTMENT_HEAD','ADMIN')),
      subject TEXT NOT NULL,
      body_preview TEXT NOT NULL,
      sent_status TEXT NOT NULL DEFAULT 'DELIVERED',
      created_at TEXT NOT NULL
    );

    -- Income Tax Act Block-Wise Depreciation Schema
    CREATE TABLE IF NOT EXISTS income_tax_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      block_code TEXT NOT NULL UNIQUE,
      block_name TEXT NOT NULL,
      statutory_rate REAL NOT NULL, -- e.g. 0.40, 0.15, 0.10, 0.05, 0.25
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tax_block_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      category_id INTEGER NOT NULL REFERENCES asset_categories(id),
      tax_block_id INTEGER NOT NULL REFERENCES income_tax_blocks(id),
      created_at TEXT NOT NULL,
      UNIQUE(company_id, category_id)
    );

    -- Employee IT Asset Buyback Engine Schema
    CREATE TABLE IF NOT EXISTS employee_buyback_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      application_number TEXT NOT NULL UNIQUE,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      applied_by_user_id INTEGER NOT NULL REFERENCES users(id),
      capitalized_cost REAL NOT NULL,
      capitalization_date TEXT NOT NULL,
      age_months INTEGER NOT NULL,
      age_years REAL NOT NULL,
      valuation_percentage REAL NOT NULL, -- 0.075 for 5-6 yrs, 0.05 for > 6 yrs
      offer_price REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (
        status IN ('SUBMITTED','APPROVED_BY_HR','PAYMENT_RECEIVED','IT_CLEARED','DISPOSED','REJECTED','CANCELLED')
      ),
      rejection_reason TEXT,
      payment_reference TEXT,
      payment_date TEXT,
      it_clearance_by_user_id INTEGER REFERENCES users(id),
      it_clearance_at TEXT,
      data_sanitization_certificate TEXT,
      disposal_record_id INTEGER REFERENCES asset_disposals(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL UNIQUE,
      file_path TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      sha256_hash TEXT NOT NULL,
      backup_type TEXT NOT NULL DEFAULT 'MANUAL',
      scope TEXT NOT NULL DEFAULT 'FULL',
      includes_documents INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      metadata_json TEXT
    );

    CREATE TABLE IF NOT EXISTS backup_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      frequency TEXT NOT NULL,
      time_of_day TEXT NOT NULL DEFAULT '02:00',
      day_of_week INTEGER DEFAULT 1,
      day_of_month INTEGER DEFAULT 1,
      scope TEXT NOT NULL DEFAULT 'FULL',
      includes_documents INTEGER NOT NULL DEFAULT 1,
      retention_count INTEGER NOT NULL DEFAULT 7,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      last_run_status TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_security_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      session_timeout_minutes INTEGER NOT NULL DEFAULT 60,
      min_password_length INTEGER NOT NULL DEFAULT 8,
      require_special_char INTEGER NOT NULL DEFAULT 1,
      max_failed_logins INTEGER NOT NULL DEFAULT 5,
      lockout_duration_minutes INTEGER NOT NULL DEFAULT 15,
      emergency_maintenance_mode INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);

  // Seed default backup schedules and security settings
  try {
    const existingSched = db.prepare('SELECT COUNT(*) as count FROM backup_schedules').get() as any;
    if (!existingSched || existingSched.count === 0) {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO backup_schedules (frequency, time_of_day, day_of_week, day_of_month, scope, includes_documents, retention_count, is_enabled, next_run_at, created_at, updated_at)
        VALUES ('DAILY', '02:00', 1, 1, 'FULL', 1, 7, 1, 'Tomorrow at 02:00 UTC', ?, ?)
      `).run(now, now);
      db.prepare(`
        INSERT INTO backup_schedules (frequency, time_of_day, day_of_week, day_of_month, scope, includes_documents, retention_count, is_enabled, next_run_at, created_at, updated_at)
        VALUES ('WEEKLY', '03:30', 0, 1, 'FULL', 1, 4, 1, 'Sunday at 03:30 UTC', ?, ?)
      `).run(now, now);
      db.prepare(`
        INSERT INTO backup_schedules (frequency, time_of_day, day_of_week, day_of_month, scope, includes_documents, retention_count, is_enabled, next_run_at, created_at, updated_at)
        VALUES ('MONTHLY', '04:00', 0, 1, 'FULL', 1, 12, 0, '1st of Month at 04:00 UTC', ?, ?)
      `).run(now, now);
    }

    const existingSettings = db.prepare('SELECT COUNT(*) as count FROM system_security_settings').get() as any;
    if (!existingSettings || existingSettings.count === 0) {
      db.prepare(`
        INSERT INTO system_security_settings (id, session_timeout_minutes, min_password_length, require_special_char, max_failed_logins, lockout_duration_minutes, emergency_maintenance_mode, updated_at)
        VALUES (1, 60, 12, 1, 5, 15, 0, ?)
      `).run(new Date().toISOString());
    }

    const auditCount = (db.prepare('SELECT COUNT(*) as count FROM audit_logs').get() as any)?.count || 0;
    if (auditCount < 3) {
      const past1 = new Date(Date.now() - 3600000 * 2).toISOString();
      const past2 = new Date(Date.now() - 3600000 * 6).toISOString();
      const past3 = new Date(Date.now() - 86400000).toISOString();
      db.prepare(`
        INSERT INTO audit_logs (company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
        VALUES (1, 'SYSTEM', 1, 'LOGIN_SUCCESS', 1, ?, 'Administrator authenticated successfully via Local Database')
      `).run(past1);
      db.prepare(`
        INSERT INTO audit_logs (company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
        VALUES (1, 'ASSET', 1, 'CUSTODY_TRANSFER', 1, ?, 'Asset Dell Latitude 7440 issued to custodian Aarav Sharma')
      `).run(past2);
      db.prepare(`
        INSERT INTO audit_logs (company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason)
        VALUES (1, 'FINANCIAL_BOOK', 1, 'METHOD_CONFIG', 2, ?, 'Financial capitalization baseline validated for FY 2024-25')
      `).run(past3);
    }
  } catch (err) {
    console.error('Failed initializing backup schedules or security settings:', err);
  }

  // Migration: Ensure job_title exists on employees table
  try {
    db.exec('ALTER TABLE employees ADD COLUMN job_title TEXT;');
  } catch (e) {
    // Column already exists
  }

  // Migration: Ensure user_sessions has ip_address and user_agent
  try {
    db.exec('ALTER TABLE user_sessions ADD COLUMN ip_address TEXT;');
  } catch (e) {}
  try {
    db.exec('ALTER TABLE user_sessions ADD COLUMN user_agent TEXT;');
  } catch (e) {}

  // Ensure all assets have an authoritative financial profile (fixes missing depreciation modeling)
  try {
    const unprofiledAssets = db.prepare(`
      SELECT id, company_id, acquisition_cost, acquisition_date, capitalization_type, currency_code, operational_useful_life_months
      FROM assets
      WHERE id NOT IN (SELECT DISTINCT asset_id FROM asset_financial_profiles)
    `).all() as any[];

    if (unprofiledAssets.length > 0) {
      const insStmt = db.prepare(`
        INSERT INTO asset_financial_profiles (
          company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
          capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
          book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
          effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
        ) VALUES (
          ?, ?, 1, 1, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, 'NOMINAL_ANNUAL_DIV_12', 'NEXT_MONTH', 'PER_PERIOD',
          ?, 'Authoritative baseline financial profile auto-provisioned', 1, ?, 1, ?
        )
      `);

      const nowIso = new Date().toISOString();
      for (const a of unprofiledAssets) {
        const capDate = a.acquisition_date || nowIso.split('T')[0];
        const costNum = Number(a.acquisition_cost) || 50000;
        const residual = (costNum * 0.05).toFixed(2);
        const usefulLife = Number(a.operational_useful_life_months) || 60;
        const method = costNum >= 500000 ? 'WDV' : 'SLM';
        const wdvRate = method === 'WDV' ? '0.40' : null;

        insStmt.run(
          a.company_id || 1,
          a.id,
          capDate,
          capDate,
          a.capitalization_type || 'CAPITALIZED',
          String(costNum.toFixed(2)),
          a.currency_code || 'INR',
          residual,
          usefulLife,
          method,
          wdvRate,
          capDate,
          nowIso,
          nowIso
        );
      }
    }
  } catch (err) {
    console.error('Failed auto-provisioning missing financial profiles:', err);
  }

  // Clean up legacy dummy seeded sessions so only real authenticated logins appear
  try {
    db.prepare("DELETE FROM user_sessions WHERE session_token LIKE 'sess_inteva_%_live_%'").run();
  } catch (err) {
    // Ignore if not present
  }

  // Populate job_title from display_name if null
  try {
    db.prepare(`
      UPDATE employees
      SET job_title = 'Sr. Principal Architect', display_name = 'Aarav Sharma'
      WHERE employee_number = 'EMP-1001' AND (job_title IS NULL OR job_title = '')
    `).run();
    db.prepare(`
      UPDATE employees
      SET job_title = 'VP of Finance', display_name = 'Priya Nair'
      WHERE employee_number = 'EMP-1002' AND (job_title IS NULL OR job_title = '')
    `).run();
    db.prepare(`
      UPDATE employees
      SET job_title = 'Chief Asset Custodian', display_name = 'Vikram Mehta'
      WHERE employee_number = 'EMP-1003' AND (job_title IS NULL OR job_title = '')
    `).run();
    db.prepare(`
      UPDATE employees
      SET job_title = 'Lead Financial Controller', display_name = 'Ananya Rao'
      WHERE employee_number = 'EMP-1004' AND (job_title IS NULL OR job_title = '')
    `).run();
    db.prepare(`
      UPDATE employees
      SET job_title = 'Infrastructure Lead', display_name = 'Rohan Gupta'
      WHERE employee_number = 'EMP-1005' AND (job_title IS NULL OR job_title = '')
    `).run();
    db.prepare(`
      UPDATE employees
      SET job_title = 'Head of Technology', display_name = 'Kavita Krishnan'
      WHERE employee_number = 'EMP-2001' AND (job_title IS NULL OR job_title = '')
    `).run();
    db.prepare(`
      UPDATE employees
      SET job_title = 'Specialist / Associate'
      WHERE job_title IS NULL OR job_title = ''
    `).run();
  } catch (e) {
    // Ignore migration catch
  }

  // Ensure company-scoped unique indexes on assets for Tag and Serial Number
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_company_asset_tag 
      ON assets(company_id, asset_tag) 
      WHERE asset_tag IS NOT NULL AND asset_tag != '';
    `);
  } catch (err) {
    console.error('Warning creating idx_assets_company_asset_tag:', err);
  }

  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_company_mfg_serial 
      ON assets(company_id, manufacturer, serial_number) 
      WHERE serial_number IS NOT NULL AND serial_number != '' AND manufacturer IS NOT NULL AND manufacturer != '';
    `);
  } catch (err) {
    console.error('Warning creating idx_assets_company_mfg_serial:', err);
  }

  // Schema migrations for Employee Buyback module
  try {
    db.exec(`ALTER TABLE asset_categories ADD COLUMN eligible_for_buyback INTEGER NOT NULL DEFAULT 0;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE assets ADD COLUMN buyback_override_eligible INTEGER DEFAULT NULL;`);
  } catch (e) {}

  // Schema migrations for Income Tax Depreciation Block mapping
  try {
    db.exec(`ALTER TABLE asset_categories ADD COLUMN tax_block_id INTEGER REFERENCES income_tax_blocks(id);`);
  } catch (e) {}

  // Seed default IT categories as buyback eligible
  try {
    db.prepare(`
      UPDATE asset_categories
      SET eligible_for_buyback = 1
      WHERE code IN ('LAPTOP', 'DESKTOP', 'MONITOR', 'TABLET', 'MOBILE', 'IT-EQUIP')
         OR name LIKE '%Laptop%' OR name LIKE '%Desktop%' OR name LIKE '%Computer%' OR name LIKE '%Workstation%';
    `).run();
  } catch (e) {}

  // Seed Income Tax Depreciation Blocks (Section 32, Income Tax Act)
  try {
    const blockCount = (db.prepare('SELECT COUNT(*) as count FROM income_tax_blocks').get() as any).count;
    if (blockCount === 0) {
      const now = new Date().toISOString();
      const insertBlock = db.prepare(`
        INSERT INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
        VALUES (?, ?, ?, ?, 1, ?)
      `);
      insertBlock.run('BLOCK_COMPUTERS_40', 'Computers, Laptops & Software', 0.40, 'Computers including computer software and laptops as per Appendix I', now);
      insertBlock.run('BLOCK_PLANT_MACHINERY_15', 'Plant & Machinery (General)', 0.15, 'General plant, machinery, lab equipment, and test benches', now);
      insertBlock.run('BLOCK_BUILDINGS_COMMERCIAL_10', 'Buildings (Commercial / Offices)', 0.10, 'Office buildings, tech parks, and commercial factory premises', now);
      insertBlock.run('BLOCK_FURNITURE_FITTINGS_10', 'Furniture & Fittings', 0.10, 'Office furniture, fixtures, desks, electrical fittings', now);
      insertBlock.run('BLOCK_MOTOR_VEHICLES_15', 'Motor Vehicles (Commercial/Car)', 0.15, 'Motor cars, commercial vehicles, utility vehicles', now);
      insertBlock.run('BLOCK_INTANGIBLES_25', 'Intangible Assets', 0.25, 'Patents, copyrights, trademarks, licenses, franchises', now);
      insertBlock.run('BLOCK_RESIDENTIAL_BUILDINGS_5', 'Buildings (Residential)', 0.05, 'Buildings used mainly for residential purposes except hotels/boarding houses (Appendix I)', now);
      insertBlock.run('BLOCK_TEMP_STRUCTURES_40', 'Purely Temporary Erections', 0.40, 'Purely temporary erections such as wooden structures (Appendix I)', now);
      insertBlock.run('BLOCK_POLLUTION_ENERGY_40', 'Pollution Control & Energy Saving Devices', 0.40, 'Air/water pollution control equipment, solid waste recycling, renewable & energy-saving devices (Appendix I)', now);
      insertBlock.run('BLOCK_COMMERCIAL_HIRE_VEHICLES_30', 'Motor Buses, Lorries & Taxis (On Hire)', 0.30, 'Motor buses, motor lorries and motor taxis used in a business of running them on hire (Appendix I)', now);
    }

    // Map existing asset categories to default tax blocks
    const compBlock = db.prepare("SELECT id FROM income_tax_blocks WHERE block_code = 'BLOCK_COMPUTERS_40'").get() as any;
    const pmBlock = db.prepare("SELECT id FROM income_tax_blocks WHERE block_code = 'BLOCK_PLANT_MACHINERY_15'").get() as any;
    const ffBlock = db.prepare("SELECT id FROM income_tax_blocks WHERE block_code = 'BLOCK_FURNITURE_FITTINGS_10'").get() as any;

    if (compBlock) {
      db.prepare(`
        UPDATE asset_categories
        SET tax_block_id = ?
        WHERE tax_block_id IS NULL AND (code IN ('LAPTOP', 'DESKTOP', 'MONITOR', 'TABLET', 'MOBILE', 'IT-EQUIP')
           OR name LIKE '%Laptop%' OR name LIKE '%Desktop%' OR name LIKE '%Computer%');
      `).run(compBlock.id);
    }
    if (pmBlock) {
      db.prepare(`
        UPDATE asset_categories
        SET tax_block_id = ?
        WHERE tax_block_id IS NULL AND (code IN ('MACHINERY', 'TOOLING', 'EQUIPMENT', 'PLANT')
           OR name LIKE '%Machine%' OR name LIKE '%Plant%' OR name LIKE '%Tool%');
      `).run(pmBlock.id);
    }
    if (ffBlock) {
      db.prepare(`
        UPDATE asset_categories
        SET tax_block_id = ?
        WHERE tax_block_id IS NULL;
      `).run(ffBlock.id);
    }
  } catch (err) {
    console.error('Warning seeding income tax blocks:', err);
  }

  // Migrate existing asset_disposals table if CHECK constraint lacks 'BUYBACK'
  try {
    const dispMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='asset_disposals'").get() as { sql?: string } | undefined;
    if (dispMeta?.sql && !dispMeta.sql.includes("'BUYBACK'")) {
      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec('BEGIN TRANSACTION;');
      try {
        db.exec('ALTER TABLE asset_disposals RENAME TO asset_disposals_legacy_mig;');
        db.exec(`
          CREATE TABLE asset_disposals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL REFERENCES companies(id),
            asset_id INTEGER NOT NULL REFERENCES assets(id),
            disposal_number TEXT NOT NULL,
            disposal_type TEXT NOT NULL CHECK (disposal_type IN ('SALE','SCRAP','WRITE_OFF','DONATION','LOST_THEFT','BUYBACK')),
            disposal_date TEXT NOT NULL,
            gross_book_value TEXT NOT NULL,
            accumulated_depreciation TEXT NOT NULL,
            net_book_value TEXT NOT NULL,
            sale_proceeds TEXT NOT NULL DEFAULT '0.00',
            disposal_expenses TEXT NOT NULL DEFAULT '0.00',
            profit_loss_amount TEXT NOT NULL,
            currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
            buyer_or_vendor_name TEXT,
            invoice_reference TEXT,
            certificate_number TEXT,
            reason TEXT NOT NULL,
            notes TEXT,
            status TEXT NOT NULL DEFAULT 'RECORDED' CHECK (status IN ('DRAFT','RECORDED','APPROVED')),
            recorded_by_user_id INTEGER NOT NULL REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            buyback_policy_id INTEGER,
            buyback_rate_pct REAL,
            asset_age_years REAL,
            asset_age_months INTEGER,
            capitalized_cost_snapshot TEXT,
            UNIQUE(company_id, disposal_number)
          );
        `);
        db.exec(`
          INSERT INTO asset_disposals (
            id, company_id, asset_id, disposal_number, disposal_type, disposal_date,
            gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
            profit_loss_amount, currency_code, buyer_or_vendor_name, invoice_reference, certificate_number,
            reason, notes, status, recorded_by_user_id, created_at, updated_at
          )
          SELECT
            id, company_id, asset_id, disposal_number, disposal_type, disposal_date,
            gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
            profit_loss_amount, currency_code, buyer_or_vendor_name, invoice_reference, certificate_number,
            reason, notes, status, recorded_by_user_id, created_at, updated_at
          FROM asset_disposals_legacy_mig;
        `);
        db.exec('DROP TABLE asset_disposals_legacy_mig;');
        db.exec('COMMIT;');
      } catch (migErr) {
        db.exec('ROLLBACK;');
        console.error('Failed migrating asset_disposals for BUYBACK:', migErr);
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  } catch (e) {
    console.error('Warning checking asset_disposals migration:', e);
  }

  // Ensure buyback snapshot columns exist on asset_disposals
  try { db.exec('ALTER TABLE asset_disposals ADD COLUMN buyback_policy_id INTEGER;'); } catch {}
  try { db.exec('ALTER TABLE asset_disposals ADD COLUMN buyback_rate_pct REAL;'); } catch {}
  try { db.exec('ALTER TABLE asset_disposals ADD COLUMN asset_age_years REAL;'); } catch {}
  try { db.exec('ALTER TABLE asset_disposals ADD COLUMN asset_age_months INTEGER;'); } catch {}
  try { db.exec('ALTER TABLE asset_disposals ADD COLUMN capitalized_cost_snapshot TEXT;'); } catch {}

  seedInitialData();
  seedDisposalDataIfNeeded();
  seedCatalogItemsIfNeeded();
  seedMaintenanceFixturesIfNeeded();
  seedBuybackPolicyAndFixturesIfNeeded();
  ensureCorePerformanceIndexes();
}

/**
 * Creates targeted secondary indexes for high-frequency enterprise filters and joins.
 * Safe to run idempotently on every boot (IF NOT EXISTS).
 */
function ensureCorePerformanceIndexes() {
  const indexStatements = [
    'CREATE INDEX IF NOT EXISTS idx_assets_company_status ON assets(company_id, status);',
    'CREATE INDEX IF NOT EXISTS idx_assets_site ON assets(site_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_category ON assets(category_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_employee ON assets(assigned_employee_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_class ON assets(asset_class_id);',
    'CREATE INDEX IF NOT EXISTS idx_assets_vendor ON assets(acquisition_vendor_id);',
    'CREATE INDEX IF NOT EXISTS idx_afp_asset_effective ON asset_financial_profiles(asset_id, effective_from);',
    'CREATE INDEX IF NOT EXISTS idx_afp_company_book ON asset_financial_profiles(company_id, financial_book_id);',
    'CREATE INDEX IF NOT EXISTS idx_custody_asset_effective ON asset_custody_events(asset_id, effective_at);',
    'CREATE INDEX IF NOT EXISTS idx_movement_asset_effective ON asset_movement_history(asset_id, effective_at);',
    'CREATE INDEX IF NOT EXISTS idx_audit_company_occurred ON audit_logs(company_id, occurred_at);',
    'CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target_type, target_id);',
    'CREATE INDEX IF NOT EXISTS idx_docs_asset ON asset_documents(asset_id, deleted_at);',
    'CREATE INDEX IF NOT EXISTS idx_disposals_company_date ON asset_disposals(company_id, disposal_date);',
    'CREATE INDEX IF NOT EXISTS idx_disposals_asset ON asset_disposals(asset_id);',
    'CREATE INDEX IF NOT EXISTS idx_close_snapshots_close ON financial_close_snapshots(close_id, asset_id);',
    'CREATE INDEX IF NOT EXISTS idx_posting_lines_batch ON posting_batch_lines(posting_batch_id);',
    'CREATE INDEX IF NOT EXISTS idx_amc_renewals_asset ON asset_amc_renewals(asset_id, new_amc_end_date);',
    'CREATE INDEX IF NOT EXISTS idx_user_sessions_token ON user_sessions(session_token);',
    'CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, revoked_at);',
    'CREATE INDEX IF NOT EXISTS idx_phys_verif_asset ON physical_verifications(asset_id, verified_at);',
    'CREATE INDEX IF NOT EXISTS idx_phys_verif_campaign ON physical_verifications(campaign_id);',
    'CREATE INDEX IF NOT EXISTS idx_alert_records_company_status ON alert_records(company_id, workflow_status, severity);',
    'CREATE INDEX IF NOT EXISTS idx_alert_records_domain_cat ON alert_records(asset_domain, category_group, workflow_status);',
    'CREATE INDEX IF NOT EXISTS idx_alert_records_assignee ON alert_records(assigned_to_user_id, workflow_status);',
    'CREATE INDEX IF NOT EXISTS idx_alert_records_sla ON alert_records(sla_breached, escalation_level, sla_due_at);',
    'CREATE INDEX IF NOT EXISTS idx_alert_audit_alert ON alert_audit_logs(alert_id, created_at);',
    'CREATE INDEX IF NOT EXISTS idx_alert_runs_created ON alert_evaluation_runs(created_at DESC);',
    'CREATE INDEX IF NOT EXISTS idx_sched_reports_company ON scheduled_reports(company_id, is_enabled, next_run_at);',
    'CREATE INDEX IF NOT EXISTS idx_sched_report_runs_sched ON scheduled_report_runs(schedule_id, created_at DESC);',
  ];
  for (const stmt of indexStatements) {
    try {
      db.exec(stmt);
    } catch {
      // Ignore if an optional table/column has not been migrated yet
    }
  }
}

/**
 * Seeds initial reference data, test users, test assets, and fixtures
 */
function seedInitialData() {
  const currencyCount = (db.prepare('SELECT count(*) as count FROM currency_codes').get() as { count: number }).count;
  if (currencyCount > 0) return; // Already seeded

  const now = new Date().toISOString();

  // 1. Currencies
  const insertCurrency = db.prepare('INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES (?, ?, ?, 1)');
  insertCurrency.run('INR', 'Indian Rupee', 2);
  insertCurrency.run('USD', 'US Dollar', 2);
  insertCurrency.run('EUR', 'Euro', 2);
  insertCurrency.run('GBP', 'British Pound', 2);

  // 2. Companies
  const insertCompany = db.prepare('INSERT INTO companies (code, name, legal_name, base_currency_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  insertCompany.run('INBAN', 'Inteva Production Pvt. Ltd.', 'Inteva Products India Private Limited', 'INR', now, now);
  insertCompany.run('ZENITH', 'Zenith Infotech', 'Zenith Information Systems Pvt Ltd', 'INR', now, now);

  // 3. Sites
  const insertSite = db.prepare('INSERT INTO sites (company_id, code, name, city, state_region, country_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insertSite.run(1, 'BLR-ITC', 'Bangalore ITC', 'Bengaluru', 'Karnataka', 'IND', now, now);
  insertSite.run(1, 'PUN-PL1', 'Pune Plant 1', 'Pune', 'Maharashtra', 'IND', now, now);
  insertSite.run(1, 'PUN-PL2', 'Pune Plant 2', 'Pune', 'Maharashtra', 'IND', now, now);
  insertSite.run(2, 'HYD-TECH', 'Hyderabad Cyber Gateway', 'Hyderabad', 'Telangana', 'IND', now, now);

  // 4. Departments
  const insertDept = db.prepare('INSERT INTO departments (company_id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  insertDept.run(1, 'IT-ENG', 'Information Technology & Engineering', now, now);
  insertDept.run(1, 'FIN-ACC', 'Finance, Accounting & Treasury', now, now);
  insertDept.run(1, 'OPS-FAC', 'Operations & Facilities', now, now);
  insertDept.run(1, 'HR-TAL', 'Human Resources & Talent', now, now);
  insertDept.run(2, 'ENG-CLOUD', 'Cloud Architecture & DevOps', now, now);

  // 5. Employees
  const insertEmp = db.prepare('INSERT INTO employees (company_id, employee_number, first_name, last_name, display_name, email, department_id, site_id, employment_status, joined_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insertEmp.run(1, 'EMP-1001', 'Aarav', 'Sharma', 'Aarav Sharma (Sr. Principal Architect)', 'aarav.sharma@intevaproducts.com', 1, 1, 'ACTIVE', '2022-01-15', now, now);
  insertEmp.run(1, 'EMP-1002', 'Priya', 'Nair', 'Priya Nair (VP of Finance)', 'priya.nair@intevaproducts.com', 2, 2, 'ACTIVE', '2021-06-01', now, now);
  insertEmp.run(1, 'EMP-1003', 'Vikram', 'Mehta', 'Vikram Mehta (Chief Asset Custodian)', 'vikram.mehta@intevaproducts.com', 3, 1, 'ACTIVE', '2023-03-10', now, now);
  insertEmp.run(1, 'EMP-1004', 'Ananya', 'Rao', 'Ananya Rao (Lead Financial Controller)', 'ananya.rao@intevaproducts.com', 2, 2, 'ACTIVE', '2023-08-01', now, now);
  insertEmp.run(1, 'EMP-1005', 'Rohan', 'Gupta', 'Rohan Gupta (Infrastructure Lead)', 'rohan.gupta@intevaproducts.com', 1, 3, 'ACTIVE', '2024-02-15', now, now);
  insertEmp.run(2, 'EMP-2001', 'Kavita', 'Krishnan', 'Kavita Krishnan (Head of Technology)', 'kavita@zenith.tech', 5, 4, 'ACTIVE', '2022-11-01', now, now);

  // 6. Vendors
  const insertVendor = db.prepare('INSERT INTO vendors (scope_company_id, vendor_code, name, legal_name, tax_registration_number, contact_name, email, phone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insertVendor.run(null, 'VND-DELL', 'Dell Technologies India', 'Dell International Services India Pvt Ltd', '29AABCD1234E1Z1', 'Rajesh K', 'sales@dell.co.in', '+91 80 4455 6677', now, now);
  insertVendor.run(null, 'VND-APPLE', 'Apple India Enterprise', 'Apple India Private Limited', '29AABCA0001Q1Z5', 'Siddharth M', 'enterprise@apple.com', '+91 80 9988 7766', now, now);
  insertVendor.run(null, 'VND-CISCO', 'Cisco Systems Capital', 'Cisco Systems India Pvt Ltd', '29AABCC4321P1Z9', 'Deepak Verma', 'cisco-orders@cisco.com', '+91 80 6677 8899', now, now);
  insertVendor.run(null, 'VND-HERMAN', 'Herman Miller Seating', 'MillerKnoll India Pvt Ltd', '29AABCH5544K1Z0', 'Anita Deshmukh', 'contracts@hermanmiller.in', '+91 22 8899 0011', now, now);

  // 7. Asset Categories & Classes
  const insertCat = db.prepare('INSERT INTO asset_categories (code, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  insertCat.run('LAPTOP', 'Laptops & Mobile Workstations', 'Corporate laptops, ultrabooks, MacBooks, and field devices', now, now);
  insertCat.run('SERVER', 'Enterprise Servers & Blades', 'Rack servers, blade systems, virtualization hypervisors', now, now);
  insertCat.run('NETWORKING', 'Routers, Switches & Firewalls', 'Core routers, access switches, firewalls, Wi-Fi APs', now, now);
  insertCat.run('WORKSTATION', 'High-Performance Desktops', 'Engineering desktops, CAD workstations, GPU render rigs', now, now);
  insertCat.run('FURNITURE', 'Ergonomic Office Furniture', 'Executive desks, ergonomic chairs, conference tables', now, now);
  insertCat.run('VEHICLE', 'Company Vehicles & Logistics', 'Transport vans, executive fleet cars, utility trucks', now, now);

  const insertClass = db.prepare('INSERT INTO asset_classes (scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insertClass.run(null, 'CLS-IT-COMP', 'Computers & End-User IT', 36, '5.00', 'SLM', now, now);
  insertClass.run(null, 'CLS-DC-INFRA', 'Data Center & Network Infrastructure', 60, '5.00', 'WDV', now, now);
  insertClass.run(null, 'CLS-OFFICE-EQ', 'Office Fixtures & Heavy Furniture', 120, '10.00', 'SLM', now, now);
  insertClass.run(null, 'CLS-VEHICLES', 'Commercial Fleet Vehicles', 96, '15.00', 'WDV', now, now);

  // 8. Users (legacy optional fixture only — never uses static or bypassable password hashes)
  const makeDisabledHash = () => `DISABLED_RESET_REQUIRED$${crypto.randomBytes(24).toString('hex')}`;
  const insertUser = db.prepare('INSERT INTO users (company_id, employee_id, username, display_name, password_hash, role_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insertUser.run(1, 1, 'admin', 'Administrator (System & Security)', makeDisabledHash(), 'Administrator', now, now);
  insertUser.run(1, 2, 'finance_maker', 'Priya Nair (Finance - Maker / Preparer)', makeDisabledHash(), 'Finance', now, now);
  insertUser.run(1, 4, 'finance_checker', 'Ananya Rao (Finance - Checker / Approver)', makeDisabledHash(), 'Finance', now, now);
  insertUser.run(1, 3, 'asset_mgr', 'Vikram Mehta (Chief Asset Manager)', makeDisabledHash(), 'AssetManager', now, now);
  insertUser.run(1, 5, 'viewer', 'Rohan Gupta (Auditor / Viewer)', makeDisabledHash(), 'Viewer', now, now);

  // 9. Financial Books (Corporate Statutory book per company)
  const insertBook = db.prepare('INSERT INTO financial_books (company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insertBook.run(1, 'CORPORATE', 'Corporate Statutory Book (India)', 'STATUTORY', 'INR', 4, now, now);
  insertBook.run(2, 'CORPORATE', 'Corporate Statutory Book (Zenith)', 'STATUTORY', 'INR', 4, now, now);

  // 10. Sequences for asset number generation
  const insertSeq = db.prepare('INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at) VALUES (?, ?, ?, ?)');
  insertSeq.run(1, 'ASSET', 6, now);
  insertSeq.run(2, 'ASSET', 0, now);

  // 11. Initial Assets (including Golden Fixture candidates TV-1 through TV-6 from §10)
  const insertAsset = db.prepare(`
    INSERT INTO assets (
      id, company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
      serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
      acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
      capitalization_type, ownership_type, status, condition_code,
      warranty_start_date, warranty_end_date, amc_start_date, amc_end_date, amc_cost, amc_currency_code,
      operational_useful_life_months, current_location_text, notes,
      created_at, created_by_user_id, updated_at, updated_by_user_id
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?
    )
  `);

  const insertProfile = db.prepare(`
    INSERT INTO asset_financial_profiles (
      company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
      capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
      book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
      effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
  `);

  const insertCustody = db.prepare(`
    INSERT INTO asset_custody_events (
      company_id, asset_id, event_type, from_employee_id, to_employee_id,
      effective_at, return_condition, notes, actor_user_id, acknowledged_by_employee_id, acknowledged_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Asset 1: TV-1 (SLM 60 months, cost 123,453, residual 4,333, NEXT_MONTH)
  insertAsset.run(
    1, 1, 'INA-ACME-000001', 'TAG-ACME-01', 'Dell Precision 7780 Mobile Workstation', 'High-end engineering simulation laptop with NVIDIA RTX 5000 Ada GPU',
    1, 1, 'SN-DELL-883921', 'Dell', 'Precision 7780', 'blr-eng-aarav-ws', 1, 1, 1,
    1, 'PO-2025-0041', '2025-04-01', '123453.00', 'INR',
    'CAPITALIZED', 'OWNED', 'IN_USE', 'EXCELLENT',
    '2025-04-01', '2028-03-31', '2025-04-01', '2028-03-31', '12500.00', 'INR',
    60, 'Floor 4, Desk 412 (Engineering Wing)', 'Assigned to Principal Architect Aarav Sharma for CAD/simulation',
    now, 1, now, 1
  );
  insertProfile.run(
    1, 1, 1, 1, '2025-04-01', '2025-04-01',
    'CAPITALIZED', '123453.00', 'INR', '4333.00', 60,
    'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
    '2025-04-01', 'Initial capitalization on acquisition', 1, now, 3, now
  );
  insertCustody.run(1, 1, 'ISSUE', null, 1, '2025-04-02', 'GOOD', 'Delivered new in original packaging with charger and warranty card', 4, 1, '2025-04-02', now);

  // Asset 2: TV-2 (WDV 40% annual rate, cost 123,453, residual 4,333, NEXT_MONTH)
  insertAsset.run(
    2, 1, 'INA-ACME-000002', 'TAG-ACME-02', 'PowerEdge R760 Rack Server', 'Dual Intel Xeon Platinum, 512GB ECC DDR5 RAM, 10TB NVMe storage',
    2, 2, 'SN-SRV-994821', 'Dell', 'PowerEdge R760', 'del-dc-prod-db-01', 3, 1, 5,
    1, 'PO-2025-0042', '2025-04-01', '123453.00', 'INR',
    'CAPITALIZED', 'OWNED', 'IN_USE', 'EXCELLENT',
    '2025-04-01', '2028-03-31', '2025-04-01', '2028-03-31', '15000.00', 'INR',
    60, 'Rack R-14, Unit 22-24, Delhi DC Room A', 'Primary database server running production cluster',
    now, 1, now, 1
  );
  insertProfile.run(
    1, 2, 1, 1, '2025-04-01', '2025-04-01',
    'CAPITALIZED', '123453.00', 'INR', '4333.00', 60,
    'WDV', '0.40', 'NOMINAL_ANNUAL_DIV_12', 'NEXT_MONTH', 'PER_PERIOD',
    '2025-04-01', 'Initial capitalization (Data Center WDV Policy)', 1, now, 3, now
  );
  insertCustody.run(1, 2, 'ISSUE', null, 5, '2025-04-02', 'GOOD', 'Commissioned into Delhi DC Rack R-14', 4, 5, '2025-04-03', now);

  // Asset 3: TV-3 (SLM 24 months, residual 10,000, FULL_MONTH)
  insertAsset.run(
    3, 1, 'INA-ACME-000003', 'TAG-ACME-03', 'Apple MacBook Pro 16" M3 Max', '16-core CPU, 40-core GPU, 64GB Unified Memory, 1TB SSD Space Black',
    1, 1, 'SN-APL-C02K9981', 'Apple', 'MacBook Pro 16" M3 Max', 'mum-fin-priya-mbp', 2, 2, 2,
    2, 'PO-2025-0019', '2025-01-15', '80000.00', 'INR',
    'CAPITALIZED', 'OWNED', 'IN_USE', 'EXCELLENT',
    '2025-01-15', '2027-01-14', '2025-01-15', '2027-01-14', '9500.00', 'INR',
    24, 'Mumbai Office, Floor 8 Executive Suite', 'Executive workstation for VP Finance',
    now, 1, now, 1
  );
  insertProfile.run(
    1, 3, 1, 1, '2025-01-15', '2025-01-15',
    'CAPITALIZED', '80000.00', 'INR', '10000.00', 24,
    'SLM', null, null, 'FULL_MONTH', 'PER_PERIOD',
    '2025-01-15', 'Executive IT accelerated depreciation', 1, now, 3, now
  );
  insertCustody.run(1, 3, 'ISSUE', null, 2, '2025-01-16', 'GOOD', 'Handed over directly to Priya Nair with AppleCare+ documentation', 4, 2, '2025-01-16', now);

  // Asset 4: TV-4 (DAILY_PRORATA mid-month capitalization)
  insertAsset.run(
    4, 1, 'INA-ACME-000004', 'TAG-ACME-04', 'Cisco Catalyst 9300 48-Port Switch', '48x 10GbE SFP+ ports with redundant PoE+ power supplies',
    3, 2, 'SN-CSC-991100', 'Cisco', 'Catalyst 9300-48UXM', 'blr-hq-sw-core-01', 1, 1, 5,
    3, 'PO-2025-0088', '2025-06-15', '150000.00', 'INR',
    'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD',
    '2025-06-15', '2028-06-14', '2025-06-15', '2028-06-14', '18000.00', 'INR',
    36, 'Bengaluru HQ Server Room 101, Rack C', 'Core campus aggregation switch',
    now, 1, now, 1
  );
  insertProfile.run(
    1, 4, 1, 1, '2025-06-15', '2025-06-15',
    'CAPITALIZED', '150000.00', 'INR', '5000.00', 36,
    'SLM', null, null, 'DAILY_PRORATA', 'PER_PERIOD',
    '2025-06-15', 'Network infrastructure capital schedule', 1, now, 3, now
  );
  insertCustody.run(1, 4, 'ISSUE', null, 5, '2025-06-16', 'GOOD', 'Mounted in Server Room Rack C', 4, 5, '2025-06-16', now);

  // Asset 5: TV-5 (Zero residual value test, 24 months)
  insertAsset.run(
    5, 1, 'INA-ACME-000005', 'TAG-ACME-05', 'Herman Miller Aeron Ergonomic Chair', 'Fully adjustable arms, PostureFit SL, graphite frame',
    5, 3, 'SN-HM-778811', 'Herman Miller', 'Aeron Chair Size B', null, 1, 3, 3,
    4, 'PO-2024-0012', '2024-04-01', '50000.00', 'INR',
    'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD',
    '2024-04-01', '2036-03-31', null, null, null, null,
    24, 'Bengaluru HQ Asset Management Suite', 'Asset manager desk chair',
    now, 1, now, 1
  );
  insertProfile.run(
    1, 5, 1, 1, '2024-04-01', '2024-04-01',
    'CAPITALIZED', '50000.00', 'INR', '0.00', 24,
    'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
    '2024-04-01', 'Furniture schedule with zero residual target', 1, now, 3, now
  );
  insertCustody.run(1, 5, 'ISSUE', null, 3, '2024-04-02', 'GOOD', 'Allocated to Facilities suite', 4, 3, '2024-04-02', now);

  // Asset 6: TV-6 (Expensed asset: zero book depreciation per FR-E-010)
  insertAsset.run(
    6, 1, 'INA-ACME-000006', 'TAG-ACME-06', 'Logitech Rally Bar Mini Conference Camera', 'All-in-one 4K video conference bar for huddle rooms',
    1, 1, 'SN-LOGI-332211', 'Logitech', 'Rally Bar Mini', 'blr-conf-huddle-cam', 1, 3, null,
    1, 'PO-2025-0099', '2025-04-01', '12000.00', 'INR',
    'EXPENSED', 'OWNED', 'IN_STOCK', 'EXCELLENT',
    '2025-04-01', '2027-03-31', null, null, null, null,
    12, 'IT Storage Cabinet B-3', 'Low-value IT accessory expensed in current period',
    now, 1, now, 1
  );
  insertProfile.run(
    1, 6, 1, 1, '2025-04-01', '2025-04-01',
    'EXPENSED', '12000.00', 'INR', '0.00', 12,
    'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
    '2025-04-01', 'Expensed asset profile per revenue policy', 1, now, 3, now
  );

  // 12. Seed an initial Financial Year Close showing Maker-Checker and Status Lifecycle
  const insertClose = db.prepare(`
    INSERT INTO financial_year_closes (
      id, company_id, financial_book_id, period_start, period_end, fiscal_year, revision_number,
      status, prepared_by_user_id, submitted_at, approved_by_user_id, approved_at, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Historical Approved Close for FY 2024-25 (Prepared by user 2 [finance_maker], Approved by user 3 [finance_checker])
  insertClose.run(
    1, 1, 1, '2024-04-01', '2025-03-31', '2024-25', 1,
    'APPROVED', 2, '2025-04-05T10:00:00Z', 3, '2025-04-08T15:30:00Z',
    'Audited statutory financial year close for FY 2024-25 with signed management approvals.',
    '2025-04-05T09:00:00Z', '2025-04-08T15:30:00Z'
  );

  // Current Working Draft Close for FY 2025-26 (Prepared by user 2 [finance_maker])
  insertClose.run(
    2, 1, 1, '2025-04-01', '2026-03-31', '2025-26', 1,
    'DRAFT', 2, null, null, null,
    'Interim financial close for FY 2025-26 under active review by financial controllers.',
    now, now
  );

  // Close snapshots for the approved close FY 2024-25
  const insertSnapshot = db.prepare(`
    INSERT INTO financial_close_snapshots (
      company_id, financial_book_id, close_id, period_start, period_end, asset_id, profile_id,
      method, engine_version, opening_cost, opening_nbv, period_depreciation, adjustment_amount,
      accumulated_depreciation, closing_nbv, currency_code, snapshot_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertSnapshot.run(
    1, 1, 1, '2024-04-01', '2025-03-31', 5, 5,
    'SLM', '1.1.0-inasset-authoritative', '50000.00', '50000.00', '25000.00', '0.00',
    '25000.00', '25000.00', 'INR',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', '2025-04-08T15:30:00Z'
  );

  // Posting Batch for the approved close (Balanced: Dr Depreciation Expense / Cr Accumulated Depreciation)
  const insertBatch = db.prepare(`
    INSERT INTO posting_batches (
      id, company_id, financial_book_id, close_id, batch_number, revision_number,
      status, created_by_user_id, approved_by_user_id, created_at, approved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertBatch.run(1, 1, 1, 1, 'PB-2024-25-001', 1, 'RECORDED', 2, 3, '2025-04-08T15:30:00Z', '2025-04-08T15:35:00Z');

  const insertLine = db.prepare(`
    INSERT INTO posting_batch_lines (
      company_id, financial_book_id, close_id, posting_batch_id, line_number,
      asset_id, account_code, account_name, description, debit_amount, credit_amount, currency_code
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertLine.run(1, 1, 1, 1, 1, 5, 'GL-6100-DEP', 'Depreciation Expense (Furniture)', 'FY 2024-25 Depreciation - Herman Miller Chair', '25000.00', '0.00', 'INR');
  insertLine.run(1, 1, 1, 1, 2, 5, 'GL-1820-ACCDEP', 'Accumulated Depreciation (Furniture)', 'FY 2024-25 Acc Depreciation - Herman Miller Chair', '0.00', '25000.00', 'INR');

  // Sample Documents
  const insertDoc = db.prepare(`
    INSERT INTO asset_documents (
      company_id, asset_id, document_category, original_filename, storage_key,
      content_type, file_size_bytes, sha256_hash, document_date, notes,
      uploaded_by_user_id, uploaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertDoc.run(
    1, 1, 'INVOICE', 'Tax_Invoice_DELL_IN_88921.pdf', 'doc_inv_dell_88921.pdf',
    'application/pdf', 245120, 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
    '2025-04-01', 'Official tax invoice with GST breakdown and serial verification', 1, now
  );
  insertDoc.run(
    1, 1, 'WARRANTY_CERTIFICATE', 'Dell_ProSupport_Plus_Care_Pack.pdf', 'doc_warr_dell_88921.pdf',
    'application/pdf', 189400, 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1',
    '2025-04-01', '3-Year 24x7 Mission Critical ProSupport with Accidental Damage Protection', 1, now
  );
  insertDoc.run(
    1, 3, 'INVOICE', 'Apple_Store_Invoice_APL_0019.pdf', 'doc_inv_apple_0019.pdf',
    'application/pdf', 312000, 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2',
    '2025-01-15', 'Direct Apple India B2B invoice', 1, now
  );

  // Initial audit log entries
  const insertAudit = db.prepare(`
    INSERT INTO audit_logs (
      company_id, target_type, target_id, event_type, actor_user_id, occurred_at, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insertAudit.run(1, 'ASSET', 1, 'ASSET_REGISTERED', 1, now, 'Asset registered in core register with initial SLM financial profile');
  insertAudit.run(1, 'ASSET', 2, 'ASSET_REGISTERED', 1, now, 'Asset registered in core register with initial WDV financial profile');
  insertAudit.run(1, 'FINANCIAL_CLOSE', 1, 'CLOSE_APPROVED', 3, '2025-04-08T15:30:00Z', 'FY 2024-25 financial close approved by Lead Financial Controller');
}

/**
 * Seeds sample disposal data if none exist
 */
function seedDisposalDataIfNeeded() {
  const row = db.prepare('SELECT count(*) as count FROM asset_disposals').get() as { count: number };
  if (row && row.count > 0) return;

  const now = new Date().toISOString();

  // Ensure DISPOSAL sequence exists
  const hasSeq = db.prepare("SELECT count(*) as count FROM asset_number_sequences WHERE sequence_name = 'DISPOSAL'").get() as { count: number };
  if (!hasSeq || hasSeq.count === 0) {
    db.prepare("INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at) VALUES (1, 'DISPOSAL', 1, ?)").run(now);
  }

  // Create an obsolete asset that has been officially decommissioned
  const existingAsset7 = db.prepare("SELECT id FROM assets WHERE id = 7 OR asset_number LIKE '%000007'").get();
  let assetId = existingAsset7 ? (existingAsset7 as any).id : null;

  if (!assetId) {
    const res = db.prepare(`
      INSERT INTO assets (
        company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
        serial_number, manufacturer, model, site_id, department_id, assigned_employee_id,
        acquisition_date, acquisition_cost, currency_code, capitalization_type, ownership_type,
        status, condition_code, operational_useful_life_months, notes,
        created_at, created_by_user_id, updated_at, updated_by_user_id
      ) VALUES (
        1, 'INA-ACME-000007', 'TAG-ACME-07', 'Lenovo ThinkPad X1 Carbon Gen 7',
        'End-of-life developer laptop decommissioned and scrapped for e-waste recycling',
        1, 1, 'SN-LNV-X1C7-9912', 'Lenovo', 'ThinkPad X1 Carbon', 1, 1, null,
        '2021-04-01', '75000.00', 'INR', 'CAPITALIZED', 'OWNED',
        'DISPOSED', 'SCRAP', 36, 'Decommissioned following corporate 4-year lifecycle refresh policy',
        ?, 1, ?, 1
      )
    `).run(now, now);
    assetId = Number(res.lastInsertRowid);
  }

  // Insert sample disposal
  db.prepare(`
    INSERT INTO asset_disposals (
      company_id, asset_id, disposal_number, disposal_type, disposal_date,
      gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
      profit_loss_amount, currency_code, buyer_or_vendor_name, invoice_reference, certificate_number,
      reason, notes, status, recorded_by_user_id, created_at, updated_at
    ) VALUES (
      1, ?, 'DSP-ACME-000001', 'SCRAP', '2025-05-15',
      '75000.00', '71250.00', '3750.00', '5000.00', '250.00',
      '1000.00', 'INR', 'GreenTech E-Waste Recyclers Pvt Ltd', 'REC-GW-88219', 'EWASTE-CERT-2025-081',
      'End of useful economic life (48 months elapsed against 36 months schedule)',
      'Authorized by IT Asset Management Committee. Batteries neutralized and hard drives degaussed per ISO 27001.',
      'APPROVED', 1, ?, ?
    )
  `).run(assetId, now, now);
}

/**
 * Seeds standard hardware, equipment, factory machinery, and furniture catalog items
 */
function seedCatalogItemsIfNeeded() {
  const row = db.prepare('SELECT count(*) as count FROM asset_catalog_items').get() as { count: number };
  if (row && row.count > 0) return;

  const now = new Date().toISOString();

  const insert = db.prepare(`
    INSERT INTO asset_catalog_items (
      company_id, catalog_code, name, manufacturer, model, category_id, asset_class_id,
      specifications_json, benchmark_cost, currency_code, standard_useful_life_months,
      preferred_vendor_id, notes, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);

  const catalogItems = [
    {
      company_id: 1,
      catalog_code: 'CAT-IT-001',
      name: 'Apple MacBook Pro 16" M3 Max',
      manufacturer: 'Apple',
      model: 'MacBook Pro 16-inch (M3 Max)',
      category_id: 1, // Laptop
      asset_class_id: 1,
      specifications: {
        Processor: 'Apple M3 Max (16-core CPU, 40-core GPU)',
        Memory: '64 GB Unified Memory',
        Storage: '1 TB PCIe NVMe SSD',
        Display: '16.2" Liquid Retina XDR (3456x2234, 120Hz ProMotion)',
        Ports: '3x Thunderbolt 4, HDMI, MagSafe 3, SDXC Card Slot',
        OS: 'macOS Sequoia Enterprise',
        Weight: '2.16 kg',
      },
      benchmark_cost: 349900.0,
      currency_code: 'INR',
      standard_useful_life_months: 36,
      preferred_vendor_id: 2, // Apple India
      notes: 'Standard high-performance development workstation for Senior Engineering & Architecture teams.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-IT-002',
      name: 'Dell Precision 7780 Mobile Workstation',
      manufacturer: 'Dell',
      model: 'Precision 7780',
      category_id: 1, // Laptop
      asset_class_id: 1,
      specifications: {
        Processor: 'Intel Core i9-13950HX (24 cores, up to 5.5GHz)',
        Memory: '64 GB DDR5 5600MHz NECC',
        GPU: 'NVIDIA RTX 4000 Ada Generation (12 GB GDDR6)',
        Storage: '2 TB Gen 4 PCIe NVMe M.2 SSD',
        Display: '17.3" FHD (1920x1080) 500 nits, 99% DCI-P3',
        Ports: '2x Thunderbolt 4, 1x USB-C 3.2 Gen 2, 2x USB-A 3.2, RJ-45, HDMI 2.1',
        OS: 'Windows 11 Pro Enterprise',
      },
      benchmark_cost: 285000.0,
      currency_code: 'INR',
      standard_useful_life_months: 36,
      preferred_vendor_id: 1, // Dell
      notes: 'CAD/CAM engineering and heavy 3D simulation certified workstation.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-IT-003',
      name: 'Dell UltraSharp 32" 4K USB-C Hub Monitor (U3223QE)',
      manufacturer: 'Dell',
      model: 'UltraSharp U3223QE',
      category_id: 5, // Office Equipment / Display
      asset_class_id: 1,
      specifications: {
        Panel: '31.5" IPS Black Technology (4K 3840x2160 @ 60Hz)',
        Color: '100% sRGB, 98% DCI-P3, HDR 400',
        Connectivity: 'USB-C (90W Power Delivery), DisplayPort 1.4, HDMI 2.0, RJ45 Ethernet Hub',
        Features: 'Built-in KVM switch, Height/Tilt/Swivel/Pivot adjustable stand',
      },
      benchmark_cost: 68500.0,
      currency_code: 'INR',
      standard_useful_life_months: 48,
      preferred_vendor_id: 1,
      notes: 'Standard dual-monitor and docking station monitor for executive and engineering desks.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-IT-004',
      name: 'Cisco Catalyst 9300 48-Port PoE+ Managed Switch',
      manufacturer: 'Cisco',
      model: 'Catalyst C9300-48P-A',
      category_id: 3, // Network Equipment
      asset_class_id: 1,
      specifications: {
        Ports: '48x 10/100/1000 Gigabit Ethernet with PoE+ (740W power budget)',
        Uplinks: 'Modular Uplinks (supports 4x 10G SFP+ or 2x 40G QSFP+)',
        Stacking: 'StackWise-480 (480 Gbps stacking bandwidth)',
        Security: 'Cisco TrustSec, MACsec-256 encryption, Encrypted Traffic Analytics',
        Power: 'Dual redundant hot-swappable 1100W AC power supplies',
      },
      benchmark_cost: 540000.0,
      currency_code: 'INR',
      standard_useful_life_months: 60,
      preferred_vendor_id: 3, // Cisco
      notes: 'Standard access-layer distribution switch for campus and data centers.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-MFG-001',
      name: 'Haas VF-2 3-Axis Vertical CNC Machining Center',
      manufacturer: 'Haas Automation',
      model: 'VF-2 High-Precision',
      category_id: 4, // Production Machinery
      asset_class_id: 2,
      specifications: {
        Travels: 'X: 30" (762 mm), Y: 16" (406 mm), Z: 20" (508 mm)',
        Spindle: '40-Taper, 30 hp (22.4 kW) Vector Drive, 8,100 RPM',
        ToolChanger: '20-station carousel automatic tool changer',
        TableSize: '36" x 14" (914 x 356 mm), Max weight on table 1,500 lb (680 kg)',
        PowerRequirement: '3-Phase 354-488 VAC, 50/60 Hz',
        Control: 'Haas Next-Gen Control (NGC) with touch color screen and Ethernet',
      },
      benchmark_cost: 4200000.0,
      currency_code: 'INR',
      standard_useful_life_months: 120,
      preferred_vendor_id: null,
      notes: 'Heavy industrial production machining center for rapid prototyping and factory milling.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-MFG-002',
      name: 'FANUC CRX-10iA Collaborative Robot Arm (Cobot)',
      manufacturer: 'FANUC',
      model: 'CRX-10iA',
      category_id: 4, // Production Machinery
      asset_class_id: 2,
      specifications: {
        Payload: '10 kg capacity',
        Reach: '1,249 mm radial reach',
        DegreesOfFreedom: '6 articulated axes',
        Repeatability: '+/- 0.04 mm precision',
        SafetyRating: 'ISO 10218-1 & ISO/TS 15066 safety certified collaborative operation (no fence required)',
        Protection: 'IP67 dust and washdown proof enclosure',
      },
      benchmark_cost: 2950000.0,
      currency_code: 'INR',
      standard_useful_life_months: 96,
      preferred_vendor_id: null,
      notes: 'Flexible automated pick-and-place, machine tending, and inspection robotic arm.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-TOL-001',
      name: 'Mitutoyo Digimatic Precision Inspection Gauge Set',
      manufacturer: 'Mitutoyo',
      model: 'Digimatic Pro Toolset 500-196-30',
      category_id: 4, // Tooling & Machinery
      asset_class_id: 2,
      specifications: {
        Range: 'Calipers 0-150mm (0-6"), Micrometer 0-25mm',
        Resolution: '0.01 mm / 0.0005" digital display',
        Accuracy: '+/- 0.02 mm calibration certified',
        DataOutput: 'SPC Digimatic cable interface to quality ERP database',
        IPRating: 'IP67 coolant and oil resistance',
      },
      benchmark_cost: 48500.0,
      currency_code: 'INR',
      standard_useful_life_months: 60,
      preferred_vendor_id: null,
      notes: 'Factory quality control and metrology lab standard measurement equipment.',
    },
    {
      company_id: 1,
      catalog_code: 'CAT-FAC-001',
      name: 'Herman Miller Aeron Ergonomic Task Chair',
      manufacturer: 'Herman Miller',
      model: 'Aeron Remastered Size B',
      category_id: 5, // Office Furniture / Equipment
      asset_class_id: 3,
      specifications: {
        Material: 'Pellicle 8Z breathable suspension elastomer mesh',
        Support: 'PostureFit SL dual-pad adjustable sacral and lumbar support',
        Adjustments: 'Fully adjustable arms (height, depth, pivot), forward tilt limiter',
        Finish: 'Graphite frame and base with dual-surface quiet casters',
        Warranty: '12-Year 24/7 multi-shift factory warranty',
      },
      benchmark_cost: 112000.0,
      currency_code: 'INR',
      standard_useful_life_months: 144,
      preferred_vendor_id: 4, // Herman Miller
      notes: 'Standard ergonomic seating across all corporate headquarters offices and research labs.',
    },
  ];

  for (const item of catalogItems) {
    insert.run(
      item.company_id,
      item.catalog_code,
      item.name,
      item.manufacturer,
      item.model,
      item.category_id,
      item.asset_class_id,
      JSON.stringify(item.specifications),
      item.benchmark_cost,
      item.currency_code,
      item.standard_useful_life_months,
      item.preferred_vendor_id,
      item.notes,
      now,
      now
    );
  }
}

/**
 * Seeds factory machinery and maintenance test assets to demonstrate
 * End-of-Life (EOL), expired AMC, imminent AMC renewal, and calibration cycles.
 */
function seedMaintenanceFixturesIfNeeded() {
  const now = new Date().toISOString();

  // 1. Ensure Categories for Machinery & Tools exist
  try {
    const hasMachinery = db.prepare("SELECT id FROM asset_categories WHERE code = 'MACHINERY'").get();
    if (!hasMachinery) {
      db.prepare(`
        INSERT INTO asset_categories (code, name, description, created_at, updated_at)
        VALUES ('MACHINERY', 'Industrial Machinery & CNC', 'Heavy production machinery, vertical machining centers, and robotic automation', ?, ?)
      `).run(now, now);
    }

    const hasTools = db.prepare("SELECT id FROM asset_categories WHERE code = 'TOOLS'").get();
    if (!hasTools) {
      db.prepare(`
        INSERT INTO asset_categories (code, name, description, created_at, updated_at)
        VALUES ('TOOLS', 'Precision Tooling & Metrology', 'High-accuracy calibration gauges, micrometers, and quality testing tools', ?, ?)
      `).run(now, now);
    }
  } catch (e) {
    // Already exists
  }

  // Get category IDs
  const machineryCat = db.prepare("SELECT id FROM asset_categories WHERE code = 'MACHINERY'").get() as any;
  const toolsCat = db.prepare("SELECT id FROM asset_categories WHERE code = 'TOOLS'").get() as any;
  const laptopCat = db.prepare("SELECT id FROM asset_categories WHERE code = 'LAPTOP'").get() as any;

  const machineryCatId = machineryCat ? machineryCat.id : 4;
  const toolsCatId = toolsCat ? toolsCat.id : 4;
  const laptopCatId = laptopCat ? laptopCat.id : 1;

  // 2. Ensure Asset 8 (Haas VF-2 CNC Milling Center - EOL Overdue & AMC Expired)
  const hasAsset8 = db.prepare("SELECT id FROM assets WHERE id = 8 OR asset_number LIKE '%000008'").get();
  if (!hasAsset8) {
    const res8 = db.prepare(`
      INSERT INTO assets (
        id, company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
        serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
        acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
        capitalization_type, ownership_type, status, condition_code,
        warranty_start_date, warranty_end_date, amc_start_date, amc_end_date, amc_cost, amc_currency_code,
        operational_useful_life_months, current_location_text, notes,
        created_at, created_by_user_id, updated_at, updated_by_user_id
      ) VALUES (
        8, 1, 'INA-INBAN-000008', 'TAG-INBAN-08', 'Haas VF-2 Vertical CNC Machining Center',
        'Heavy industrial 3-axis CNC vertical milling center for factory precision parts fabrication',
        ?, 2, 'SN-HAAS-VF2-4418', 'Haas Automation', 'VF-2 High-Precision', 'cnc-shopfloor-01', 3, 3, 3,
        null, 'PO-2021-0012', '2021-04-01', '4200000.00', 'INR',
        'CAPITALIZED', 'OWNED', 'IN_USE', 'FAIR',
        '2021-04-01', '2023-03-31', '2025-09-01', '2026-08-31', '145000.00', 'INR',
        60, 'Pune Plant 2, Machine Shop Bay 2', 'Operating beyond original 60-month useful life. AMC expired on 31-Aug-2026.',
        ?, 1, ?, 1
      )
    `).run(machineryCatId, now, now);

    // Profile for Asset 8
    db.prepare(`
      INSERT INTO asset_financial_profiles (
        company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
        capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
        book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
      ) VALUES (
        1, 8, 1, 1, '2021-04-01', '2021-04-01',
        'CAPITALIZED', '4200000.00', 'INR', '210000.00', 60,
        'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
        '2021-04-01', 'Capitalized machine tool profile', 1, ?, 3, ?
      )
    `).run(now, now);
  }

  // 3. Ensure Asset 9 (FANUC CRX-10iA Cobot - AMC Renewal Imminent in 16 days)
  const hasAsset9 = db.prepare("SELECT id FROM assets WHERE id = 9 OR asset_number LIKE '%000009'").get();
  if (!hasAsset9) {
    db.prepare(`
      INSERT INTO assets (
        id, company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
        serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
        acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
        capitalization_type, ownership_type, status, condition_code,
        warranty_start_date, warranty_end_date, amc_start_date, amc_end_date, amc_cost, amc_currency_code,
        operational_useful_life_months, current_location_text, notes,
        created_at, created_by_user_id, updated_at, updated_by_user_id
      ) VALUES (
        9, 1, 'INA-INBAN-000009', 'TAG-INBAN-09', 'FANUC CRX-10iA Collaborative Robot Arm',
        '6-axis articulated collaborative robot arm for high-speed assembly and quality inspection',
        ?, 2, 'SN-FANUC-CRX-8819', 'FANUC', 'CRX-10iA Cobot', 'robot-arm-blr-01', 1, 1, 5,
        null, 'PO-2023-0091', '2023-11-15', '2950000.00', 'INR',
        'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD',
        '2023-11-15', '2024-11-14', '2025-11-21', '2026-11-20', '98000.00', 'INR',
        48, 'Bangalore ITC Automation R&D Cell 3', 'Annual comprehensive maintenance contract expiring 20-Nov-2026. Renewal quotes pending.',
        ?, 1, ?, 1
      )
    `).run(machineryCatId, now, now);

    db.prepare(`
      INSERT INTO asset_financial_profiles (
        company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
        capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
        book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
      ) VALUES (
        1, 9, 1, 1, '2023-11-15', '2023-11-15',
        'CAPITALIZED', '2950000.00', 'INR', '147500.00', 48,
        'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
        '2023-11-15', 'Capitalized robotic automation fixture', 1, ?, 3, ?
      )
    `).run(now, now);
  }

  // 4. Ensure Asset 10 (Mitutoyo Metrology Toolset - Calibration & Service Due)
  const hasAsset10 = db.prepare("SELECT id FROM assets WHERE id = 10 OR asset_number LIKE '%000010'").get();
  if (!hasAsset10) {
    db.prepare(`
      INSERT INTO assets (
        id, company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
        serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
        acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
        capitalization_type, ownership_type, status, condition_code,
        warranty_start_date, warranty_end_date, amc_start_date, amc_end_date, amc_cost, amc_currency_code,
        operational_useful_life_months, current_location_text, notes,
        created_at, created_by_user_id, updated_at, updated_by_user_id
      ) VALUES (
        10, 1, 'INA-INBAN-000010', 'TAG-INBAN-10', 'Mitutoyo Digimatic Precision Toolset',
        'ISO-17025 accredited digital caliper and micrometer metrology set with wireless SPC data transmitter',
        ?, 2, 'SN-MITU-500-196', 'Mitutoyo', 'Digimatic Pro Toolset', null, 1, 3, 3,
        null, 'PO-2024-0044', '2024-05-15', '48500.00', 'INR',
        'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD',
        '2024-05-15', '2025-05-14', null, null, null, null,
        36, 'Bengaluru Metrology Lab, Locker Q-14', 'Bi-annual precision recalibration cycle due.',
        ?, 1, ?, 1
      )
    `).run(toolsCatId, now, now);

    db.prepare(`
      INSERT INTO asset_financial_profiles (
        company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
        capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
        book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
      ) VALUES (
        1, 10, 1, 1, '2024-05-15', '2024-05-15',
        'CAPITALIZED', '48500.00', 'INR', '2425.00', 36,
        'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
        '2024-05-15', 'Precision inspection tooling capital schedule', 1, ?, 3, ?
      )
    `).run(now, now);
  }

  // Update sequence last_value to at least 10
  try {
    db.prepare("UPDATE asset_number_sequences SET last_value = MAX(last_value, 10) WHERE sequence_name = 'ASSET'").run();
  } catch (e) {}

  // Initialize Physical Verification schema
  db.exec(`
    CREATE TABLE IF NOT EXISTS verification_policies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      policy_name TEXT NOT NULL,
      frequency_code TEXT NOT NULL CHECK (frequency_code IN ('MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'ANNUALLY', 'CUSTOM')),
      frequency_months INTEGER NOT NULL DEFAULT 12,
      grace_period_days INTEGER NOT NULL DEFAULT 15,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      site_id INTEGER REFERENCES sites(id),
      category_id INTEGER REFERENCES asset_categories(id),
      is_mandatory INTEGER NOT NULL DEFAULT 1,
      requires_photo INTEGER NOT NULL DEFAULT 1,
      requires_gps INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verification_campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_number TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      site_id INTEGER REFERENCES sites(id),
      category_id INTEGER REFERENCES asset_categories(id),
      policy_id INTEGER REFERENCES verification_policies(id),
      status TEXT NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'PAUSED', 'RECONCILING', 'COMPLETED', 'CANCELLED')) DEFAULT 'ACTIVE',
      start_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      assigned_officer_id INTEGER REFERENCES users(id),
      total_assets INTEGER NOT NULL DEFAULT 0,
      verified_count INTEGER NOT NULL DEFAULT 0,
      discrepancies_count INTEGER NOT NULL DEFAULT 0,
      closed_at TEXT,
      closed_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      created_by_user_id INTEGER NOT NULL REFERENCES users(id),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verification_campaign_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id INTEGER NOT NULL REFERENCES verification_campaigns(id) ON DELETE CASCADE,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'VERIFIED', 'DISCREPANCY', 'NOT_FOUND')) DEFAULT 'PENDING',
      verified_at TEXT,
      verified_by_user_id INTEGER REFERENCES users(id),
      self_verified_at TEXT,
      self_verified_by_employee_id INTEGER REFERENCES employees(id),
      self_verification_status TEXT CHECK (self_verification_status IN ('PENDING', 'CONFIRMED', 'DISCREPANCY_REPORTED')) DEFAULT 'PENDING',
      notes TEXT,
      UNIQUE(campaign_id, asset_id)
    );

    CREATE TABLE IF NOT EXISTS physical_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER NOT NULL REFERENCES assets(id),
      campaign_id INTEGER REFERENCES verification_campaigns(id),
      verification_type TEXT NOT NULL CHECK (verification_type IN ('PHYSICAL_INSPECTION', 'BARCODE_SCAN', 'QR_SCAN', 'RFID', 'EMPLOYEE_SELF_DECLARATION')),
      verifier_user_id INTEGER NOT NULL REFERENCES users(id),
      verified_at TEXT NOT NULL,
      location_id INTEGER REFERENCES sites(id),
      location_verified INTEGER NOT NULL DEFAULT 1,
      custodian_verified INTEGER NOT NULL DEFAULT 1,
      condition_verified TEXT NOT NULL DEFAULT 'GOOD',
      is_damaged INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL CHECK (outcome IN ('MATCHED', 'DISCREPANCY')) DEFAULT 'MATCHED',
      photo_url TEXT,
      remarks TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verification_discrepancies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER REFERENCES assets(id),
      campaign_id INTEGER REFERENCES verification_campaigns(id),
      discrepancy_number TEXT NOT NULL UNIQUE,
      discrepancy_type TEXT NOT NULL CHECK (discrepancy_type IN ('ASSET_NOT_FOUND', 'LOCATION_MISMATCH', 'CUSTODIAN_MISMATCH', 'CONDITION_MISMATCH', 'DAMAGED', 'UNREGISTERED_ASSET', 'DUPLICATE_TAG')),
      severity TEXT NOT NULL CHECK (severity IN ('CRITICAL', 'MAJOR', 'MINOR')) DEFAULT 'MAJOR',
      description TEXT NOT NULL,
      expected_value TEXT,
      found_value TEXT,
      status TEXT NOT NULL CHECK (status IN ('OPEN', 'INVESTIGATING', 'RESOLVED', 'WRITTEN_OFF')) DEFAULT 'OPEN',
      assigned_to_user_id INTEGER REFERENCES users(id),
      resolution_type TEXT CHECK (resolution_type IN ('RECONCILED_RECORD_UPDATED', 'FOUND_AND_CONFIRMED', 'REPAIR_INITIATED', 'DISPOSAL_WRITEOFF', 'FALSE_ALARM')),
      resolution_notes TEXT,
      resolved_at TEXT,
      resolved_by_user_id INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL,
      created_by_user_id INTEGER NOT NULL REFERENCES users(id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_asset_number_unique ON assets(asset_number);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_tag_unique ON assets(asset_tag) WHERE asset_tag IS NOT NULL AND asset_tag != '';

    CREATE TABLE IF NOT EXISTS user_preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      preference_key TEXT NOT NULL,
      preference_value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, preference_key)
    );

    CREATE TABLE IF NOT EXISTS category_accounting_class_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL REFERENCES asset_categories(id) ON DELETE CASCADE,
      asset_class_id INTEGER NOT NULL REFERENCES asset_classes(id) ON DELETE CASCADE,
      is_default INTEGER NOT NULL DEFAULT 0,
      UNIQUE(category_id, asset_class_id)
    );

    CREATE TABLE IF NOT EXISTS asset_custom_field_definitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
      category_id INTEGER REFERENCES asset_categories(id) ON DELETE CASCADE,
      field_key TEXT NOT NULL,
      field_label TEXT NOT NULL,
      field_type TEXT NOT NULL CHECK (field_type IN ('text', 'number', 'date', 'select', 'boolean')),
      options_json TEXT,
      is_required INTEGER NOT NULL DEFAULT 0,
      display_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(company_id, field_key)
    );

    CREATE TABLE IF NOT EXISTS asset_amc_renewals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id INTEGER NOT NULL REFERENCES companies(id),
      asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
      contract_number TEXT,
      amc_vendor_id INTEGER REFERENCES vendors(id),
      previous_amc_start_date TEXT,
      previous_amc_end_date TEXT,
      previous_amc_cost TEXT,
      new_amc_start_date TEXT NOT NULL,
      new_amc_end_date TEXT NOT NULL,
      amc_cost TEXT NOT NULL DEFAULT '0.00',
      currency_code TEXT NOT NULL DEFAULT 'INR',
      renewal_duration_months INTEGER,
      sla_terms TEXT,
      po_number TEXT,
      invoice_number TEXT,
      notes TEXT,
      renewed_by_user_id INTEGER NOT NULL REFERENCES users(id),
      renewed_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

/**
 * Seeds configurable Employee IT Asset Buyback policies per company and realistic
 * aged IT assets spanning <5 yrs, 5-6 yrs inclusive (7.5%), and >6 yrs (5.0%) brackets.
 */
function seedBuybackPolicyAndFixturesIfNeeded() {
  const now = new Date().toISOString();

  // 1. Ensure WORKSTATION category is also buyback-eligible alongside LAPTOP
  try {
    db.prepare(`
      UPDATE asset_categories
      SET eligible_for_buyback = 1
      WHERE code IN ('LAPTOP', 'DESKTOP', 'MONITOR', 'TABLET', 'MOBILE', 'IT-EQUIP', 'WORKSTATION')
         OR name LIKE '%Laptop%' OR name LIKE '%Desktop%' OR name LIKE '%Workstation%';
    `).run();
  } catch {}

  // 2. Seed baseline configurable buyback policy for every active company that lacks one
  try {
    const companiesList = db.prepare('SELECT id, name FROM companies').all() as { id: number; name: string }[];
    const checkPolicy = db.prepare('SELECT id FROM buyback_policies WHERE company_id = ? LIMIT 1');
    const insertPolicy = db.prepare(`
      INSERT INTO buyback_policies (
        company_id, policy_name, min_age_years, mid_tier_max_years,
        tier_5_to_6_pct, tier_over_6_pct, effective_from, effective_to,
        is_active, change_reason, created_by_user_id, created_at
      ) VALUES (?, ?, 5.0, 6.0, 7.5, 5.0, '2024-04-01', NULL, 1, ?, 1, ?)
    `);
    const insertAudit = db.prepare(`
      INSERT INTO audit_logs (
        company_id, target_type, target_id, event_type, actor_user_id, occurred_at, after_json, reason
      ) VALUES (?, 'BUYBACK_POLICY', ?, 'POLICY_INITIALIZED', 1, ?, ?, ?)
    `);

    for (const c of companiesList) {
      const existing = checkPolicy.get(c.id);
      if (!existing) {
        const reason = 'Approved corporate IT asset buyback pricing schedule (<5 yrs: Not Eligible, 5-6 yrs inclusive: 7.5%, >6 yrs: 5.0% of original capitalized cost)';
        const res = insertPolicy.run(c.id, 'Approved Employee IT Asset Buyback Policy', reason, now);
        const polId = Number(res.lastInsertRowid);
        insertAudit.run(
          c.id,
          polId,
          now,
          JSON.stringify({
            min_age_years: 5.0,
            mid_tier_max_years: 6.0,
            tier_5_to_6_pct: 7.5,
            tier_over_6_pct: 5.0,
            effective_from: '2024-04-01',
          }),
          reason
        );
      }
    }
  } catch (err) {
    console.error('Failed seeding default buyback_policies:', err);
  }

  // 3. Seed aged IT laptop/workstation fixtures so all buyback brackets are demonstrable
  try {
    const laptopCat = db.prepare("SELECT id FROM asset_categories WHERE code = 'LAPTOP'").get() as { id: number } | undefined;
    const laptopCatId = laptopCat?.id || 1;

    // Asset 11: ~5.5 years old laptop (5-6 years inclusive => 7.5%)
    const has11 = db.prepare("SELECT id FROM assets WHERE asset_number = 'INA-INBAN-000011'").get();
    if (!has11) {
      const res11 = db.prepare(`
        INSERT INTO assets (
          company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
          serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
          acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
          capitalization_type, ownership_type, status, condition_code,
          warranty_start_date, warranty_end_date, operational_useful_life_months, current_location_text, notes,
          created_at, created_by_user_id, updated_at, updated_by_user_id
        ) VALUES (
          1, 'INA-INBAN-000011', 'TAG-INBAN-11', 'Lenovo ThinkPad T14s Gen 2',
          'Corporate engineering ultrabook eligible in the 5 to 6 years inclusive buyback tier',
          ?, 1, 'SN-LNV-T14S-5510', 'Lenovo', 'ThinkPad T14s Gen 2', 'blr-eng-rohan-lt', 1, 1, 5,
          1, 'PO-2021-0218', '2021-05-10', '96000.00', 'INR',
          'CAPITALIZED', 'OWNED', 'IN_USE', 'GOOD',
          '2021-05-10', '2024-05-09', 48, 'Bangalore ITC, Wing B Desk 204', 'Seeded 5.5-year IT asset for buyback eligibility assessment',
          ?, 1, ?, 1
        )
      `).run(laptopCatId, now, now);
      const id11 = Number(res11.lastInsertRowid);
      db.prepare(`
        INSERT INTO asset_financial_profiles (
          company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
          capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
          book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
          effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
        ) VALUES (
          1, ?, 1, 1, '2021-05-10', '2021-05-10',
          'CAPITALIZED', '96000.00', 'INR', '4800.00', 48,
          'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
          '2021-05-10', 'Initial capitalization on procurement', 1, ?, 3, ?
        )
      `).run(id11, now, now);
    }

    // Asset 12: > 6 years old laptop (> 6 years => 5.0%)
    const has12 = db.prepare("SELECT id FROM assets WHERE asset_number = 'INA-INBAN-000012'").get();
    if (!has12) {
      const res12 = db.prepare(`
        INSERT INTO assets (
          company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
          serial_number, manufacturer, model, hostname, site_id, department_id, assigned_employee_id,
          acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
          capitalization_type, ownership_type, status, condition_code,
          warranty_start_date, warranty_end_date, operational_useful_life_months, current_location_text, notes,
          created_at, created_by_user_id, updated_at, updated_by_user_id
        ) VALUES (
          1, 'INA-INBAN-000012', 'TAG-INBAN-12', 'Dell Latitude 7410 Enterprise Laptop',
          'Legacy IT laptop exceeding 6 years service age, eligible at >6 year tier rate',
          ?, 1, 'SN-DELL-7410-6602', 'Dell', 'Latitude 7410', 'pun-ops-vikram-lt', 2, 3, 3,
          1, 'PO-2020-0105', '2020-04-15', '110000.00', 'INR',
          'CAPITALIZED', 'OWNED', 'IN_USE', 'FAIR',
          '2020-04-15', '2023-04-14', 48, 'Pune Plant 1, Operations Office', 'Seeded >6-year IT asset for buyback eligibility assessment',
          ?, 1, ?, 1
        )
      `).run(laptopCatId, now, now);
      const id12 = Number(res12.lastInsertRowid);
      db.prepare(`
        INSERT INTO asset_financial_profiles (
          company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
          capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
          book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
          effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
        ) VALUES (
          1, ?, 1, 1, '2020-04-15', '2020-04-15',
          'CAPITALIZED', '110000.00', 'INR', '5500.00', 48,
          'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
          '2020-04-15', 'Initial capitalization on procurement', 1, ?, 3, ?
        )
      `).run(id12, now, now);
    }

    // Asset 13 + Disposal Record: Historical completed BUYBACK retirement for Buyback History
    const has13 = db.prepare("SELECT id FROM assets WHERE asset_number = 'INA-INBAN-000013'").get();
    if (!has13) {
      const res13 = db.prepare(`
        INSERT INTO assets (
          company_id, asset_number, asset_tag, name, description, category_id, asset_class_id,
          serial_number, manufacturer, model, site_id, department_id, assigned_employee_id,
          acquisition_vendor_id, purchase_order_number, acquisition_date, acquisition_cost, currency_code,
          capitalization_type, ownership_type, status, condition_code,
          operational_useful_life_months, notes,
          created_at, created_by_user_id, updated_at, updated_by_user_id
        ) VALUES (
          1, 'INA-INBAN-000013', 'TAG-INBAN-13', 'Apple MacBook Pro 15" (2019)',
          'Retired via Employee IT Asset Buyback after 5.4 years of service',
          ?, 1, 'SN-APL-MBP15-2021', 'Apple', 'MacBook Pro 15', 1, 2, null,
          2, 'PO-2021-0077', '2021-03-01', '140000.00', 'INR',
          'CAPITALIZED', 'OWNED', 'DISPOSED', 'GOOD',
          48, 'Decommissioned via Employee IT Asset Buyback; external HR/Finance clearance recorded',
          ?, 1, ?, 1
        )
      `).run(laptopCatId, now, now);
      const id13 = Number(res13.lastInsertRowid);
      db.prepare(`
        INSERT INTO asset_financial_profiles (
          company_id, asset_id, financial_book_id, profile_revision, capitalization_date, in_service_date,
          capitalization_basis, depreciable_cost, currency_code, residual_value, useful_life_months,
          book_method, book_wdv_rate, wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
          effective_from, change_reason, created_by_user_id, created_at, approved_by_user_id, approved_at
        ) VALUES (
          1, ?, 1, 1, '2021-03-01', '2021-03-01',
          'CAPITALIZED', '140000.00', 'INR', '7000.00', 48,
          'SLM', null, null, 'NEXT_MONTH', 'PER_PERIOD',
          '2021-03-01', 'Initial capitalization on procurement', 1, ?, 3, ?
        )
      `).run(id13, now, now);

      const pol = db.prepare('SELECT id FROM buyback_policies WHERE company_id = 1 ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;
      const existingBuybackDisp = db.prepare("SELECT id FROM asset_disposals WHERE disposal_type = 'BUYBACK' LIMIT 1").get();
      if (!existingBuybackDisp) {
        const seqRow = db.prepare("SELECT last_value FROM asset_number_sequences WHERE company_id = 1 AND sequence_name = 'DISPOSAL'").get() as { last_value: number } | undefined;
        const nextDispSeq = Math.max((seqRow?.last_value || 0) + 1, 2);
        db.prepare(`
          INSERT INTO asset_number_sequences (company_id, sequence_name, last_value, updated_at)
          VALUES (1, 'DISPOSAL', ?, ?)
          ON CONFLICT(company_id, sequence_name) DO UPDATE SET last_value = excluded.last_value, updated_at = excluded.updated_at
        `).run(nextDispSeq, now);
        const dispNum = `DSP-INBAN-${String(nextDispSeq).padStart(6, '0')}`;
        db.prepare(`
          INSERT INTO asset_disposals (
            company_id, asset_id, disposal_number, disposal_type, disposal_date,
            gross_book_value, accumulated_depreciation, net_book_value, sale_proceeds, disposal_expenses,
            profit_loss_amount, currency_code, buyer_or_vendor_name, invoice_reference, certificate_number,
            reason, notes, status, recorded_by_user_id, created_at, updated_at,
            buyback_policy_id, buyback_rate_pct, asset_age_years, asset_age_months, capitalized_cost_snapshot
          ) VALUES (
            1, ?, ?, 'BUYBACK', '2026-08-20',
            '140000.00', '133000.00', '7000.00', '10500.00', '0.00',
            '3500.00', 'INR', 'EMP-1002 • Priya Nair (External Payroll Deduction)', 'HR-BB-2026-014', 'IT-WIPE-2026-014',
            'Employee IT Asset Buyback retirement (5–6 yrs inclusive tier @ 7.5% of capitalized cost)',
            'Employee selection, HR/Finance approval, and settlement completed outside InAsset.',
            'RECORDED', 1, ?, ?,
            ?, 7.5, 5.47, 65, '140000.00'
          )
        `).run(id13, dispNum, now, now, pol?.id || null);
      }
    }

    db.prepare("UPDATE asset_number_sequences SET last_value = MAX(last_value, 13) WHERE company_id = 1 AND sequence_name = 'ASSET'").run();
  } catch (err) {
    console.error('Failed seeding buyback asset fixtures:', err);
  }
}


