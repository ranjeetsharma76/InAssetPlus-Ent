// Schema migration 2026.11.012 (mssql): add_database_migration_audit_events
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_012_add_database_migration_audit_events: SchemaMigrationDefinition = {
    version: '2026.11.012',
    name: 'add_database_migration_audit_events',
    description:
      'Adds durable in-database migration governance audit ledger (db_migration_audit_events) for Wave 5 Enterprise Database Migration Centre while preserving all historical migrations.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[db_migration_audit_events]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[db_migration_audit_events] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [job_id] NVARCHAR(128) NULL,
          [pathway] NVARCHAR(64) NULL,
          [action] NVARCHAR(64) NOT NULL,
          [actor_user_id] INT NULL,
          [actor_username] NVARCHAR(160) NULL,
          [from_state] NVARCHAR(48) NULL,
          [to_state] NVARCHAR(48) NULL,
          [source_summary] NVARCHAR(512) NULL,
          [destination_summary] NVARCHAR(512) NULL,
          [reauthorized] BIT NOT NULL CONSTRAINT [DF_db_mig_audit_reauth] DEFAULT (0),
          [outcome] NVARCHAR(32) NOT NULL CONSTRAINT [DF_db_mig_audit_outcome] DEFAULT (N'SUCCESS'),
          [details_json] NVARCHAR(MAX) NULL,
          [occurred_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_db_migration_audit_events] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_db_migration_audit_job' AND object_id = OBJECT_ID(N'[dbo].[db_migration_audit_events]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_db_migration_audit_job] ON [dbo].[db_migration_audit_events] ([job_id], [occurred_at]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_db_migration_audit_action' AND object_id = OBJECT_ID(N'[dbo].[db_migration_audit_events]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_db_migration_audit_action] ON [dbo].[db_migration_audit_events] ([action], [occurred_at]);
      END;`,
    ],
  };
