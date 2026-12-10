import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const dbPath = path.resolve(process.cwd(), 'data', 'inasset.db');
const db = new DatabaseSync(dbPath);

console.log('Migrating Physical Verification schema...');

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
`);

const now = new Date().toISOString();

// Seed policies
const policyCount = (db.prepare('SELECT COUNT(*) as count FROM verification_policies').get() as any)?.count || 0;
if (policyCount === 0) {
  db.prepare(`
    INSERT INTO verification_policies (policy_name, frequency_code, frequency_months, grace_period_days, company_id, site_id, category_id, is_mandatory, requires_photo, requires_gps, is_active, created_at, updated_at)
    VALUES 
      ('Standard Plant Equipment Half-Yearly Verification', 'HALF_YEARLY', 6, 15, 1, 1, null, 1, 1, 0, 1, ?, ?),
      ('High-Value IT & Precision Electronics Quarterly Audit', 'QUARTERLY', 3, 10, 1, null, 1, 1, 1, 0, 1, ?, ?),
      ('Annual Wall-to-Wall Statutory Fleet Verification', 'ANNUALLY', 12, 30, 1, null, null, 1, 1, 1, 1, ?, ?)
  `).run(now, now, now, now, now, now);
}

// Seed campaign
const campaignCount = (db.prepare('SELECT COUNT(*) as count FROM verification_campaigns').get() as any)?.count || 0;
if (campaignCount === 0) {
  const insertCamp = db.prepare(`
    INSERT INTO verification_campaigns (campaign_number, title, description, company_id, site_id, category_id, policy_id, status, start_date, due_date, assigned_officer_id, total_assets, verified_count, discrepancies_count, created_at, created_by_user_id, updated_at)
    VALUES ('PVC-INBAN-2026-Q4', 'Q4 2026 Wall-to-Wall Asset Verification — Bangalore ITC', 'Statutory quarterly physical asset audit across all operational departments and labs.', 1, 1, null, 2, 'ACTIVE', '2026-10-01', '2026-12-15', 4, 0, 0, 0, ?, 1, ?)
  `).run(now, now);
  const campId = Number(insertCamp.lastInsertRowid);

  const assets = db.prepare("SELECT id, assigned_employee_id, status, condition_code, site_id FROM assets WHERE status != 'DISPOSED'").all() as any[];
  for (const a of assets) {
    const existingEntry = db
      .prepare('SELECT id FROM verification_campaign_assets WHERE campaign_id = ? AND asset_id = ?')
      .get(campId, a.id);
    if (!existingEntry) {
      db.prepare(`
        INSERT INTO verification_campaign_assets (campaign_id, asset_id, status, self_verification_status)
        VALUES (?, ?, 'PENDING', 'PENDING')
      `).run(campId, a.id);
    }
  }

  // Seed 1 verified asset
  if (assets.length > 0) {
    const verifiedAsset = assets[0];
    db.prepare(`
      UPDATE verification_campaign_assets 
      SET status = 'VERIFIED', verified_at = ?, verified_by_user_id = 4, notes = 'Physical tag and serial matched; inspected.'
      WHERE campaign_id = ? AND asset_id = ?
    `).run(now, campId, verifiedAsset.id);

    db.prepare(`
      INSERT INTO physical_verifications (asset_id, campaign_id, verification_type, verifier_user_id, verified_at, location_id, location_verified, custodian_verified, condition_verified, is_damaged, outcome, remarks, created_at)
      VALUES (?, ?, 'QR_SCAN', 4, ?, ?, 1, 1, 'GOOD', 0, 'MATCHED', 'Scanned via mobile QR terminal. Confirmed in ITC Suite.', ?)
    `).run(verifiedAsset.id, campId, now, verifiedAsset.site_id, now);
  }

  // Seed 1 discrepancy
  if (assets.length > 1) {
    const discAsset = assets[1];
    db.prepare(`
      UPDATE verification_campaign_assets 
      SET status = 'DISCREPANCY', notes = 'Location mismatch observed during physical inspection.'
      WHERE campaign_id = ? AND asset_id = ?
    `).run(campId, discAsset.id);

    db.prepare(`
      INSERT INTO verification_discrepancies (asset_id, campaign_id, discrepancy_number, discrepancy_type, severity, description, expected_value, found_value, status, assigned_to_user_id, created_at, created_by_user_id)
      VALUES (?, ?, 'DISC-INBAN-000001', 'LOCATION_MISMATCH', 'MAJOR', 'Physical asset located in Secondary Test Bay rather than Primary Engineering Lab', 'Primary Lab Floor 2', 'Secondary Test Bay Room B', 'OPEN', 4, ?, 4)
    `).run(discAsset.id, campId, now);
  }

  const total = (db.prepare('SELECT COUNT(*) as count FROM verification_campaign_assets WHERE campaign_id = ?').get(campId) as any).count;
  const verified = (db.prepare("SELECT COUNT(*) as count FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'VERIFIED'").get(campId) as any).count;
  const discrepancies = (db.prepare("SELECT COUNT(*) as count FROM verification_campaign_assets WHERE campaign_id = ? AND status = 'DISCREPANCY'").get(campId) as any).count;
  db.prepare('UPDATE verification_campaigns SET total_assets = ?, verified_count = ?, discrepancies_count = ? WHERE id = ?').run(total, verified, discrepancies, campId);
}

console.log('Migration completed successfully.');
