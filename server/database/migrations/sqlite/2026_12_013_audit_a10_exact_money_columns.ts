// Schema migration 2026.12.013 (sqlite): audit_a10_exact_money_columns
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';
import { buildSqliteMoneyMigrationSql } from '../../moneyColumns.ts';

export const m_2026_12_013_audit_a10_exact_money_columns: SchemaMigrationDefinition = {
    version: '2026.12.013',
    name: 'audit_a10_exact_money_columns',
    description:
      'Audit A-10: rounds currency amounts in budget, contract, work-order, catalogue, procurement and related tables to 4 decimals and adds triggers that keep them rounded (SQLite stores no DECIMAL type).',
    provider: 'sqlite',
    destructive: false,
    upSql: buildSqliteMoneyMigrationSql(),
  };
