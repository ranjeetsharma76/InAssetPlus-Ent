// Schema migration 2026.11.003 (sqlite): harden_enterprise_indexes_and_budget_domain_index
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_003_harden_enterprise_indexes_and_budget_domain_index: SchemaMigrationDefinition = {
    version: '2026.11.003',
    name: 'harden_enterprise_indexes_and_budget_domain_index',
    description:
      'Non-destructive index upgrade fixing idx_budget_items_fy (asset_domain) and adding composite operational lookup indexes for contracts and asset serial numbers.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE INDEX IF NOT EXISTS idx_budget_items_fy ON budget_forecast_items(company_id, fiscal_year, asset_domain);`,
      `CREATE INDEX IF NOT EXISTS idx_contracts_site_dept ON contracts(company_id, site_id, department_id);`,
      `CREATE INDEX IF NOT EXISTS idx_assets_company_serial ON assets(company_id, serial_number);`,
    ],
  };
