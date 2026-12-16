// Schema migration 2026.12.004 (mssql): wave6_batch4_procurement_warranties_verification_and_capex_budget
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_004_wave6_batch4_procurement_warranties_verification_and_capex_budget: SchemaMigrationDefinition = {
    version: '2026.12.004',
    name: 'wave6_batch4_procurement_warranties_verification_and_capex_budget',
    description:
      'Wave 6 Batch 4 (6F + 6G) SQL Server parity: Procurement GRN & 3-way match receipts, warranty claims, contract SLA evaluations, unrecorded/found verification assets, campaign sign-off, multi-year CAPEX plans & allocations, budget commitments/encumbrances, and governed budget revisions/virements.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[procurement_receipts]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[procurement_receipts] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [procurement_request_id] INT NOT NULL,
          [grn_number] NVARCHAR(64) NOT NULL,
          [po_number] NVARCHAR(128) NULL,
          [received_date] NVARCHAR(32) NOT NULL,
          [received_quantity] INT NOT NULL,
          [accepted_quantity] INT NOT NULL,
          [rejected_quantity] INT NOT NULL CONSTRAINT [DF_prr_rej] DEFAULT (0),
          [unit_cost] FLOAT NOT NULL CONSTRAINT [DF_prr_uc] DEFAULT (0),
          [invoice_number] NVARCHAR(128) NULL,
          [invoice_date] NVARCHAR(32) NULL,
          [invoice_amount] FLOAT NULL,
          [variance_amount] FLOAT NOT NULL CONSTRAINT [DF_prr_var] DEFAULT (0),
          [three_way_match_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_prr_3wm] DEFAULT (N'MATCHED'),
          [variance_override_by_user_id] INT NULL,
          [variance_override_reason] NVARCHAR(500) NULL,
          [capitalization_status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_prr_capst] DEFAULT (N'PENDING'),
          [capitalized_count] INT NOT NULL CONSTRAINT [DF_prr_capcnt] DEFAULT (0),
          [capitalized_at] NVARCHAR(64) NULL,
          [capitalized_by_user_id] INT NULL,
          [inspection_notes] NVARCHAR(1000) NULL,
          [received_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_procurement_receipts] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_procurement_receipts_grn] UNIQUE ([company_id], [grn_number])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_warranty_claims]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_warranty_claims] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [claim_number] NVARCHAR(64) NOT NULL,
          [asset_id] INT NOT NULL,
          [contract_id] INT NULL,
          [vendor_id] INT NULL,
          [coverage_type] NVARCHAR(32) NOT NULL CONSTRAINT [DF_awc_cov] DEFAULT (N'OEM_WARRANTY'),
          [claim_date] NVARCHAR(32) NOT NULL,
          [issue_summary] NVARCHAR(500) NOT NULL,
          [failure_category] NVARCHAR(128) NULL,
          [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_awc_st] DEFAULT (N'SUBMITTED'),
          [claimed_amount] FLOAT NOT NULL CONSTRAINT [DF_awc_clm] DEFAULT (0),
          [recovered_amount] FLOAT NOT NULL CONSTRAINT [DF_awc_rec] DEFAULT (0),
          [vendor_ticket_ref] NVARCHAR(128) NULL,
          [sla_response_due_at] NVARCHAR(64) NULL,
          [resolved_at] NVARCHAR(64) NULL,
          [resolution_notes] NVARCHAR(1000) NULL,
          [created_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_warranty_claims] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_warranty_claims_num] UNIQUE ([company_id], [claim_number])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[contract_sla_logs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[contract_sla_logs] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [contract_id] INT NOT NULL,
          [evaluation_period] NVARCHAR(64) NOT NULL,
          [sla_metric] NVARCHAR(128) NOT NULL,
          [target_value] NVARCHAR(128) NOT NULL,
          [actual_value] NVARCHAR(128) NOT NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_csl_st] DEFAULT (N'MET'),
          [penalty_credit_amount] FLOAT NOT NULL CONSTRAINT [DF_csl_pen] DEFAULT (0),
          [notes] NVARCHAR(1000) NULL,
          [logged_by_user_id] INT NULL,
          [logged_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_contract_sla_logs] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[verification_found_assets]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[verification_found_assets] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [campaign_id] INT NOT NULL,
          [found_tag_or_serial] NVARCHAR(128) NOT NULL,
          [observed_name] NVARCHAR(255) NOT NULL,
          [observed_category] NVARCHAR(128) NULL,
          [observed_site_id] INT NULL,
          [observed_location_text] NVARCHAR(255) NULL,
          [observed_custodian_text] NVARCHAR(255) NULL,
          [condition_observed] NVARCHAR(24) NOT NULL CONSTRAINT [DF_vfa_cond] DEFAULT (N'GOOD'),
          [photo_url] NVARCHAR(500) NULL,
          [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_vfa_st] DEFAULT (N'OPEN'),
          [matched_asset_id] INT NULL,
          [resolution_notes] NVARCHAR(1000) NULL,
          [reported_by_user_id] INT NULL,
          [resolved_by_user_id] INT NULL,
          [reported_at] NVARCHAR(64) NOT NULL,
          [resolved_at] NVARCHAR(64) NULL,
          CONSTRAINT [PK_verification_found_assets] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[capex_plans]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[capex_plans] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [plan_code] NVARCHAR(64) NOT NULL,
          [title] NVARCHAR(255) NOT NULL,
          [description] NVARCHAR(1000) NULL,
          [asset_domain] NVARCHAR(16) NOT NULL,
          [department_id] INT NULL,
          [cost_center_id] INT NULL,
          [site_id] INT NULL,
          [start_fiscal_year] NVARCHAR(16) NOT NULL,
          [horizon_years] INT NOT NULL CONSTRAINT [DF_cp_hor] DEFAULT (3),
          [total_planned_capex] FLOAT NOT NULL CONSTRAINT [DF_cp_cap] DEFAULT (0),
          [total_planned_opex] FLOAT NOT NULL CONSTRAINT [DF_cp_op] DEFAULT (0),
          [expected_roi_pct] FLOAT NULL,
          [payback_months] INT NULL,
          [priority] NVARCHAR(16) NOT NULL CONSTRAINT [DF_cp_prio] DEFAULT (N'MEDIUM'),
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_cp_st] DEFAULT (N'DRAFT'),
          [requested_by_user_id] INT NULL,
          [approved_by_user_id] INT NULL,
          [approved_at] NVARCHAR(64) NULL,
          [approval_notes] NVARCHAR(1000) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_capex_plans] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_capex_plans_code] UNIQUE ([company_id], [plan_code])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[capex_plan_allocations]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[capex_plan_allocations] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [capex_plan_id] INT NOT NULL,
          [fiscal_year] NVARCHAR(16) NOT NULL,
          [planned_capex] FLOAT NOT NULL CONSTRAINT [DF_cpa_cap] DEFAULT (0),
          [planned_opex] FLOAT NOT NULL CONSTRAINT [DF_cpa_op] DEFAULT (0),
          [revised_capex] FLOAT NULL,
          [revised_opex] FLOAT NULL,
          [notes] NVARCHAR(500) NULL,
          CONSTRAINT [PK_capex_plan_allocations] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_capex_plan_alloc_fy] UNIQUE ([capex_plan_id], [fiscal_year])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[budget_commitments]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[budget_commitments] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [fiscal_year] NVARCHAR(16) NOT NULL,
          [asset_domain] NVARCHAR(16) NOT NULL,
          [expense_type] NVARCHAR(16) NOT NULL CONSTRAINT [DF_bc_et] DEFAULT (N'CAPEX'),
          [department_id] INT NULL,
          [cost_center_id] INT NULL,
          [capex_plan_id] INT NULL,
          [procurement_request_id] INT NULL,
          [receipt_id] INT NULL,
          [commitment_stage] NVARCHAR(24) NOT NULL,
          [amount] FLOAT NOT NULL CONSTRAINT [DF_bc_amt] DEFAULT (0),
          [reference_number] NVARCHAR(128) NULL,
          [notes] NVARCHAR(500) NULL,
          [actor_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_budget_commitments] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[budget_revisions]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[budget_revisions] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [fiscal_year] NVARCHAR(16) NOT NULL,
          [revision_number] NVARCHAR(64) NOT NULL,
          [revision_type] NVARCHAR(32) NOT NULL,
          [source_target_id] INT NULL,
          [destination_target_id] INT NULL,
          [expense_type] NVARCHAR(16) NOT NULL,
          [amount] FLOAT NOT NULL,
          [reason] NVARCHAR(500) NOT NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_br_st] DEFAULT (N'APPLIED'),
          [requested_by_user_id] INT NULL,
          [approved_by_user_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_budget_revisions] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_budget_revisions_num] UNIQUE ([company_id], [revision_number])
        );
      END;`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'fiscal_year') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [fiscal_year] NVARCHAR(16) NULL;`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'department_id') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [department_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'cost_center_id') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [cost_center_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'capex_plan_id') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [capex_plan_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'po_date') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [po_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'received_quantity') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [received_quantity] INT NOT NULL CONSTRAINT [DF_pr_recq] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'capitalized_quantity') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [capitalized_quantity] INT NOT NULL CONSTRAINT [DF_pr_capq] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.procurement_requests', N'strict_budget_check') IS NULL ALTER TABLE [dbo].[procurement_requests] ADD [strict_budget_check] INT NOT NULL CONSTRAINT [DF_pr_sbc] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.verification_campaigns', N'signoff_user_id') IS NULL ALTER TABLE [dbo].[verification_campaigns] ADD [signoff_user_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.verification_campaigns', N'signoff_at') IS NULL ALTER TABLE [dbo].[verification_campaigns] ADD [signoff_at] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.verification_campaigns', N'signoff_notes') IS NULL ALTER TABLE [dbo].[verification_campaigns] ADD [signoff_notes] NVARCHAR(1000) NULL;`,
      `IF COL_LENGTH(N'dbo.verification_campaigns', N'signoff_hash') IS NULL ALTER TABLE [dbo].[verification_campaigns] ADD [signoff_hash] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.budget_targets', N'cost_center_id') IS NULL ALTER TABLE [dbo].[budget_targets] ADD [cost_center_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.budget_targets', N'is_locked') IS NULL ALTER TABLE [dbo].[budget_targets] ADD [is_locked] INT NOT NULL CONSTRAINT [DF_bt_lock] DEFAULT (0);`,
    ],
  };
