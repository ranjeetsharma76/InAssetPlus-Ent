// Schema migration 2026.12.002 (mssql): wave6_batch2_lifecycle_workflows_and_stage2_import
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_002_wave6_batch2_lifecycle_workflows_and_stage2_import: SchemaMigrationDefinition = {
    version: '2026.12.002',
    provider: 'mssql',
    name: 'wave6_batch2_lifecycle_workflows_and_stage2_import',
    description:
      'Wave 6C + Wave 6H additive SQL Server parity schema: Stage-2 bulk import columns, import batch governance ledger, bulk quantity movements, intra/inter-company transfer workflows, split/merge/component restructures, and maker-checker retirement requests.',
    upSql: [
      `IF COL_LENGTH(N'dbo.assets', N'customer_asset_number') IS NULL ALTER TABLE [dbo].[assets] ADD [customer_asset_number] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'barcode_option') IS NULL ALTER TABLE [dbo].[assets] ADD [barcode_option] NVARCHAR(32) NOT NULL CONSTRAINT [DF_assets_barcode_opt] DEFAULT (N'ASSET_CODE');`,
      `IF COL_LENGTH(N'dbo.assets', N'po_date') IS NULL ALTER TABLE [dbo].[assets] ADD [po_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'received_date') IS NULL ALTER TABLE [dbo].[assets] ADD [received_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'invoice_number') IS NULL ALTER TABLE [dbo].[assets] ADD [invoice_number] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'invoice_date') IS NULL ALTER TABLE [dbo].[assets] ADD [invoice_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'tracking_mode') IS NULL ALTER TABLE [dbo].[assets] ADD [tracking_mode] NVARCHAR(24) NOT NULL CONSTRAINT [DF_assets_track_mode] DEFAULT (N'INDIVIDUAL');`,
      `IF COL_LENGTH(N'dbo.assets', N'quantity') IS NULL ALTER TABLE [dbo].[assets] ADD [quantity] INT NOT NULL CONSTRAINT [DF_assets_qty] DEFAULT (1);`,
      `IF COL_LENGTH(N'dbo.assets', N'capacity_value') IS NULL ALTER TABLE [dbo].[assets] ADD [capacity_value] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'capacity_unit') IS NULL ALTER TABLE [dbo].[assets] ADD [capacity_unit] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'year_of_manufacture') IS NULL ALTER TABLE [dbo].[assets] ADD [year_of_manufacture] INT NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'transferred_from_asset_id') IS NULL ALTER TABLE [dbo].[assets] ADD [transferred_from_asset_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'import_batch_id') IS NULL ALTER TABLE [dbo].[assets] ADD [import_batch_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.asset_financial_profiles', N'tax_opening_wdv') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [tax_opening_wdv] NVARCHAR(32) NULL;`,
      `IF OBJECT_ID(N'[dbo].[asset_import_batches]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_import_batches] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [batch_number] NVARCHAR(64) NOT NULL,
          [company_id] INT NOT NULL,
          [filename] NVARCHAR(255) NOT NULL,
          [file_format] NVARCHAR(16) NOT NULL CONSTRAINT [DF_aib_fmt] DEFAULT (N'CSV'),
          [file_sha256] NVARCHAR(128) NOT NULL,
          [total_rows] INT NOT NULL CONSTRAINT [DF_aib_tot] DEFAULT (0),
          [valid_count] INT NOT NULL CONSTRAINT [DF_aib_val] DEFAULT (0),
          [imported_count] INT NOT NULL CONSTRAINT [DF_aib_imp] DEFAULT (0),
          [duplicate_count] INT NOT NULL CONSTRAINT [DF_aib_dup] DEFAULT (0),
          [error_count] INT NOT NULL CONSTRAINT [DF_aib_err] DEFAULT (0),
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_aib_stat] DEFAULT (N'COMPLETED'),
          [options_json] NVARCHAR(MAX) NULL,
          [actor_user_id] INT NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [completed_at] NVARCHAR(64) NULL,
          CONSTRAINT [PK_asset_import_batches] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_import_batches_no] UNIQUE ([batch_number])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_import_batch_rows]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_import_batch_rows] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [batch_id] INT NOT NULL,
          [row_number] INT NOT NULL,
          [status] NVARCHAR(24) NOT NULL,
          [asset_id] INT NULL,
          [asset_number] NVARCHAR(128) NULL,
          [field] NVARCHAR(128) NULL,
          [reason] NVARCHAR(MAX) NULL,
          [raw_data_json] NVARCHAR(MAX) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_import_batch_rows] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_quantity_movements]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_quantity_movements] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [movement_type] NVARCHAR(40) NOT NULL,
          [quantity_delta] INT NOT NULL,
          [balance_after] INT NOT NULL,
          [related_asset_id] INT NULL,
          [reference_code] NVARCHAR(128) NULL,
          [effective_date] NVARCHAR(32) NOT NULL,
          [notes] NVARCHAR(500) NULL,
          [actor_user_id] INT NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_quantity_movements] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_transfer_requests]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_transfer_requests] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [transfer_number] NVARCHAR(64) NOT NULL,
          [transfer_scope] NVARCHAR(24) NOT NULL CONSTRAINT [DF_atr_scope] DEFAULT (N'INTRA_COMPANY'),
          [asset_id] INT NOT NULL,
          [from_company_id] INT NOT NULL,
          [to_company_id] INT NOT NULL,
          [from_site_id] INT NOT NULL,
          [to_site_id] INT NOT NULL,
          [from_location_id] INT NULL,
          [to_location_id] INT NULL,
          [to_location_text] NVARCHAR(255) NULL,
          [from_department_id] INT NULL,
          [to_department_id] INT NULL,
          [from_cost_center_id] INT NULL,
          [to_cost_center_id] INT NULL,
          [from_employee_id] INT NULL,
          [to_employee_id] INT NULL,
          [transfer_quantity] INT NOT NULL CONSTRAINT [DF_atr_qty] DEFAULT (1),
          [effective_date] NVARCHAR(32) NOT NULL,
          [reason] NVARCHAR(500) NOT NULL,
          [gatepass_number] NVARCHAR(64) NULL,
          [dispatch_notes] NVARCHAR(500) NULL,
          [receiving_condition] NVARCHAR(32) NULL,
          [receiving_notes] NVARCHAR(500) NULL,
          [carrying_gross_cost] NVARCHAR(32) NULL,
          [carrying_accumulated_depreciation] NVARCHAR(32) NULL,
          [carrying_nbv] NVARCHAR(32) NULL,
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_atr_curr] DEFAULT (N'INR'),
          [destination_asset_id] INT NULL,
          [financial_transaction_id] INT NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_atr_stat] DEFAULT (N'PENDING_APPROVAL'),
          [requested_by_user_id] INT NOT NULL,
          [approved_by_user_id] INT NULL,
          [approved_at] NVARCHAR(64) NULL,
          [dispatched_by_user_id] INT NULL,
          [dispatched_at] NVARCHAR(64) NULL,
          [received_by_user_id] INT NULL,
          [received_at] NVARCHAR(64) NULL,
          [rejection_reason] NVARCHAR(500) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_transfer_requests] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_transfer_requests_no] UNIQUE ([transfer_number])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_lifecycle_restructures]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_lifecycle_restructures] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [restructure_number] NVARCHAR(64) NOT NULL,
          [company_id] INT NOT NULL,
          [operation_type] NVARCHAR(32) NOT NULL,
          [primary_asset_id] INT NOT NULL,
          [effective_date] NVARCHAR(32) NOT NULL,
          [reason] NVARCHAR(500) NOT NULL,
          [before_snapshot_json] NVARCHAR(MAX) NOT NULL,
          [after_snapshot_json] NVARCHAR(MAX) NOT NULL,
          [resulting_asset_ids_json] NVARCHAR(MAX) NOT NULL,
          [actor_user_id] INT NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_lifecycle_restructures] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_lifecycle_restructures_no] UNIQUE ([restructure_number])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_retirement_requests]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_retirement_requests] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [request_number] NVARCHAR(64) NOT NULL,
          [company_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [retirement_type] NVARCHAR(32) NOT NULL,
          [proposed_disposal_date] NVARCHAR(32) NOT NULL,
          [estimated_proceeds] NVARCHAR(32) NOT NULL CONSTRAINT [DF_arr_proc] DEFAULT (N'0.00'),
          [carrying_gross_cost] NVARCHAR(32) NOT NULL CONSTRAINT [DF_arr_gross] DEFAULT (N'0.00'),
          [carrying_accumulated_depreciation] NVARCHAR(32) NOT NULL CONSTRAINT [DF_arr_acc] DEFAULT (N'0.00'),
          [carrying_nbv] NVARCHAR(32) NOT NULL CONSTRAINT [DF_arr_nbv] DEFAULT (N'0.00'),
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_arr_curr] DEFAULT (N'INR'),
          [buyer_or_recipient] NVARCHAR(200) NULL,
          [committee_doc_ref] NVARCHAR(128) NULL,
          [reason] NVARCHAR(500) NOT NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_arr_stat] DEFAULT (N'PENDING_APPROVAL'),
          [requested_by_user_id] INT NOT NULL,
          [approved_by_user_id] INT NULL,
          [approved_at] NVARCHAR(64) NULL,
          [rejection_reason] NVARCHAR(500) NULL,
          [linked_disposal_id] INT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_retirement_requests] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_retirement_requests_no] UNIQUE ([request_number])
        );
      END;`,
    ],
  };
