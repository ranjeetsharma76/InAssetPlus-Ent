// Schema migration 2026.12.012 (mssql): access_recovery_password_reset_tickets
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_012_access_recovery_password_reset_tickets: SchemaMigrationDefinition = {
    version: '2026.12.012',
    name: 'access_recovery_password_reset_tickets',
    description:
      'Adds password_reset_tickets for administrator-issued one-time password reset codes (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[password_reset_tickets]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[password_reset_tickets] (
          [id] INT IDENTITY(1,1) NOT NULL CONSTRAINT [PK_password_reset_tickets] PRIMARY KEY,
          [user_id] INT NOT NULL,
          [code_hash] NVARCHAR(128) NOT NULL,
          [issued_by_user_id] INT NULL,
          [reset_mfa] INT NOT NULL CONSTRAINT [DF_password_reset_tickets_mfa] DEFAULT (0),
          [attempt_count] INT NOT NULL CONSTRAINT [DF_password_reset_tickets_attempts] DEFAULT (0),
          [expires_at] NVARCHAR(64) NOT NULL,
          [used_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [FK_password_reset_tickets_user] FOREIGN KEY ([user_id]) REFERENCES [dbo].[users]([id]) ON DELETE CASCADE
        );
        CREATE INDEX [IX_password_reset_tickets_user] ON [dbo].[password_reset_tickets]([user_id]);
      END;`,
    ],
  };
