// Schema migration 2026.11.010 (mssql): extend_enterprise_appearance_override_and_logo_columns
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_010_extend_enterprise_appearance_override_and_logo_columns: SchemaMigrationDefinition = {
    version: '2026.11.010',
    name: 'extend_enterprise_appearance_override_and_logo_columns',
    description:
      'Adds allow_user_theme_override, logo_url, and created_at audit columns to organization_appearance_settings and created_at to company_branding_settings.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[organization_appearance_settings]', N'allow_user_theme_override') IS NULL
      BEGIN
        ALTER TABLE [dbo].[organization_appearance_settings]
        ADD [allow_user_theme_override] BIT NOT NULL CONSTRAINT [DF_org_app_user_override] DEFAULT (1);
      END;`,
      `IF COL_LENGTH(N'[dbo].[organization_appearance_settings]', N'logo_url') IS NULL
      BEGIN
        ALTER TABLE [dbo].[organization_appearance_settings]
        ADD [logo_url] NVARCHAR(512) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[organization_appearance_settings]', N'created_at') IS NULL
      BEGIN
        ALTER TABLE [dbo].[organization_appearance_settings]
        ADD [created_at] NVARCHAR(64) NOT NULL CONSTRAINT [DF_org_app_created_at] DEFAULT (N'2026-11-30T00:00:00.000Z');
      END;`,
      `IF COL_LENGTH(N'[dbo].[company_branding_settings]', N'created_at') IS NULL
      BEGIN
        ALTER TABLE [dbo].[company_branding_settings]
        ADD [created_at] NVARCHAR(64) NOT NULL CONSTRAINT [DF_comp_brand_created_at] DEFAULT (N'2026-11-30T00:00:00.000Z');
      END;`,
    ],
  };
