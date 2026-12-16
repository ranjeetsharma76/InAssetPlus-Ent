// Schema migration 2026.11.004 (mssql): harden_session_token_digest_storage
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_004_harden_session_token_digest_storage: SchemaMigrationDefinition = {
    version: '2026.11.004',
    name: 'harden_session_token_digest_storage',
    description:
      'Adds SHA-256 session token digest storage, non-authenticating session_public_id, and absolute_expires_at to user_sessions, and revokes any pre-existing plaintext session tokens.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'session_token_hash') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions] ADD [session_token_hash] NVARCHAR(128) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'session_public_id') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions] ADD [session_public_id] NVARCHAR(64) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'absolute_expires_at') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions] ADD [absolute_expires_at] NVARCHAR(64) NULL;
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_user_sessions_token_hash' AND object_id = OBJECT_ID(N'[dbo].[user_sessions]'))
      BEGIN
        CREATE UNIQUE NONCLUSTERED INDEX [idx_user_sessions_token_hash]
        ON [dbo].[user_sessions] ([session_token_hash])
        WHERE [session_token_hash] IS NOT NULL;
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_user_sessions_public_id' AND object_id = OBJECT_ID(N'[dbo].[user_sessions]'))
      BEGIN
        CREATE UNIQUE NONCLUSTERED INDEX [idx_user_sessions_public_id]
        ON [dbo].[user_sessions] ([session_public_id])
        WHERE [session_public_id] IS NOT NULL;
      END;`,
      `UPDATE [dbo].[user_sessions]
       SET [revoked_at] = COALESCE([revoked_at], N'2026-11-27T00:00:00.000Z'),
           [session_token] = N'revoked_legacy_' + CAST([id] AS NVARCHAR(20)),
           [session_public_id] = COALESCE([session_public_id], N'sid_legacy_' + CAST([id] AS NVARCHAR(20)))
       WHERE [session_token_hash] IS NULL;`,
    ],
  };
