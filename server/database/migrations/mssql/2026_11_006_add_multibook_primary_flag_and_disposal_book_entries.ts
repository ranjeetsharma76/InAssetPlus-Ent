// Schema migration 2026.11.006 (mssql): add_multibook_primary_flag_and_disposal_book_entries
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_006_add_multibook_primary_flag_and_disposal_book_entries: SchemaMigrationDefinition = {
    version: '2026.11.006',
    name: 'add_multibook_primary_flag_and_disposal_book_entries',
    description:
      'Adds is_primary and description columns to financial_books with deterministic primary-book backfill per company, and creates asset_disposal_book_entries for single-event multi-book disposal accounting.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[financial_books]', N'is_primary') IS NULL
      BEGIN
        ALTER TABLE [dbo].[financial_books] ADD [is_primary] BIT NOT NULL CONSTRAINT [DF_financial_books_is_primary] DEFAULT (0);
      END;`,
      `IF COL_LENGTH(N'[dbo].[financial_books]', N'description') IS NULL
      BEGIN
        ALTER TABLE [dbo].[financial_books] ADD [description] NVARCHAR(MAX) NULL;
      END;`,
      `WITH ranked_books AS (
        SELECT [id], [company_id],
               ROW_NUMBER() OVER (
                 PARTITION BY [company_id]
                 ORDER BY CASE WHEN [is_active] = 1 THEN 0 ELSE 1 END ASC,
                          CASE WHEN UPPER([book_type]) = N'STATUTORY' THEN 0 ELSE 1 END ASC,
                          [id] ASC
               ) AS rn
        FROM [dbo].[financial_books]
      )
      UPDATE fb
      SET [is_primary] = 1
      FROM [dbo].[financial_books] fb
      INNER JOIN ranked_books rb ON rb.[id] = fb.[id] AND rb.rn = 1
      WHERE NOT EXISTS (
        SELECT 1 FROM [dbo].[financial_books] p
        WHERE p.[company_id] = fb.[company_id] AND p.[is_primary] = 1
      );`,
      `IF OBJECT_ID(N'[dbo].[asset_disposal_book_entries]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_disposal_book_entries] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [disposal_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [profile_id] INT NULL,
          [gross_book_value] NVARCHAR(64) NOT NULL,
          [accumulated_depreciation] NVARCHAR(64) NOT NULL,
          [net_book_value] NVARCHAR(64) NOT NULL,
          [sale_proceeds] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adbe_sale_proceeds] DEFAULT (N'0.00'),
          [disposal_expenses] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adbe_disposal_expenses] DEFAULT (N'0.00'),
          [profit_loss_amount] NVARCHAR(64) NOT NULL,
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_adbe_currency] DEFAULT (N'INR'),
          [posting_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_adbe_posting_status] DEFAULT (N'POSTED'),
          [posting_reference] NVARCHAR(128) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_disposal_book_entries] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_disposal_book_entries_disposal_book] UNIQUE ([disposal_id], [financial_book_id])
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_disposal_id_asset_disposals')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_disposal_id_asset_disposals]
        FOREIGN KEY ([disposal_id]) REFERENCES [dbo].[asset_disposals] ([id]) ON DELETE CASCADE;
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_disposal_id_asset_disposals];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_company_id_companies')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_company_id_companies]
        FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_company_id_companies];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_asset_id_assets')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_asset_id_assets]
        FOREIGN KEY ([asset_id]) REFERENCES [dbo].[assets] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_asset_id_assets];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_financial_book_id_financial_books')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_financial_book_id_financial_books]
        FOREIGN KEY ([financial_book_id]) REFERENCES [dbo].[financial_books] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_financial_book_id_financial_books];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_profile_id_asset_financial_profiles')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_profile_id_asset_financial_profiles]
        FOREIGN KEY ([profile_id]) REFERENCES [dbo].[asset_financial_profiles] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_profile_id_asset_financial_profiles];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adbe_company_book' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_book_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adbe_company_book] ON [dbo].[asset_disposal_book_entries] ([company_id], [financial_book_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adbe_asset_book' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_book_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adbe_asset_book] ON [dbo].[asset_disposal_book_entries] ([asset_id], [financial_book_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adbe_disposal' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_book_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adbe_disposal] ON [dbo].[asset_disposal_book_entries] ([disposal_id]);
      END;`,
    ],
  };
