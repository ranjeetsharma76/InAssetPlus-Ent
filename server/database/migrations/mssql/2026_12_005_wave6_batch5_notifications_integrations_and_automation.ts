// Schema migration 2026.12.005 (mssql): wave6_batch5_notifications_integrations_and_automation
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_005_wave6_batch5_notifications_integrations_and_automation: SchemaMigrationDefinition = {
    version: '2026.12.005',
    name: 'wave6_batch5_notifications_integrations_and_automation',
    description:
      'Wave 6I (SQL Server): Event-driven notification rules, in-app notification inbox, outbound webhook & ERP integration connectors with encrypted secrets and circuit breakers, durable transactional outbox & Dead-Letter Queue (DLQ), delivery attempt telemetry, and lease-locked scheduled automation jobs.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[integration_endpoints]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[integration_endpoints] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [connector_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_ie_type] DEFAULT (N'WEBHOOK'),
          [target_url] NVARCHAR(1000) NOT NULL,
          [http_method] NVARCHAR(16) NOT NULL CONSTRAINT [DF_ie_meth] DEFAULT (N'POST'),
          [event_types_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_ie_ev] DEFAULT (N'["*"]'),
          [auth_mode] NVARCHAR(32) NOT NULL CONSTRAINT [DF_ie_auth] DEFAULT (N'HMAC_SHA256'),
          [auth_header_name] NVARCHAR(128) NULL,
          [secret_vault_ref] NVARCHAR(200) NULL,
          [encrypted_secret_json] NVARCHAR(MAX) NULL,
          [secret_last4] NVARCHAR(16) NULL,
          [custom_headers_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_ie_hdr] DEFAULT (N'{}'),
          [timeout_ms] INT NOT NULL CONSTRAINT [DF_ie_to] DEFAULT (10000),
          [max_retries] INT NOT NULL CONSTRAINT [DF_ie_ret] DEFAULT (3),
          [is_enabled] INT NOT NULL CONSTRAINT [DF_ie_en] DEFAULT (1),
          [circuit_state] NVARCHAR(24) NOT NULL CONSTRAINT [DF_ie_cs] DEFAULT (N'CLOSED'),
          [consecutive_failures] INT NOT NULL CONSTRAINT [DF_ie_cf] DEFAULT (0),
          [circuit_open_until] NVARCHAR(64) NULL,
          [last_success_at] NVARCHAR(64) NULL,
          [last_failure_at] NVARCHAR(64) NULL,
          [last_error_message] NVARCHAR(1000) NULL,
          [created_by_user_id] INT NULL,
          [updated_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_integration_endpoints] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_integration_endpoints_code] UNIQUE ([company_id], [code])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[notification_rules]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[notification_rules] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [event_type] NVARCHAR(128) NOT NULL,
          [severity_min] NVARCHAR(24) NOT NULL CONSTRAINT [DF_nr_sev] DEFAULT (N'INFO'),
          [channel_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_nr_ch] DEFAULT (N'IN_APP'),
          [recipient_roles_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_nr_roles] DEFAULT (N'["Administrator","AssetManager"]'),
          [recipient_emails_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_nr_emails] DEFAULT (N'[]'),
          [webhook_endpoint_id] INT NULL,
          [throttle_minutes] INT NOT NULL CONSTRAINT [DF_nr_thr] DEFAULT (0),
          [is_enabled] INT NOT NULL CONSTRAINT [DF_nr_en] DEFAULT (1),
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_notification_rules] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[in_app_notifications]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[in_app_notifications] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [user_id] INT NOT NULL,
          [rule_id] INT NULL,
          [event_type] NVARCHAR(128) NOT NULL,
          [severity] NVARCHAR(24) NOT NULL CONSTRAINT [DF_ian_sev] DEFAULT (N'INFO'),
          [title] NVARCHAR(300) NOT NULL,
          [message] NVARCHAR(2000) NOT NULL,
          [entity_type] NVARCHAR(64) NULL,
          [entity_id] INT NULL,
          [action_url] NVARCHAR(500) NULL,
          [dedup_key] NVARCHAR(256) NULL,
          [is_read] INT NOT NULL CONSTRAINT [DF_ian_rd] DEFAULT (0),
          [read_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_in_app_notifications] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[integration_outbox_events]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[integration_outbox_events] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [idempotency_key] NVARCHAR(256) NOT NULL,
          [event_type] NVARCHAR(128) NOT NULL,
          [severity] NVARCHAR(24) NOT NULL CONSTRAINT [DF_ioe_sev] DEFAULT (N'INFO'),
          [entity_type] NVARCHAR(64) NULL,
          [entity_id] INT NULL,
          [channel_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_ioe_ch] DEFAULT (N'WEBHOOK'),
          [endpoint_id] INT NULL,
          [rule_id] INT NULL,
          [recipient_summary] NVARCHAR(500) NULL,
          [payload_json] NVARCHAR(MAX) NOT NULL,
          [payload_sha256] NVARCHAR(128) NOT NULL,
          [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_ioe_st] DEFAULT (N'PENDING'),
          [attempt_count] INT NOT NULL CONSTRAINT [DF_ioe_ac] DEFAULT (0),
          [max_retries] INT NOT NULL CONSTRAINT [DF_ioe_mr] DEFAULT (3),
          [next_attempt_at] NVARCHAR(64) NOT NULL,
          [last_http_status] INT NULL,
          [last_response_excerpt] NVARCHAR(1000) NULL,
          [last_error] NVARCHAR(1000) NULL,
          [delivered_at] NVARCHAR(64) NULL,
          [replayed_from_dlq_count] INT NOT NULL CONSTRAINT [DF_ioe_rep] DEFAULT (0),
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_integration_outbox_events] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_integration_outbox_idem] UNIQUE ([idempotency_key])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[integration_delivery_attempts]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[integration_delivery_attempts] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [outbox_event_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [endpoint_id] INT NULL,
          [attempt_number] INT NOT NULL,
          [status] NVARCHAR(32) NOT NULL,
          [http_status] INT NULL,
          [duration_ms] INT NOT NULL CONSTRAINT [DF_ida_dur] DEFAULT (0),
          [signature_header_present] INT NOT NULL CONSTRAINT [DF_ida_sig] DEFAULT (0),
          [response_excerpt] NVARCHAR(1000) NULL,
          [error_message] NVARCHAR(1000) NULL,
          [attempted_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_integration_delivery_attempts] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[automation_job_schedules]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[automation_job_schedules] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [job_key] NVARCHAR(128) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [job_type] NVARCHAR(64) NOT NULL,
          [interval_minutes] INT NOT NULL CONSTRAINT [DF_ajs_int] DEFAULT (60),
          [is_enabled] INT NOT NULL CONSTRAINT [DF_ajs_en] DEFAULT (1),
          [config_json] NVARCHAR(MAX) NOT NULL CONSTRAINT [DF_ajs_cfg] DEFAULT (N'{}'),
          [next_run_at] NVARCHAR(64) NOT NULL,
          [last_run_at] NVARCHAR(64) NULL,
          [last_run_status] NVARCHAR(32) NULL,
          [last_run_summary] NVARCHAR(1000) NULL,
          [consecutive_failures] INT NOT NULL CONSTRAINT [DF_ajs_cf] DEFAULT (0),
          [locked_by] NVARCHAR(128) NULL,
          [lock_expires_at] NVARCHAR(64) NULL,
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_automation_job_schedules] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_automation_job_key] UNIQUE ([company_id], [job_key])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[automation_job_runs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[automation_job_runs] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [schedule_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [job_type] NVARCHAR(64) NOT NULL,
          [trigger_type] NVARCHAR(24) NOT NULL CONSTRAINT [DF_ajr_tr] DEFAULT (N'SCHEDULED'),
          [triggered_by_user_id] INT NULL,
          [status] NVARCHAR(32) NOT NULL,
          [items_processed] INT NOT NULL CONSTRAINT [DF_ajr_cnt] DEFAULT (0),
          [summary_text] NVARCHAR(1000) NULL,
          [error_message] NVARCHAR(1000) NULL,
          [duration_ms] INT NOT NULL CONSTRAINT [DF_ajr_dur] DEFAULT (0),
          [started_at] NVARCHAR(64) NOT NULL,
          [completed_at] NVARCHAR(64) NULL,
          CONSTRAINT [PK_automation_job_runs] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
    ],
  };
