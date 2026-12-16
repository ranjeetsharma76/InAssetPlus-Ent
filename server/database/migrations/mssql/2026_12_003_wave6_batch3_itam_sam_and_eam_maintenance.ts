// Schema migration 2026.12.003 (mssql): wave6_batch3_itam_sam_and_eam_maintenance
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_003_wave6_batch3_itam_sam_and_eam_maintenance: SchemaMigrationDefinition = {
    version: '2026.12.003',
    provider: 'mssql',
    name: 'wave6_batch3_itam_sam_and_eam_maintenance',
    description:
      'Wave 6D + Wave 6E additive SQL Server parity schema: ITAM hardware discovery runs & drift snapshots, CMDB relationships, discovered software installations, SAM reclamation policies, incident SLA tracking, EAM PM schedules, work-order tasks, spare-part movement ledger, meter rollover tracking, and work-order reliability/downtime fields.',
    upSql: [
      `IF OBJECT_ID(N'[dbo].[itam_discovery_runs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[itam_discovery_runs] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [run_number] NVARCHAR(64) NOT NULL,
          [source_system] NVARCHAR(64) NOT NULL CONSTRAINT [DF_idr_src] DEFAULT (N'AGENT_SYNC'),
          [total_records] INT NOT NULL CONSTRAINT [DF_idr_tot] DEFAULT (0),
          [matched_count] INT NOT NULL CONSTRAINT [DF_idr_mat] DEFAULT (0),
          [drifted_count] INT NOT NULL CONSTRAINT [DF_idr_drf] DEFAULT (0),
          [unmatched_count] INT NOT NULL CONSTRAINT [DF_idr_unm] DEFAULT (0),
          [software_detected_count] INT NOT NULL CONSTRAINT [DF_idr_sw] DEFAULT (0),
          [actor_user_id] INT NULL,
          [started_at] NVARCHAR(64) NOT NULL,
          [completed_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_itam_discovery_runs] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_itam_discovery_runs_no] UNIQUE ([run_number])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[itam_discovery_snapshots]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[itam_discovery_snapshots] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [run_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [hostname] NVARCHAR(255) NULL,
          [os_name] NVARCHAR(128) NULL,
          [os_version] NVARCHAR(128) NULL,
          [firmware_version] NVARCHAR(128) NULL,
          [ip_address] NVARCHAR(64) NULL,
          [mac_address] NVARCHAR(64) NULL,
          [cpu_spec] NVARCHAR(255) NULL,
          [ram_gb] INT NULL,
          [storage_gb] INT NULL,
          [mdm_enrolled] INT NOT NULL CONSTRAINT [DF_ids_mdm] DEFAULT (1),
          [drift_detected] INT NOT NULL CONSTRAINT [DF_ids_drf] DEFAULT (0),
          [drift_summary_json] NVARCHAR(MAX) NULL,
          [observed_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_itam_discovery_snapshots] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[itam_cmdb_relationships]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[itam_cmdb_relationships] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [source_asset_id] INT NOT NULL,
          [target_asset_id] INT NOT NULL,
          [relationship_type] NVARCHAR(32) NOT NULL,
          [criticality] NVARCHAR(16) NOT NULL CONSTRAINT [DF_icr_crit] DEFAULT (N'MEDIUM'),
          [notes] NVARCHAR(500) NULL,
          [is_active] INT NOT NULL CONSTRAINT [DF_icr_act] DEFAULT (1),
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_itam_cmdb_relationships] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[itam_software_installations]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[itam_software_installations] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [license_id] INT NULL,
          [software_name] NVARCHAR(255) NOT NULL,
          [publisher] NVARCHAR(255) NOT NULL CONSTRAINT [DF_isi_pub] DEFAULT (N'Unknown'),
          [version] NVARCHAR(64) NULL,
          [is_authorized] INT NOT NULL CONSTRAINT [DF_isi_auth] DEFAULT (1),
          [last_seen_at] NVARCHAR(64) NOT NULL,
          [first_seen_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_itam_software_installations] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[itam_sam_reclamation_policies]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[itam_sam_reclamation_policies] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [license_id] INT NULL,
          [policy_name] NVARCHAR(200) NOT NULL,
          [inactivity_days_threshold] INT NOT NULL CONSTRAINT [DF_isrp_days] DEFAULT (30),
          [auto_flag_candidates] INT NOT NULL CONSTRAINT [DF_isrp_auto] DEFAULT (1),
          [is_active] INT NOT NULL CONSTRAINT [DF_isrp_act] DEFAULT (1),
          [updated_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_itam_sam_reclamation_policies] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF COL_LENGTH(N'dbo.itam_incidents', N'sla_due_at') IS NULL ALTER TABLE [dbo].[itam_incidents] ADD [sla_due_at] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.itam_incidents', N'sla_breached') IS NULL ALTER TABLE [dbo].[itam_incidents] ADD [sla_breached] INT NOT NULL CONSTRAINT [DF_iinc_slab] DEFAULT (0);`,
      `IF OBJECT_ID(N'[dbo].[eam_pm_schedules]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[eam_pm_schedules] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [schedule_code] NVARCHAR(64) NOT NULL,
          [asset_id] INT NOT NULL,
          [title] NVARCHAR(255) NOT NULL,
          [wo_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_eps_wotype] DEFAULT (N'PREVENTIVE'),
          [trigger_type] NVARCHAR(24) NOT NULL CONSTRAINT [DF_eps_trig] DEFAULT (N'TIME_BASED'),
          [frequency_days] INT NULL,
          [next_due_date] NVARCHAR(32) NULL,
          [meter_interval] FLOAT NULL,
          [last_triggered_meter] FLOAT NULL,
          [next_due_meter] FLOAT NULL,
          [lead_time_days] INT NOT NULL CONSTRAINT [DF_eps_lead] DEFAULT (7),
          [estimated_hours] FLOAT NOT NULL CONSTRAINT [DF_eps_hrs] DEFAULT (2),
          [priority] NVARCHAR(16) NOT NULL CONSTRAINT [DF_eps_prio] DEFAULT (N'MEDIUM'),
          [checklist_json] NVARCHAR(MAX) NULL,
          [is_active] INT NOT NULL CONSTRAINT [DF_eps_act] DEFAULT (1),
          [last_generated_wo_id] INT NULL,
          [last_completed_at] NVARCHAR(64) NULL,
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_eam_pm_schedules] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_eam_pm_schedules_code] UNIQUE ([company_id], [schedule_code])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[eam_work_order_tasks]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[eam_work_order_tasks] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [work_order_id] INT NOT NULL,
          [sequence_no] INT NOT NULL CONSTRAINT [DF_ewot_seq] DEFAULT (1),
          [task_title] NVARCHAR(300) NOT NULL,
          [is_completed] INT NOT NULL CONSTRAINT [DF_ewot_comp] DEFAULT (0),
          [completed_by_user_id] INT NULL,
          [completed_at] NVARCHAR(64) NULL,
          [notes] NVARCHAR(500) NULL,
          CONSTRAINT [PK_eam_work_order_tasks] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[eam_spare_part_movements]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[eam_spare_part_movements] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [spare_part_id] INT NOT NULL,
          [work_order_id] INT NULL,
          [movement_type] NVARCHAR(24) NOT NULL,
          [quantity_delta] INT NOT NULL,
          [balance_after] INT NOT NULL,
          [unit_cost] FLOAT NOT NULL CONSTRAINT [DF_espm_cost] DEFAULT (0),
          [reference_code] NVARCHAR(128) NULL,
          [notes] NVARCHAR(500) NULL,
          [actor_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_eam_spare_part_movements] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF COL_LENGTH(N'dbo.eam_work_orders', N'pm_schedule_id') IS NULL ALTER TABLE [dbo].[eam_work_orders] ADD [pm_schedule_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.eam_work_orders', N'downtime_hours') IS NULL ALTER TABLE [dbo].[eam_work_orders] ADD [downtime_hours] FLOAT NOT NULL CONSTRAINT [DF_ewo_dt] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.eam_work_orders', N'failure_code') IS NULL ALTER TABLE [dbo].[eam_work_orders] ADD [failure_code] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.eam_work_orders', N'root_cause') IS NULL ALTER TABLE [dbo].[eam_work_orders] ADD [root_cause] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.eam_work_orders', N'total_cost') IS NULL ALTER TABLE [dbo].[eam_work_orders] ADD [total_cost] FLOAT NOT NULL CONSTRAINT [DF_ewo_tc] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.eam_work_orders', N'cancelled_reason') IS NULL ALTER TABLE [dbo].[eam_work_orders] ADD [cancelled_reason] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.eam_meter_readings', N'is_rollover') IS NULL ALTER TABLE [dbo].[eam_meter_readings] ADD [is_rollover] INT NOT NULL CONSTRAINT [DF_emr_roll] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.eam_meter_readings', N'previous_reading') IS NULL ALTER TABLE [dbo].[eam_meter_readings] ADD [previous_reading] FLOAT NULL;`,
      `IF COL_LENGTH(N'dbo.eam_meter_readings', N'delta_value') IS NULL ALTER TABLE [dbo].[eam_meter_readings] ADD [delta_value] FLOAT NOT NULL CONSTRAINT [DF_emr_delta] DEFAULT (0);`,
    ],
  };
