// Schema migration 2026.11.005 (sqlite): fix_financial_profile_multibook_uniqueness
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_005_fix_financial_profile_multibook_uniqueness: SchemaMigrationDefinition = {
    version: '2026.11.005',
    name: 'fix_financial_profile_multibook_uniqueness',
    description:
      'Replaces UNIQUE(asset_id, profile_revision) with UNIQUE(asset_id, financial_book_id, profile_revision) on asset_financial_profiles via safe transactional table rebuild while preserving all records, foreign keys, and indexes.',
    provider: 'sqlite',
    destructive: false,
    requiresForeignKeyOffRebuild: true,
    upSql: [
      `CREATE TABLE asset_financial_profiles__v202611005 (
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
        UNIQUE(asset_id, financial_book_id, profile_revision)
      );`,
      `INSERT INTO asset_financial_profiles__v202611005 (
        id, company_id, asset_id, financial_book_id, profile_revision,
        capitalization_date, in_service_date, capitalization_basis, depreciable_cost,
        currency_code, residual_value, useful_life_months, book_method, book_wdv_rate,
        wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at,
        approved_by_user_id, approved_at
      )
      SELECT
        id, company_id, asset_id, financial_book_id, profile_revision,
        capitalization_date, in_service_date, capitalization_basis, depreciable_cost,
        currency_code, residual_value, useful_life_months, book_method, book_wdv_rate,
        wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at,
        approved_by_user_id, approved_at
      FROM asset_financial_profiles;`,
      `DROP TABLE asset_financial_profiles;`,
      `ALTER TABLE asset_financial_profiles__v202611005 RENAME TO asset_financial_profiles;`,
      `CREATE INDEX IF NOT EXISTS idx_afp_asset_effective ON asset_financial_profiles(asset_id, effective_from);`,
      `CREATE INDEX IF NOT EXISTS idx_afp_company_book ON asset_financial_profiles(company_id, financial_book_id);`,
      `CREATE INDEX IF NOT EXISTS idx_afp_asset_book_rev ON asset_financial_profiles(asset_id, financial_book_id, profile_revision);`,
    ],
  };
