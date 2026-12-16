// Schema migration 2026.12.007 (mssql): stage1_audit_ledger_hash_chain_and_checkpoints
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_007_stage1_audit_ledger_hash_chain_and_checkpoints: SchemaMigrationDefinition = {
    version: '2026.12.007',
    name: 'stage1_audit_ledger_hash_chain_and_checkpoints',
    description:
      'Stage 1 Audit Integrity: Adds site_id, monotonic chain_seq, prev_hash, event_hash, and chain_version to audit_logs (leaving pre-existing legacy rows NULL/unanchored) and creates audit_ledger_checkpoints for independently signed integrity anchors (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.audit_logs', N'site_id') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [site_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'chain_seq') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [chain_seq] INT NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'prev_hash') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [prev_hash] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'event_hash') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [event_hash] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'chain_version') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [chain_version] INT NULL;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ux_audit_logs_chain_seq' AND object_id = OBJECT_ID(N'[dbo].[audit_logs]'))
      BEGIN
        CREATE UNIQUE NONCLUSTERED INDEX [ux_audit_logs_chain_seq] ON [dbo].[audit_logs] ([chain_seq]) WHERE [chain_seq] IS NOT NULL;
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_audit_logs_company_site' AND object_id = OBJECT_ID(N'[dbo].[audit_logs]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_audit_logs_company_site] ON [dbo].[audit_logs] ([company_id], [site_id], [id] DESC);
      END;`,
      `IF OBJECT_ID(N'[dbo].[audit_ledger_checkpoints]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[audit_ledger_checkpoints] (
          [id] INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
          [checkpoint_seq] INT NOT NULL CONSTRAINT [UQ_audit_checkpoints_seq] UNIQUE,
          [last_audit_id] INT NOT NULL,
          [last_chain_seq] INT NOT NULL,
          [last_event_hash] NVARCHAR(128) NOT NULL,
          [anchored_event_count] INT NOT NULL,
          [legacy_unanchored_count] INT NOT NULL CONSTRAINT [DF_audit_cp_legacy] DEFAULT (0),
          [hmac_signature] NVARCHAR(128) NOT NULL,
          [key_fingerprint] NVARCHAR(64) NOT NULL,
          [key_source] NVARCHAR(64) NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [actor_user_id] INT NULL
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_audit_checkpoints_seq' AND object_id = OBJECT_ID(N'[dbo].[audit_ledger_checkpoints]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_audit_checkpoints_seq] ON [dbo].[audit_ledger_checkpoints] ([checkpoint_seq] DESC);
      END;`,
    ],
  };
