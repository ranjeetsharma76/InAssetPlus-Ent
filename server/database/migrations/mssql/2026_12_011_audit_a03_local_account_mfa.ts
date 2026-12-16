// Schema migration 2026.12.011 (mssql): audit_a03_local_account_mfa
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_011_audit_a03_local_account_mfa: SchemaMigrationDefinition = {
    version: '2026.12.011',
    name: 'audit_a03_local_account_mfa',
    description:
      'Adds user_mfa_factors for TOTP two-step verification on local accounts (MSSQL parity, audit A-03).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[user_mfa_factors]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[user_mfa_factors] (
          [user_id] INT NOT NULL CONSTRAINT [PK_user_mfa_factors] PRIMARY KEY,
          [totp_secret_enc] NVARCHAR(MAX) NULL,
          [pending_secret_enc] NVARCHAR(MAX) NULL,
          [pending_created_at] NVARCHAR(64) NULL,
          [is_enabled] BIT NOT NULL CONSTRAINT [DF_user_mfa_factors_enabled] DEFAULT (0),
          [enabled_at] NVARCHAR(64) NULL,
          [last_used_step] BIGINT NOT NULL CONSTRAINT [DF_user_mfa_factors_step] DEFAULT (0),
          [recovery_codes_json] NVARCHAR(MAX) NULL,
          [recovery_codes_generated_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [FK_user_mfa_factors_user] FOREIGN KEY ([user_id]) REFERENCES [dbo].[users]([id]) ON DELETE CASCADE
        );
      END;`,
    ],
  };
