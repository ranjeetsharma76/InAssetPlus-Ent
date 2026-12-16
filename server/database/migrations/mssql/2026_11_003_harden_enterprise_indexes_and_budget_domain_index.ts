// Schema migration 2026.11.003 (mssql): harden_enterprise_indexes_and_budget_domain_index
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_003_harden_enterprise_indexes_and_budget_domain_index: SchemaMigrationDefinition = {
    version: '2026.11.003',
    name: 'harden_enterprise_indexes_and_budget_domain_index',
    description:
      'Non-destructive index upgrade adding idx_budget_items_fy (asset_domain), idx_contracts_site_dept, and idx_assets_company_serial.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_budget_items_fy' AND object_id = OBJECT_ID(N'[dbo].[budget_forecast_items]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_budget_items_fy] ON [dbo].[budget_forecast_items] ([company_id], [fiscal_year], [asset_domain]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_contracts_site_dept' AND object_id = OBJECT_ID(N'[dbo].[contracts]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_contracts_site_dept] ON [dbo].[contracts] ([company_id], [site_id], [department_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_assets_company_serial' AND object_id = OBJECT_ID(N'[dbo].[assets]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_assets_company_serial] ON [dbo].[assets] ([company_id], [serial_number]);
      END;`,
    ],
  };
