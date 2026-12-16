// Schema migration 2026.11.005 (mssql): fix_financial_profile_multibook_uniqueness
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_005_fix_financial_profile_multibook_uniqueness: SchemaMigrationDefinition = {
    version: '2026.11.005',
    name: 'fix_financial_profile_multibook_uniqueness',
    description:
      'Replaces UQ_asset_financial_profiles_asset_id_profile_revision with UQ_asset_financial_profiles_asset_book_revision on (asset_id, financial_book_id, profile_revision) for full multi-book financial profile support.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF EXISTS (
        SELECT 1 FROM sys.key_constraints
        WHERE name = N'UQ_asset_financial_profiles_asset_id_profile_revision'
          AND parent_object_id = OBJECT_ID(N'[dbo].[asset_financial_profiles]')
      )
      BEGIN
        ALTER TABLE [dbo].[asset_financial_profiles]
        DROP CONSTRAINT [UQ_asset_financial_profiles_asset_id_profile_revision];
      END;`,
      `IF NOT EXISTS (
        SELECT 1 FROM sys.key_constraints
        WHERE name = N'UQ_asset_financial_profiles_asset_book_revision'
          AND parent_object_id = OBJECT_ID(N'[dbo].[asset_financial_profiles]')
      )
      BEGIN
        ALTER TABLE [dbo].[asset_financial_profiles]
        ADD CONSTRAINT [UQ_asset_financial_profiles_asset_book_revision]
        UNIQUE ([asset_id], [financial_book_id], [profile_revision]);
      END;`,
      `IF NOT EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE name = N'idx_afp_asset_book_rev'
          AND object_id = OBJECT_ID(N'[dbo].[asset_financial_profiles]')
      )
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_afp_asset_book_rev]
        ON [dbo].[asset_financial_profiles] ([asset_id], [financial_book_id], [profile_revision]);
      END;`,
    ],
  };
