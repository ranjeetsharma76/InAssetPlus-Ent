// Schema migration 2026.11.011 (mssql): add_enterprise_authentication_and_identity_mapping
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_011_add_enterprise_authentication_and_identity_mapping: SchemaMigrationDefinition = {
    version: '2026.11.011',
    name: 'add_enterprise_authentication_and_identity_mapping',
    description:
      'Adds centralized enterprise authentication provider configuration, normalized external identity mapping, pending external identity review workflow, durable OIDC transaction state, session provider lineage, and protected local emergency administrator flag.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[auth_provider_configs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[auth_provider_configs] (
          [provider_id] NVARCHAR(64) NOT NULL,
          [display_name] NVARCHAR(160) NOT NULL,
          [enabled] BIT NOT NULL CONSTRAINT [DF_auth_prov_enabled] DEFAULT (0),
          [is_default] BIT NOT NULL CONSTRAINT [DF_auth_prov_default] DEFAULT (0),
          [config_status] NVARCHAR(48) NOT NULL CONSTRAINT [DF_auth_prov_status] DEFAULT (N'DISABLED'),
          [config_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_auth_prov_json] DEFAULT (N'{}'),
          [secret_ref_id] NVARCHAR(160) NULL,
          [last_validated_at] NVARCHAR(64) NULL,
          [last_tested_at] NVARCHAR(64) NULL,
          [last_live_verified_at] NVARCHAR(64) NULL,
          [last_diagnostic_status] NVARCHAR(32) NULL,
          [last_diagnostic_message] NVARCHAR(512) NULL,
          [updated_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_auth_provider_configs] PRIMARY KEY CLUSTERED ([provider_id]),
          CONSTRAINT [CK_auth_prov_id] CHECK ([provider_id] IN (N'LOCAL_AUTH', N'IIS_WINDOWS_AUTH', N'MICROSOFT_ENTRA_OIDC', N'ADFS_OIDC')),
          CONSTRAINT [CK_auth_prov_status] CHECK ([config_status] IN (N'DISABLED', N'CONFIGURED', N'VALIDATED', N'CONNECTION_TESTED', N'LIVE_VERIFIED', N'UNAVAILABLE', N'INFRASTRUCTURE_BLOCKED'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[user_external_identities]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[user_external_identities] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [user_id] INT NOT NULL,
          [provider_id] NVARCHAR(64) NOT NULL,
          [issuer_or_tenant] NVARCHAR(256) NOT NULL,
          [external_subject] NVARCHAR(256) NOT NULL,
          [external_username] NVARCHAR(256) NULL,
          [external_email] NVARCHAR(256) NULL,
          [display_name] NVARCHAR(256) NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_user_ext_id_status] DEFAULT (N'ACTIVE'),
          [linked_at] NVARCHAR(64) NOT NULL,
          [linked_by_user_id] INT NULL,
          [revoked_at] NVARCHAR(64) NULL,
          [revoked_by_user_id] INT NULL,
          [last_login_at] NVARCHAR(64) NULL,
          [metadata_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_user_ext_id_meta] DEFAULT (N'{}'),
          CONSTRAINT [PK_user_external_identities] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [FK_user_ext_id_user] FOREIGN KEY ([user_id]) REFERENCES [dbo].[users] ([id]) ON DELETE CASCADE,
          CONSTRAINT [CK_user_ext_id_prov] CHECK ([provider_id] IN (N'IIS_WINDOWS_AUTH', N'MICROSOFT_ENTRA_OIDC', N'ADFS_OIDC')),
          CONSTRAINT [CK_user_ext_id_status] CHECK ([status] IN (N'ACTIVE', N'REVOKED'))
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'uq_user_ext_identities_active' AND object_id = OBJECT_ID(N'[dbo].[user_external_identities]'))
      BEGIN
        CREATE UNIQUE INDEX [uq_user_ext_identities_active]
          ON [dbo].[user_external_identities] ([provider_id], [issuer_or_tenant], [external_subject])
          WHERE [status] = N'ACTIVE';
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_user_ext_identities_user' AND object_id = OBJECT_ID(N'[dbo].[user_external_identities]'))
      BEGIN
        CREATE INDEX [idx_user_ext_identities_user]
          ON [dbo].[user_external_identities] ([user_id], [status]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[pending_external_identities]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[pending_external_identities] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [provider_id] NVARCHAR(64) NOT NULL,
          [issuer_or_tenant] NVARCHAR(256) NOT NULL,
          [external_subject] NVARCHAR(256) NOT NULL,
          [external_username] NVARCHAR(256) NULL,
          [external_email] NVARCHAR(256) NULL,
          [display_name] NVARCHAR(256) NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_pending_ext_status] DEFAULT (N'PENDING'),
          [first_seen_at] NVARCHAR(64) NOT NULL,
          [last_seen_at] NVARCHAR(64) NOT NULL,
          [attempt_count] INT NOT NULL CONSTRAINT [DF_pending_ext_attempts] DEFAULT (1),
          [reviewed_at] NVARCHAR(64) NULL,
          [reviewed_by_user_id] INT NULL,
          [linked_user_id] INT NULL,
          [review_notes] NVARCHAR(512) NULL,
          CONSTRAINT [PK_pending_external_identities] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_pending_ext_prov] CHECK ([provider_id] IN (N'IIS_WINDOWS_AUTH', N'MICROSOFT_ENTRA_OIDC', N'ADFS_OIDC')),
          CONSTRAINT [CK_pending_ext_status] CHECK ([status] IN (N'PENDING', N'APPROVED', N'DENIED'))
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'uq_pending_ext_identities_key' AND object_id = OBJECT_ID(N'[dbo].[pending_external_identities]'))
      BEGIN
        CREATE UNIQUE INDEX [uq_pending_ext_identities_key]
          ON [dbo].[pending_external_identities] ([provider_id], [issuer_or_tenant], [external_subject]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[auth_oidc_transactions]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[auth_oidc_transactions] (
          [state_hash] NVARCHAR(128) NOT NULL,
          [provider_id] NVARCHAR(64) NOT NULL,
          [nonce] NVARCHAR(128) NOT NULL,
          [code_verifier] NVARCHAR(256) NULL,
          [redirect_uri] NVARCHAR(512) NOT NULL,
          [return_to] NVARCHAR(256) NOT NULL CONSTRAINT [DF_oidc_tx_return] DEFAULT (N'/'),
          [flow_mode] NVARCHAR(16) NOT NULL CONSTRAINT [DF_oidc_tx_flow] DEFAULT (N'popup'),
          [ip_address] NVARCHAR(128) NULL,
          [user_agent] NVARCHAR(512) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [expires_at] NVARCHAR(64) NOT NULL,
          [consumed_at] NVARCHAR(64) NULL,
          CONSTRAINT [PK_auth_oidc_transactions] PRIMARY KEY CLUSTERED ([state_hash]),
          CONSTRAINT [CK_oidc_tx_prov] CHECK ([provider_id] IN (N'MICROSOFT_ENTRA_OIDC', N'ADFS_OIDC')),
          CONSTRAINT [CK_oidc_tx_flow] CHECK ([flow_mode] IN (N'popup', N'redirect'))
        );
      END;`,
      `IF COL_LENGTH(N'[dbo].[users]', N'is_emergency_admin') IS NULL
      BEGIN
        ALTER TABLE [dbo].[users]
        ADD [is_emergency_admin] BIT NOT NULL CONSTRAINT [DF_users_emergency_admin] DEFAULT (0);
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'auth_provider') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions]
        ADD [auth_provider] NVARCHAR(64) NOT NULL CONSTRAINT [DF_sessions_auth_provider] DEFAULT (N'LOCAL_AUTH');
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'external_identity_id') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions]
        ADD [external_identity_id] INT NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'is_emergency_session') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions]
        ADD [is_emergency_session] BIT NOT NULL CONSTRAINT [DF_sessions_emergency] DEFAULT (0);
      END;`,
    ],
  };
