// Schema migration 2026.12.010 (mssql): stage1_statutory_compliance_schema
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_010_stage1_statutory_compliance_schema: SchemaMigrationDefinition = {
    version: '2026.12.010',
    name: 'stage1_statutory_compliance_schema',
    description:
      'Adds Indian statutory compliance fields and missing Income Tax Appendix I blocks (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.companies', N'tax_regime') IS NULL
         ALTER TABLE [dbo].[companies] ADD [tax_regime] NVARCHAR(32) NOT NULL CONSTRAINT [DF_companies_tax_regime] DEFAULT (N'115BAA');`,
      `IF COL_LENGTH(N'dbo.companies', N'effective_tax_rate') IS NULL
         ALTER TABLE [dbo].[companies] ADD [effective_tax_rate] FLOAT NOT NULL CONSTRAINT [DF_companies_eff_tax_rate] DEFAULT (0.2517);`,
      `IF COL_LENGTH(N'dbo.assets', N'hsn_code') IS NULL ALTER TABLE [dbo].[assets] ADD [hsn_code] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'itc_eligibility') IS NULL
         ALTER TABLE [dbo].[assets] ADD [itc_eligibility] NVARCHAR(32) NOT NULL CONSTRAINT [DF_assets_itc_elig] DEFAULT (N'ELIGIBLE');`,
      `IF COL_LENGTH(N'dbo.assets', N'itc_claimed_amount') IS NULL
         ALTER TABLE [dbo].[assets] ADD [itc_claimed_amount] FLOAT NOT NULL CONSTRAINT [DF_assets_itc_claimed] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.assets', N'gst_rate_pct') IS NULL
         ALTER TABLE [dbo].[assets] ADD [gst_rate_pct] FLOAT NOT NULL CONSTRAINT [DF_assets_gst_rate] DEFAULT (18);`,
      `IF COL_LENGTH(N'dbo.assets', N'shift_mode') IS NULL
         ALTER TABLE [dbo].[assets] ADD [shift_mode] NVARCHAR(16) NOT NULL CONSTRAINT [DF_assets_shift_mode] DEFAULT (N'SINGLE');`,
      `IF COL_LENGTH(N'dbo.assets', N'residual_justification') IS NULL
         ALTER TABLE [dbo].[assets] ADD [residual_justification] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'project_start_date') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [project_start_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'expected_completion_date') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [expected_completion_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'is_temporarily_suspended') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [is_temporarily_suspended] BIT NOT NULL CONSTRAINT [DF_cwip_suspended] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'suspended_since_date') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [suspended_since_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'suspension_reason') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [suspension_reason] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'hsn_code') IS NULL ALTER TABLE [dbo].[asset_disposals] ADD [hsn_code] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_rate_pct') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_rate_pct] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_rate] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_output_amount') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_output_amount] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_out] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_itc_reversal_sec18_6') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_itc_reversal_sec18_6] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_rev] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_payable_amount') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_payable_amount] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_pay] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.vendors', N'msme_category') IS NULL ALTER TABLE [dbo].[vendors] ADD [msme_category] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.vendors', N'msme_udyam_number') IS NULL ALTER TABLE [dbo].[vendors] ADD [msme_udyam_number] NVARCHAR(64) NULL;`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_RESIDENTIAL_BUILDINGS_5')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_RESIDENTIAL_BUILDINGS_5', N'Buildings (Residential)', 0.05, N'Buildings used mainly for residential purposes except hotels/boarding houses (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_TEMP_STRUCTURES_40')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_TEMP_STRUCTURES_40', N'Purely Temporary Erections', 0.40, N'Purely temporary erections such as wooden structures (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_POLLUTION_ENERGY_40')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_POLLUTION_ENERGY_40', N'Pollution Control & Energy Saving Devices', 0.40, N'Air/water pollution control equipment, solid waste recycling, renewable & energy-saving devices (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMMERCIAL_HIRE_VEHICLES_30')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_COMMERCIAL_HIRE_VEHICLES_30', N'Motor Buses, Lorries & Taxis (On Hire)', 0.30, N'Motor buses, motor lorries and motor taxis used in a business of running them on hire (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
    ],
  };
