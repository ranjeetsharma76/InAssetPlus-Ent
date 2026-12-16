// Schema migration 2026.12.009 (mssql): stage1_password_lifecycle_controls
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_009_stage1_password_lifecycle_controls: SchemaMigrationDefinition = {
    version: '2026.12.009',
    name: 'stage1_password_lifecycle_controls',
    description:
      'Adds must_change_password and password_reset_requested_at to users for first-login password rotation and admin-reviewed reset requests (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.users', N'must_change_password') IS NULL
         ALTER TABLE [dbo].[users] ADD [must_change_password] BIT NOT NULL CONSTRAINT [DF_users_must_change_password] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.users', N'password_reset_requested_at') IS NULL
         ALTER TABLE [dbo].[users] ADD [password_reset_requested_at] NVARCHAR(64) NULL;`,
    ],
  };
