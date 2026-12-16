// Schema migration 2026.11.007 (mssql): add_disposal_gl_entries_and_fx_metadata
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_007_add_disposal_gl_entries_and_fx_metadata: SchemaMigrationDefinition = {
    version: '2026.11.007',
    name: 'add_disposal_gl_entries_and_fx_metadata',
    description:
      'Creates balanced double-entry asset_disposal_gl_entries linked to asset_disposal_book_entries and records source_currency_code / fx_rate_applied for strict multi-book disposal currency integrity.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[asset_disposal_book_entries]', N'source_currency_code') IS NULL
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] ADD [source_currency_code] NVARCHAR(16) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[asset_disposal_book_entries]', N'fx_rate_applied') IS NULL
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] ADD [fx_rate_applied] NVARCHAR(64) NULL;
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_disposal_gl_entries]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_disposal_gl_entries] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [disposal_book_entry_id] INT NOT NULL,
          [disposal_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [line_number] INT NOT NULL,
          [account_code] NVARCHAR(32) NOT NULL,
          [account_name] NVARCHAR(255) NOT NULL,
          [description] NVARCHAR(512) NULL,
          [debit_amount] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adge_debit] DEFAULT (N'0.00'),
          [credit_amount] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adge_credit] DEFAULT (N'0.00'),
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_adge_currency] DEFAULT (N'INR'),
          [posting_reference] NVARCHAR(128) NOT NULL,
          [entry_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_adge_status] DEFAULT (N'POSTED'),
          [created_by_user_id] INT NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_disposal_gl_entries] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_adge_line_number] CHECK ([line_number] > 0),
          CONSTRAINT [CK_adge_status] CHECK ([entry_status] IN (N'POSTED', N'REVERSED'))
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_book_entry')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_book_entry]
        FOREIGN KEY ([disposal_book_entry_id]) REFERENCES [dbo].[asset_disposal_book_entries] ([id]) ON DELETE CASCADE;
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_book_entry];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_company')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_company]
        FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_company];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_financial_book')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_financial_book]
        FOREIGN KEY ([financial_book_id]) REFERENCES [dbo].[financial_books] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_financial_book];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_asset')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_asset]
        FOREIGN KEY ([asset_id]) REFERENCES [dbo].[assets] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_asset];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_created_by')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_created_by]
        FOREIGN KEY ([created_by_user_id]) REFERENCES [dbo].[users] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_created_by];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adge_book_entry' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_gl_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adge_book_entry] ON [dbo].[asset_disposal_gl_entries] ([disposal_book_entry_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adge_company_book_disposal' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_gl_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adge_company_book_disposal] ON [dbo].[asset_disposal_gl_entries] ([company_id], [financial_book_id], [disposal_id]);
      END;`,
    ],
  };
