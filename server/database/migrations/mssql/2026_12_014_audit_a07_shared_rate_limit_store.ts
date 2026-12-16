// Schema migration 2026.12.014 (mssql): audit_a07_shared_rate_limit_store
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_014_audit_a07_shared_rate_limit_store: SchemaMigrationDefinition = {
    version: '2026.12.014',
    name: 'audit_a07_shared_rate_limit_store',
    description:
      'Audit A-07: rate_limit_buckets table used when ASSETPLUS_RATE_LIMIT_STORE=database (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[rate_limit_buckets]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rate_limit_buckets] (
          [bucket_key] NVARCHAR(300) NOT NULL CONSTRAINT [PK_rate_limit_buckets] PRIMARY KEY,
          [hit_count] INT NOT NULL CONSTRAINT [DF_rate_limit_buckets_hits] DEFAULT (0),
          [reset_at] BIGINT NOT NULL
        );
        CREATE INDEX [IX_rate_limit_buckets_reset] ON [dbo].[rate_limit_buckets]([reset_at]);
      END;`,
    ],
  };
