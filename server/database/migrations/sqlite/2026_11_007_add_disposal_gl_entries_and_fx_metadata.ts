// Schema migration 2026.11.007 (sqlite): add_disposal_gl_entries_and_fx_metadata
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_007_add_disposal_gl_entries_and_fx_metadata: SchemaMigrationDefinition = {
    version: '2026.11.007',
    name: 'add_disposal_gl_entries_and_fx_metadata',
    description:
      'Creates balanced double-entry asset_disposal_gl_entries linked to asset_disposal_book_entries and records source_currency_code / fx_rate_applied for strict multi-book disposal currency integrity.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE asset_disposal_book_entries ADD COLUMN source_currency_code TEXT;`,
      `ALTER TABLE asset_disposal_book_entries ADD COLUMN fx_rate_applied TEXT;`,
      `CREATE TABLE IF NOT EXISTS asset_disposal_gl_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        disposal_book_entry_id INTEGER NOT NULL REFERENCES asset_disposal_book_entries(id) ON DELETE CASCADE,
        disposal_id INTEGER NOT NULL REFERENCES asset_disposals(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        line_number INTEGER NOT NULL CHECK (line_number > 0),
        account_code TEXT NOT NULL,
        account_name TEXT NOT NULL,
        description TEXT,
        debit_amount TEXT NOT NULL DEFAULT '0.00',
        credit_amount TEXT NOT NULL DEFAULT '0.00',
        currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
        posting_reference TEXT NOT NULL,
        entry_status TEXT NOT NULL DEFAULT 'POSTED' CHECK (entry_status IN ('POSTED','REVERSED')),
        created_by_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_adge_book_entry ON asset_disposal_gl_entries(disposal_book_entry_id);`,
      `CREATE INDEX IF NOT EXISTS idx_adge_company_book_disposal ON asset_disposal_gl_entries(company_id, financial_book_id, disposal_id);`,
    ],
  };
