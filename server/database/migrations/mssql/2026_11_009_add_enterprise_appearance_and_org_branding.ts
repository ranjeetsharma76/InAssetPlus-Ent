// Schema migration 2026.11.009 (mssql): add_enterprise_appearance_and_org_branding
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_009_add_enterprise_appearance_and_org_branding: SchemaMigrationDefinition = {
    version: '2026.11.009',
    name: 'add_enterprise_appearance_and_org_branding',
    description:
      'Adds organization_appearance_settings singleton table and company_branding_settings table supporting the 8-palette Enterprise Theme Engine, Light/Dark/System defaults, validated colour overrides, and company time zone metadata.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[organization_appearance_settings]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[organization_appearance_settings] (
          [id] INT NOT NULL,
          [organization_name] NVARCHAR(200) NULL,
          [default_palette] NVARCHAR(64) NOT NULL CONSTRAINT [DF_org_app_palette] DEFAULT (N'midnight_enterprise'),
          [default_mode] NVARCHAR(16) NOT NULL CONSTRAINT [DF_org_app_mode] DEFAULT (N'light'),
          [primary_color_override] NVARCHAR(16) NULL,
          [accent_color_override] NVARCHAR(16) NULL,
          [updated_by_user_id] INT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_org_appearance_settings] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_org_appearance_id] CHECK ([id] = 1),
          CONSTRAINT [CK_org_appearance_mode] CHECK ([default_mode] IN (N'light', N'dark', N'system'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[company_branding_settings]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[company_branding_settings] (
          [company_id] INT NOT NULL,
          [palette_id] NVARCHAR(64) NULL,
          [default_mode] NVARCHAR(16) NULL,
          [primary_color_override] NVARCHAR(16) NULL,
          [accent_color_override] NVARCHAR(16) NULL,
          [time_zone] NVARCHAR(64) NULL CONSTRAINT [DF_company_branding_tz] DEFAULT (N'Asia/Kolkata'),
          [updated_by_user_id] INT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_company_branding_settings] PRIMARY KEY CLUSTERED ([company_id]),
          CONSTRAINT [FK_company_branding_company] FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]) ON DELETE CASCADE,
          CONSTRAINT [CK_company_branding_mode] CHECK ([default_mode] IS NULL OR [default_mode] IN (N'light', N'dark', N'system'))
        );
      END;`,
    ],
  };
