// Schema migration 2026.11.002 (mssql): add_asset_document_blobs_table
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_002_add_asset_document_blobs_table: SchemaMigrationDefinition = {
    version: '2026.11.002',
    name: 'add_asset_document_blobs_table',
    description:
      'Adds optional VARBINARY(MAX) SQL Server document blob storage table with SHA-256 verification metadata and foreign key to asset_documents.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[asset_document_blobs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_document_blobs] (
          [document_id] INT NOT NULL PRIMARY KEY,
          [storage_key] NVARCHAR(255) NOT NULL,
          [content_type] NVARCHAR(255) NOT NULL,
          [file_size_bytes] BIGINT NOT NULL,
          [sha256_hash] NVARCHAR(128) NOT NULL,
          [blob_content] VARBINARY(MAX) NOT NULL,
          [migrated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [UQ_asset_document_blobs_storage_key] UNIQUE ([storage_key])
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_asset_document_blobs_document_id_asset_documents')
      BEGIN
        ALTER TABLE [dbo].[asset_document_blobs] WITH CHECK ADD CONSTRAINT [FK_asset_document_blobs_document_id_asset_documents]
        FOREIGN KEY ([document_id]) REFERENCES [dbo].[asset_documents] ([id]) ON DELETE CASCADE;
        ALTER TABLE [dbo].[asset_document_blobs] CHECK CONSTRAINT [FK_asset_document_blobs_document_id_asset_documents];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_asset_document_blobs_key' AND object_id = OBJECT_ID(N'[dbo].[asset_document_blobs]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_asset_document_blobs_key] ON [dbo].[asset_document_blobs] ([storage_key]);
      END;`,
    ],
  };
