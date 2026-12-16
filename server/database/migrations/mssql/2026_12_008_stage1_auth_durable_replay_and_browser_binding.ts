// Schema migration 2026.12.008 (mssql): stage1_auth_durable_replay_and_browser_binding
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_008_stage1_auth_durable_replay_and_browser_binding: SchemaMigrationDefinition = {
    version: '2026.12.008',
    name: 'stage1_auth_durable_replay_and_browser_binding',
    description:
      'Stage 1 Auth & Secrets: Adds browser_binding_hash to auth_oidc_transactions, durable auth_replay_nonces for IIS/OIDC replay defense, and durable single-use auth_oidc_exchange_tickets (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.auth_oidc_transactions', N'browser_binding_hash') IS NULL
         ALTER TABLE [dbo].[auth_oidc_transactions] ADD [browser_binding_hash] NVARCHAR(128) NULL;`,
      `IF OBJECT_ID(N'[dbo].[auth_replay_nonces]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[auth_replay_nonces] (
          [nonce_hash] NVARCHAR(128) NOT NULL PRIMARY KEY,
          [scope] NVARCHAR(64) NOT NULL,
          [expires_at] NVARCHAR(64) NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_auth_replay_nonces_exp' AND object_id = OBJECT_ID(N'[dbo].[auth_replay_nonces]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_auth_replay_nonces_exp] ON [dbo].[auth_replay_nonces] ([expires_at]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[auth_oidc_exchange_tickets]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[auth_oidc_exchange_tickets] (
          [ticket_hash] NVARCHAR(128) NOT NULL PRIMARY KEY,
          [browser_binding_hash] NVARCHAR(128) NULL,
          [payload_json] NVARCHAR(MAX) NOT NULL,
          [return_to] NVARCHAR(512) NOT NULL,
          [expires_at] NVARCHAR(64) NOT NULL,
          [consumed_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_auth_oidc_tickets_exp' AND object_id = OBJECT_ID(N'[dbo].[auth_oidc_exchange_tickets]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_auth_oidc_tickets_exp] ON [dbo].[auth_oidc_exchange_tickets] ([expires_at]);
      END;`,
    ],
  };
