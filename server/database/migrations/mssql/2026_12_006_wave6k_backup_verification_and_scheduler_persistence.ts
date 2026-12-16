// Schema migration 2026.12.006 (mssql): wave6k_backup_verification_and_scheduler_persistence
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_006_wave6k_backup_verification_and_scheduler_persistence: SchemaMigrationDefinition = {
    version: '2026.12.006',
    name: 'wave6k_backup_verification_and_scheduler_persistence',
    description:
      'Adds backup verification timestamps, schema version and origin metadata to backups, plus retention duration, destination directory, verification timestamp, and failure telemetry to backup_schedules (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.backups', N'last_verified_at') IS NULL
         ALTER TABLE [dbo].[backups] ADD [last_verified_at] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.backups', N'verification_status') IS NULL
         ALTER TABLE [dbo].[backups] ADD [verification_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_backups_ver_status] DEFAULT (N'UNVERIFIED');`,
      `IF COL_LENGTH(N'dbo.backups', N'source_origin') IS NULL
         ALTER TABLE [dbo].[backups] ADD [source_origin] NVARCHAR(32) NOT NULL CONSTRAINT [DF_backups_origin] DEFAULT (N'SERVER_GENERATED');`,
      `IF COL_LENGTH(N'dbo.backups', N'schema_version') IS NULL
         ALTER TABLE [dbo].[backups] ADD [schema_version] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'retention_days') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [retention_days] INT NOT NULL CONSTRAINT [DF_bkpsched_ret_days] DEFAULT (30);`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'destination_dir') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [destination_dir] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'last_verified_at') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [last_verified_at] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'last_error') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [last_error] NVARCHAR(1000) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'consecutive_failures') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [consecutive_failures] INT NOT NULL CONSTRAINT [DF_bkpsched_fail_cnt] DEFAULT (0);`,
    ],
  };
