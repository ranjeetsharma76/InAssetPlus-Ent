// Schema migration 2026.12.013 (mssql): audit_a10_exact_money_columns
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';
import { buildMssqlMoneyMigrationSql } from '../../moneyColumns.ts';

export const m_2026_12_013_audit_a10_exact_money_columns: SchemaMigrationDefinition = {
    version: '2026.12.013',
    name: 'audit_a10_exact_money_columns',
    description:
      'Audit A-10: converts FLOAT currency-amount columns (budgets, contracts, work orders, catalogue, procurement and related) to DECIMAL(19,4), keeping their defaults and checks.',
    provider: 'mssql',
    destructive: false,
    upSql: buildMssqlMoneyMigrationSql(),
  };
