// Schema migration 2026.11.008 (mssql): add_enterprise_rbac_foundation
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_008_add_enterprise_rbac_foundation: SchemaMigrationDefinition = {
    version: '2026.11.008',
    name: 'add_enterprise_rbac_foundation',
    description:
      'Creates normalized Enterprise RBAC tables (rbac_roles, rbac_permissions, rbac_role_permissions, rbac_user_role_assignments, rbac_delegation_rules, rbac_workflow_delegations, rbac_audit_events, rbac_authz_version) with strict scope CHECK constraints, foreign keys, and indexes.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[rbac_roles]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_roles] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(160) NOT NULL,
          [description] NVARCHAR(512) NULL,
          [scope_level] NVARCHAR(16) NOT NULL,
          [is_system] BIT NOT NULL CONSTRAINT [DF_rbac_roles_is_system] DEFAULT (0),
          [is_protected] BIT NOT NULL CONSTRAINT [DF_rbac_roles_is_protected] DEFAULT (0),
          [is_active] BIT NOT NULL CONSTRAINT [DF_rbac_roles_is_active] DEFAULT (1),
          [hierarchy_rank] INT NOT NULL CONSTRAINT [DF_rbac_roles_rank] DEFAULT (10),
          [max_delegation_rank] INT NOT NULL CONSTRAINT [DF_rbac_roles_max_del] DEFAULT (0),
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_roles] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_rbac_roles_code] UNIQUE ([code]),
          CONSTRAINT [CK_rbac_roles_scope] CHECK ([scope_level] IN (N'GLOBAL', N'COMPANY', N'SITE', N'SELF'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_permissions]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_permissions] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [code] NVARCHAR(128) NOT NULL,
          [module] NVARCHAR(64) NOT NULL,
          [resource] NVARCHAR(64) NOT NULL,
          [action] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(160) NOT NULL,
          [description] NVARCHAR(512) NULL,
          [sensitivity] NVARCHAR(16) NOT NULL CONSTRAINT [DF_rbac_perms_sens] DEFAULT (N'STANDARD'),
          [scope_requirement] NVARCHAR(16) NOT NULL CONSTRAINT [DF_rbac_perms_scope] DEFAULT (N'COMPANY'),
          [requires_maker_checker] BIT NOT NULL CONSTRAINT [DF_rbac_perms_mc] DEFAULT (0),
          [is_system] BIT NOT NULL CONSTRAINT [DF_rbac_perms_sys] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_permissions] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_rbac_permissions_code] UNIQUE ([code]),
          CONSTRAINT [CK_rbac_perms_sens] CHECK ([sensitivity] IN (N'STANDARD', N'ELEVATED', N'CRITICAL')),
          CONSTRAINT [CK_rbac_perms_scope] CHECK ([scope_requirement] IN (N'GLOBAL', N'COMPANY', N'SITE', N'SELF', N'ANY'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_role_permissions]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_role_permissions] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [role_id] INT NOT NULL,
          [permission_id] INT NOT NULL,
          [granted_by_user_id] INT NULL,
          [granted_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_role_permissions] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_rbac_role_permissions_pair] UNIQUE ([role_id], [permission_id]),
          CONSTRAINT [FK_rbac_rp_role] FOREIGN KEY ([role_id]) REFERENCES [dbo].[rbac_roles] ([id]) ON DELETE CASCADE,
          CONSTRAINT [FK_rbac_rp_perm] FOREIGN KEY ([permission_id]) REFERENCES [dbo].[rbac_permissions] ([id]) ON DELETE CASCADE
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_user_role_assignments]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_user_role_assignments] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [user_id] INT NOT NULL,
          [role_id] INT NOT NULL,
          [scope_type] NVARCHAR(16) NOT NULL,
          [company_id] INT NULL,
          [site_id] INT NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_rbac_ura_active] DEFAULT (1),
          [effective_from] NVARCHAR(64) NULL,
          [effective_until] NVARCHAR(64) NULL,
          [assigned_by_user_id] INT NULL,
          [assignment_reason] NVARCHAR(512) NULL,
          [revoked_by_user_id] INT NULL,
          [revoked_at] NVARCHAR(64) NULL,
          [revocation_reason] NVARCHAR(512) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_user_role_assignments] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [FK_rbac_ura_user] FOREIGN KEY ([user_id]) REFERENCES [dbo].[users] ([id]) ON DELETE CASCADE,
          CONSTRAINT [FK_rbac_ura_role] FOREIGN KEY ([role_id]) REFERENCES [dbo].[rbac_roles] ([id]),
          CONSTRAINT [FK_rbac_ura_company] FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]),
          CONSTRAINT [FK_rbac_ura_site] FOREIGN KEY ([site_id]) REFERENCES [dbo].[sites] ([id]),
          CONSTRAINT [CK_rbac_ura_scope_type] CHECK ([scope_type] IN (N'GLOBAL', N'COMPANY', N'SITE')),
          CONSTRAINT [CK_rbac_ura_scope_match] CHECK (
            ([scope_type] = N'GLOBAL' AND [company_id] IS NULL AND [site_id] IS NULL) OR
            ([scope_type] = N'COMPANY' AND [company_id] IS NOT NULL AND [site_id] IS NULL) OR
            ([scope_type] = N'SITE' AND [company_id] IS NOT NULL AND [site_id] IS NOT NULL)
          )
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_delegation_rules]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_delegation_rules] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [delegator_role_id] INT NOT NULL,
          [target_role_id] INT NOT NULL,
          [allowed_scope_types] NVARCHAR(255) NOT NULL CONSTRAINT [DF_rbac_del_scopes] DEFAULT (N'["COMPANY"]'),
          [can_grant_custom_roles] BIT NOT NULL CONSTRAINT [DF_rbac_del_custom] DEFAULT (0),
          [can_manage_role_permissions] BIT NOT NULL CONSTRAINT [DF_rbac_del_manage] DEFAULT (0),
          [max_sensitivity] NVARCHAR(16) NOT NULL CONSTRAINT [DF_rbac_del_sens] DEFAULT (N'STANDARD'),
          [is_active] BIT NOT NULL CONSTRAINT [DF_rbac_del_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_delegation_rules] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_rbac_delegation_pair] UNIQUE ([delegator_role_id], [target_role_id]),
          CONSTRAINT [FK_rbac_del_delegator] FOREIGN KEY ([delegator_role_id]) REFERENCES [dbo].[rbac_roles] ([id]),
          CONSTRAINT [FK_rbac_del_target] FOREIGN KEY ([target_role_id]) REFERENCES [dbo].[rbac_roles] ([id]),
          CONSTRAINT [CK_rbac_del_sens] CHECK ([max_sensitivity] IN (N'STANDARD', N'ELEVATED', N'CRITICAL'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_workflow_delegations]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_workflow_delegations] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [delegator_user_id] INT NOT NULL,
          [delegate_user_id] INT NOT NULL,
          [permission_code] NVARCHAR(128) NOT NULL,
          [scope_type] NVARCHAR(16) NOT NULL,
          [company_id] INT NOT NULL,
          [site_id] INT NULL,
          [valid_from] NVARCHAR(64) NOT NULL,
          [valid_until] NVARCHAR(64) NOT NULL,
          [reason] NVARCHAR(512) NOT NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_rbac_wf_del_active] DEFAULT (1),
          [revoked_by_user_id] INT NULL,
          [revoked_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_workflow_delegations] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [FK_rbac_wf_del_delegator] FOREIGN KEY ([delegator_user_id]) REFERENCES [dbo].[users] ([id]),
          CONSTRAINT [FK_rbac_wf_del_delegate] FOREIGN KEY ([delegate_user_id]) REFERENCES [dbo].[users] ([id]),
          CONSTRAINT [FK_rbac_wf_del_company] FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]),
          CONSTRAINT [FK_rbac_wf_del_site] FOREIGN KEY ([site_id]) REFERENCES [dbo].[sites] ([id]),
          CONSTRAINT [CK_rbac_wf_del_diff] CHECK ([delegator_user_id] <> [delegate_user_id]),
          CONSTRAINT [CK_rbac_wf_del_scope] CHECK (
            ([scope_type] = N'COMPANY' AND [site_id] IS NULL) OR
            ([scope_type] = N'SITE' AND [site_id] IS NOT NULL)
          )
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_audit_events]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_audit_events] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [event_type] NVARCHAR(64) NOT NULL,
          [actor_user_id] INT NULL,
          [target_user_id] INT NULL,
          [target_role_id] INT NULL,
          [company_id] INT NULL,
          [site_id] INT NULL,
          [permission_code] NVARCHAR(128) NULL,
          [decision] NVARCHAR(16) NOT NULL,
          [reason] NVARCHAR(1024) NULL,
          [metadata_json] NVARCHAR(MAX) NULL,
          [ip_address] NVARCHAR(128) NULL,
          [occurred_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_audit_events] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_rbac_audit_decision] CHECK ([decision] IN (N'ALLOW', N'DENY', N'CHANGE', N'OVERRIDE'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[rbac_authz_version]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[rbac_authz_version] (
          [id] INT NOT NULL,
          [version] INT NOT NULL CONSTRAINT [DF_rbac_authz_version_v] DEFAULT (1),
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_rbac_authz_version] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_rbac_authz_version_id] CHECK ([id] = 1)
        );
        INSERT INTO [dbo].[rbac_authz_version] ([id], [version], [updated_at])
        VALUES (1, 1, N'2026-11-28T00:00:00.000Z');
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_rbac_ura_user_active' AND object_id = OBJECT_ID(N'[dbo].[rbac_user_role_assignments]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_rbac_ura_user_active] ON [dbo].[rbac_user_role_assignments] ([user_id], [is_active]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_rbac_ura_company_site' AND object_id = OBJECT_ID(N'[dbo].[rbac_user_role_assignments]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_rbac_ura_company_site] ON [dbo].[rbac_user_role_assignments] ([company_id], [site_id], [is_active]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_rbac_wf_del_delegate' AND object_id = OBJECT_ID(N'[dbo].[rbac_workflow_delegations]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_rbac_wf_del_delegate] ON [dbo].[rbac_workflow_delegations] ([delegate_user_id], [is_active], [valid_from], [valid_until]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_rbac_audit_occurred' AND object_id = OBJECT_ID(N'[dbo].[rbac_audit_events]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_rbac_audit_occurred] ON [dbo].[rbac_audit_events] ([occurred_at]);
      END;`,
    ],
  };
