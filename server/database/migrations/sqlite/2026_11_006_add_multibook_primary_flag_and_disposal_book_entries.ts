// Schema migration 2026.11.006 (sqlite): add_multibook_primary_flag_and_disposal_book_entries
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_006_add_multibook_primary_flag_and_disposal_book_entries: SchemaMigrationDefinition = {
    version: '2026.11.006',
    name: 'add_multibook_primary_flag_and_disposal_book_entries',
    description:
      'Adds is_primary and description columns to financial_books with deterministic primary-book backfill per company, and creates asset_disposal_book_entries for single-event multi-book disposal accounting.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE financial_books ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1));`,
      `ALTER TABLE financial_books ADD COLUMN description TEXT;`,
      `UPDATE financial_books
       SET is_primary = 1
       WHERE id IN (
         SELECT (
           SELECT fb2.id
           FROM financial_books fb2
           WHERE fb2.company_id = fb1.company_id
           ORDER BY
             CASE WHEN fb2.is_active = 1 THEN 0 ELSE 1 END ASC,
             CASE WHEN UPPER(fb2.book_type) = 'STATUTORY' THEN 0 ELSE 1 END ASC,
             fb2.id ASC
           LIMIT 1
         )
         FROM financial_books fb1
         GROUP BY fb1.company_id
       )
       AND company_id NOT IN (
         SELECT company_id FROM financial_books WHERE is_primary = 1
       );`,
      `CREATE TABLE IF NOT EXISTS asset_disposal_book_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        disposal_id INTEGER NOT NULL REFERENCES asset_disposals(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        profile_id INTEGER REFERENCES asset_financial_profiles(id),
        gross_book_value TEXT NOT NULL,
        accumulated_depreciation TEXT NOT NULL,
        net_book_value TEXT NOT NULL,
        sale_proceeds TEXT NOT NULL DEFAULT '0.00',
        disposal_expenses TEXT NOT NULL DEFAULT '0.00',
        profit_loss_amount TEXT NOT NULL,
        currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
        posting_status TEXT NOT NULL DEFAULT 'POSTED',
        posting_reference TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(disposal_id, financial_book_id)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_adbe_company_book ON asset_disposal_book_entries(company_id, financial_book_id);`,
      `CREATE INDEX IF NOT EXISTS idx_adbe_asset_book ON asset_disposal_book_entries(asset_id, financial_book_id);`,
      `CREATE INDEX IF NOT EXISTS idx_adbe_disposal ON asset_disposal_book_entries(disposal_id);`,
    ],
  };
