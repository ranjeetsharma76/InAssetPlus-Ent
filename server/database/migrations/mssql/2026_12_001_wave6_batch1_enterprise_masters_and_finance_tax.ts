// Schema migration 2026.12.001 (mssql): wave6_batch1_enterprise_masters_and_finance_tax
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_001_wave6_batch1_enterprise_masters_and_finance_tax: SchemaMigrationDefinition = {
    version: '2026.12.001',
    name: 'wave6_batch1_enterprise_masters_and_finance_tax',
    description:
      'Additive Wave 6A/6B schema for Microsoft SQL Server: physical location hierarchy, cost/profit centres, equipment masters, financial masters, legacy migration exception log, persisted opening balances on asset_financial_profiles, company-specific IT Act block WDV ledger, CWIP projects, and double-entry financial transaction controls.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[locations]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[locations] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [site_id] INT NOT NULL,
          [parent_location_id] INT NULL,
          [location_type] NVARCHAR(32) NOT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [description] NVARCHAR(500) NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_locations_active] DEFAULT (1),
          [effective_from] NVARCHAR(32) NULL,
          [effective_to] NVARCHAR(32) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_locations] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_locations_type] CHECK ([location_type] IN (N'BUILDING',N'FLOOR',N'ROOM',N'ZONE',N'STOCKROOM',N'STORAGE',N'PHYSICAL'))
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_locations_company_site_code] ON [dbo].[locations] ([company_id], [site_id], [code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[cost_centers]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[cost_centers] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [site_id] INT NULL,
          [parent_cost_center_id] INT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [description] NVARCHAR(500) NULL,
          [owner_employee_id] INT NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_cost_centers_active] DEFAULT (1),
          [effective_from] NVARCHAR(32) NULL,
          [effective_to] NVARCHAR(32) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_cost_centers] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_cost_centers_company_code] ON [dbo].[cost_centers] ([company_id], [code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[profit_centers]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[profit_centers] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [parent_profit_center_id] INT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [description] NVARCHAR(500) NULL,
          [owner_employee_id] INT NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_profit_centers_active] DEFAULT (1),
          [effective_from] NVARCHAR(32) NULL,
          [effective_to] NVARCHAR(32) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_profit_centers] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_profit_centers_company_code] ON [dbo].[profit_centers] ([company_id], [code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[manufacturers]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[manufacturers] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [scope_company_id] INT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [website] NVARCHAR(255) NULL,
          [support_email] NVARCHAR(255) NULL,
          [country_code] NVARCHAR(16) NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_manufacturers_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_manufacturers] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_brands]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_brands] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [scope_company_id] INT NULL,
          [manufacturer_id] INT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(200) NOT NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_asset_brands_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_brands] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_models]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_models] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [scope_company_id] INT NULL,
          [manufacturer_id] INT NULL,
          [brand_id] INT NULL,
          [category_id] INT NULL,
          [asset_class_id] INT NULL,
          [model_code] NVARCHAR(64) NOT NULL,
          [model_name] NVARCHAR(200) NOT NULL,
          [spec_summary] NVARCHAR(MAX) NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_asset_models_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_models] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[units_of_measurement]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[units_of_measurement] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [code] NVARCHAR(32) NOT NULL,
          [name] NVARCHAR(128) NOT NULL,
          [uom_group] NVARCHAR(32) NOT NULL CONSTRAINT [DF_uom_group] DEFAULT (N'COUNT'),
          [decimal_precision] INT NOT NULL CONSTRAINT [DF_uom_prec] DEFAULT (0),
          [is_active] BIT NOT NULL CONSTRAINT [DF_uom_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_units_of_measurement] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_units_of_measurement_code] UNIQUE ([code])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_classifications]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_classifications] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [scope_company_id] INT NULL,
          [classification_type] NVARCHAR(32) NOT NULL,
          [code] NVARCHAR(64) NOT NULL,
          [name] NVARCHAR(160) NOT NULL,
          [severity_rank] INT NOT NULL CONSTRAINT [DF_asset_cls_rank] DEFAULT (1),
          [description] NVARCHAR(500) NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_asset_cls_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_classifications] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_asset_cls_type] CHECK ([classification_type] IN (N'CRITICALITY',N'CONDITION'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[gl_accounts]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[gl_accounts] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [account_code] NVARCHAR(64) NOT NULL,
          [account_name] NVARCHAR(200) NOT NULL,
          [account_type] NVARCHAR(48) NOT NULL,
          [parent_account_id] INT NULL,
          [currency_code] NVARCHAR(16) NULL,
          [is_postable] BIT NOT NULL CONSTRAINT [DF_gl_acct_postable] DEFAULT (1),
          [is_active] BIT NOT NULL CONSTRAINT [DF_gl_acct_active] DEFAULT (1),
          [effective_from] NVARCHAR(32) NULL,
          [effective_to] NVARCHAR(32) NULL,
          [description] NVARCHAR(500) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_gl_accounts] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_gl_accounts_company_code] ON [dbo].[gl_accounts] ([company_id], [account_code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[company_gl_mappings]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[company_gl_mappings] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [financial_book_id] INT NULL,
          [asset_class_id] INT NULL,
          [category_id] INT NULL,
          [event_type] NVARCHAR(48) NOT NULL,
          [debit_gl_account_id] INT NOT NULL,
          [credit_gl_account_id] INT NOT NULL,
          [description] NVARCHAR(500) NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_co_gl_map_active] DEFAULT (1),
          [effective_from] NVARCHAR(32) NULL,
          [effective_to] NVARCHAR(32) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_company_gl_mappings] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_class_accounting_profiles]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_class_accounting_profiles] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [asset_class_id] INT NOT NULL,
          [depreciation_method] NVARCHAR(16) NOT NULL,
          [useful_life_months] INT NOT NULL,
          [residual_value_percent] NVARCHAR(32) NOT NULL CONSTRAINT [DF_cls_acct_res] DEFAULT (N'5.00'),
          [wdv_rate] NVARCHAR(32) NULL,
          [depreciation_start_convention] NVARCHAR(32) NOT NULL CONSTRAINT [DF_cls_acct_conv] DEFAULT (N'NEXT_MONTH'),
          [allow_revaluation] BIT NOT NULL CONSTRAINT [DF_cls_acct_reval] DEFAULT (0),
          [is_active] BIT NOT NULL CONSTRAINT [DF_cls_acct_active] DEFAULT (1),
          [effective_from] NVARCHAR(32) NULL,
          [effective_to] NVARCHAR(32) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_class_accounting_profiles] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_class_acct_profile_scope] ON [dbo].[asset_class_accounting_profiles] ([company_id], [financial_book_id], [asset_class_id]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[financial_calendars]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[financial_calendars] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [calendar_code] NVARCHAR(64) NOT NULL,
          [calendar_name] NVARCHAR(200) NOT NULL,
          [fy_start_month] INT NOT NULL CONSTRAINT [DF_fin_cal_start] DEFAULT (4),
          [fy_end_month] INT NOT NULL CONSTRAINT [DF_fin_cal_end] DEFAULT (3),
          [period_frequency] NVARCHAR(24) NOT NULL CONSTRAINT [DF_fin_cal_freq] DEFAULT (N'MONTHLY'),
          [is_default] BIT NOT NULL CONSTRAINT [DF_fin_cal_def] DEFAULT (0),
          [is_active] BIT NOT NULL CONSTRAINT [DF_fin_cal_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_financial_calendars] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_financial_calendars_company_code] ON [dbo].[financial_calendars] ([company_id], [calendar_code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[financial_periods]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[financial_periods] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [calendar_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [fiscal_year] NVARCHAR(32) NOT NULL,
          [period_number] INT NOT NULL,
          [period_code] NVARCHAR(64) NOT NULL,
          [period_name] NVARCHAR(160) NOT NULL,
          [period_start] NVARCHAR(32) NOT NULL,
          [period_end] NVARCHAR(32) NOT NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_fin_per_status] DEFAULT (N'OPEN'),
          [closed_by_user_id] INT NULL,
          [closed_at] NVARCHAR(64) NULL,
          [reopened_by_user_id] INT NULL,
          [reopened_at] NVARCHAR(64) NULL,
          [reopen_reason] NVARCHAR(500) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_financial_periods] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_financial_periods_book_code] ON [dbo].[financial_periods] ([company_id], [financial_book_id], [period_code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[income_tax_rate_rules]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[income_tax_rate_rules] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NULL,
          [tax_block_id] INT NOT NULL,
          [effective_from] NVARCHAR(32) NOT NULL,
          [effective_to] NVARCHAR(32) NULL,
          [statutory_rate] NVARCHAR(32) NOT NULL,
          [half_year_rule_days] INT NOT NULL CONSTRAINT [DF_it_rate_days] DEFAULT (180),
          [half_year_multiplier] NVARCHAR(16) NOT NULL CONSTRAINT [DF_it_rate_mult] DEFAULT (N'0.50'),
          [legal_reference] NVARCHAR(255) NULL,
          [notes] NVARCHAR(500) NULL,
          [is_active] BIT NOT NULL CONSTRAINT [DF_it_rate_active] DEFAULT (1),
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_income_tax_rate_rules] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[master_data_migration_exceptions]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[master_data_migration_exceptions] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [run_id] NVARCHAR(128) NOT NULL,
          [company_id] INT NULL,
          [entity_type] NVARCHAR(64) NOT NULL,
          [source_table] NVARCHAR(128) NOT NULL,
          [source_record_id] INT NOT NULL,
          [source_field] NVARCHAR(128) NOT NULL,
          [raw_value] NVARCHAR(500) NOT NULL,
          [exception_type] NVARCHAR(32) NOT NULL,
          [candidate_ids_json] NVARCHAR(MAX) NULL,
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_md_exc_status] DEFAULT (N'OPEN'),
          [resolved_target_id] INT NULL,
          [resolved_by_user_id] INT NULL,
          [resolved_at] NVARCHAR(64) NULL,
          [notes] NVARCHAR(500) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_master_data_migration_exceptions] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'location_id') IS NULL ALTER TABLE [dbo].[assets] ADD [location_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'cost_center_id') IS NULL ALTER TABLE [dbo].[assets] ADD [cost_center_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'profit_center_id') IS NULL ALTER TABLE [dbo].[assets] ADD [profit_center_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'gl_account_id') IS NULL ALTER TABLE [dbo].[assets] ADD [gl_account_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'manufacturer_id') IS NULL ALTER TABLE [dbo].[assets] ADD [manufacturer_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'brand_id') IS NULL ALTER TABLE [dbo].[assets] ADD [brand_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'model_id') IS NULL ALTER TABLE [dbo].[assets] ADD [model_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'uom_id') IS NULL ALTER TABLE [dbo].[assets] ADD [uom_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'criticality_classification_id') IS NULL ALTER TABLE [dbo].[assets] ADD [criticality_classification_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'condition_classification_id') IS NULL ALTER TABLE [dbo].[assets] ADD [condition_classification_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'legacy_cost_center_text') IS NULL ALTER TABLE [dbo].[assets] ADD [legacy_cost_center_text] NVARCHAR(255) NULL;`,
      `IF COL_LENGTH(N'[dbo].[assets]', N'legacy_gl_account_text') IS NULL ALTER TABLE [dbo].[assets] ADD [legacy_gl_account_text] NVARCHAR(255) NULL;`,
      `IF COL_LENGTH(N'[dbo].[departments]', N'cost_center_id') IS NULL ALTER TABLE [dbo].[departments] ADD [cost_center_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[departments]', N'effective_from') IS NULL ALTER TABLE [dbo].[departments] ADD [effective_from] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[departments]', N'effective_to') IS NULL ALTER TABLE [dbo].[departments] ADD [effective_to] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[income_tax_blocks]', N'scope_company_id') IS NULL ALTER TABLE [dbo].[income_tax_blocks] ADD [scope_company_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[income_tax_blocks]', N'effective_from') IS NULL ALTER TABLE [dbo].[income_tax_blocks] ADD [effective_from] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[income_tax_blocks]', N'effective_to') IS NULL ALTER TABLE [dbo].[income_tax_blocks] ADD [effective_to] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[income_tax_blocks]', N'statutory_section') IS NULL ALTER TABLE [dbo].[income_tax_blocks] ADD [statutory_section] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'original_acquisition_cost') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [original_acquisition_cost] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_accumulated_depreciation') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_accumulated_depreciation] NVARCHAR(32) NOT NULL CONSTRAINT [DF_afp_open_acc_dep] DEFAULT (N'0.00');`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_net_book_value') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_net_book_value] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_balance_effective_date') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_balance_effective_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'historical_capitalization_date') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [historical_capitalization_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'remaining_useful_life_months') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [remaining_useful_life_months] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'is_dep_applicable') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [is_dep_applicable] BIT NOT NULL CONSTRAINT [DF_afp_dep_applicable] DEFAULT (1);`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'expected_life_end_date') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [expected_life_end_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_balance_doc_ref') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_balance_doc_ref] NVARCHAR(255) NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_balance_status') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_balance_status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_afp_ob_status] DEFAULT (N'NONE');`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_balance_approved_by_user_id') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_balance_approved_by_user_id] INT NULL;`,
      `IF COL_LENGTH(N'[dbo].[asset_financial_profiles]', N'opening_balance_approved_at') IS NULL ALTER TABLE [dbo].[asset_financial_profiles] ADD [opening_balance_approved_at] NVARCHAR(64) NULL;`,
      `IF OBJECT_ID(N'[dbo].[income_tax_block_wdv_ledger]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[income_tax_block_wdv_ledger] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [fiscal_year] NVARCHAR(32) NOT NULL,
          [tax_block_id] INT NOT NULL,
          [effective_rate] NVARCHAR(32) NOT NULL,
          [opening_wdv] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_owdv] DEFAULT (N'0.00'),
          [opening_wdv_source] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_osrc] DEFAULT (N'EXPLICIT_OPENING'),
          [additions_gte_180_days] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_add1] DEFAULT (N'0.00'),
          [additions_lt_180_days] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_add2] DEFAULT (N'0.00'),
          [disposal_consideration] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_disp] DEFAULT (N'0.00'),
          [authorized_adjustments] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_adj] DEFAULT (N'0.00'),
          [depreciation_base_full] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_bf] DEFAULT (N'0.00'),
          [depreciation_base_half] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_bh] DEFAULT (N'0.00'),
          [normal_depreciation] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_dep] DEFAULT (N'0.00'),
          [closing_wdv] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_cwdv] DEFAULT (N'0.00'),
          [block_ceased_sec50] BIT NOT NULL CONSTRAINT [DF_it_led_ceased] DEFAULT (0),
          [short_term_capital_gain_sec50] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_stcg] DEFAULT (N'0.00'),
          [short_term_capital_loss_sec50] NVARCHAR(32) NOT NULL CONSTRAINT [DF_it_led_stcl] DEFAULT (N'0.00'),
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_it_led_status] DEFAULT (N'DRAFT'),
          [supporting_doc_ref] NVARCHAR(255) NULL,
          [notes] NVARCHAR(MAX) NULL,
          [prepared_by_user_id] INT NULL,
          [approved_by_user_id] INT NULL,
          [approved_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_income_tax_block_wdv_ledger] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_it_block_wdv_ledger] ON [dbo].[income_tax_block_wdv_ledger] ([company_id], [fiscal_year], [tax_block_id]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_cwip_projects]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_cwip_projects] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [site_id] INT NULL,
          [cost_center_id] INT NULL,
          [cwip_code] NVARCHAR(64) NOT NULL,
          [title] NVARCHAR(255) NOT NULL,
          [description] NVARCHAR(MAX) NULL,
          [category_id] INT NULL,
          [asset_class_id] INT NULL,
          [cwip_gl_account_id] INT NULL,
          [target_asset_gl_account_id] INT NULL,
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_cwip_curr] DEFAULT (N'INR'),
          [budgeted_amount] NVARCHAR(32) NOT NULL CONSTRAINT [DF_cwip_bud] DEFAULT (N'0.00'),
          [accumulated_cost] NVARCHAR(32) NOT NULL CONSTRAINT [DF_cwip_acc] DEFAULT (N'0.00'),
          [status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_cwip_stat] DEFAULT (N'OPEN'),
          [capitalized_asset_id] INT NULL,
          [capitalization_date] NVARCHAR(32) NULL,
          [created_by_user_id] INT NOT NULL,
          [approved_by_user_id] INT NULL,
          [approved_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_cwip_projects] PRIMARY KEY CLUSTERED ([id])
        );
        CREATE UNIQUE NONCLUSTERED INDEX [uq_asset_cwip_company_code] ON [dbo].[asset_cwip_projects] ([company_id], [cwip_code]);
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_cwip_costs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_cwip_costs] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [cwip_project_id] INT NOT NULL,
          [posting_key] NVARCHAR(128) NOT NULL,
          [cost_date] NVARCHAR(32) NOT NULL,
          [vendor_id] INT NULL,
          [invoice_number] NVARCHAR(128) NULL,
          [description] NVARCHAR(500) NOT NULL,
          [amount] NVARCHAR(32) NOT NULL,
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_cwip_cost_curr] DEFAULT (N'INR'),
          [posting_status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_cwip_cost_stat] DEFAULT (N'POSTED'),
          [created_by_user_id] INT NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_cwip_costs] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_cwip_costs_posting_key] UNIQUE ([posting_key])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_financial_transactions]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_financial_transactions] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [asset_id] INT NULL,
          [cwip_project_id] INT NULL,
          [component_asset_id] INT NULL,
          [transaction_number] NVARCHAR(64) NOT NULL,
          [posting_key] NVARCHAR(128) NOT NULL,
          [transaction_type] NVARCHAR(48) NOT NULL,
          [effective_date] NVARCHAR(32) NOT NULL,
          [fiscal_year] NVARCHAR(32) NULL,
          [period_id] INT NULL,
          [amount] NVARCHAR(32) NOT NULL,
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_aft_curr] DEFAULT (N'INR'),
          [status] NVARCHAR(24) NOT NULL CONSTRAINT [DF_aft_stat] DEFAULT (N'DRAFT'),
          [supporting_doc_ref] NVARCHAR(255) NULL,
          [reason] NVARCHAR(500) NOT NULL,
          [reverses_transaction_id] INT NULL,
          [prepared_by_user_id] INT NOT NULL,
          [approved_by_user_id] INT NULL,
          [approved_at] NVARCHAR(64) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_financial_transactions] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_fin_tx_posting_key] UNIQUE ([posting_key])
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_financial_gl_entries]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_financial_gl_entries] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [company_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [transaction_id] INT NOT NULL,
          [line_number] INT NOT NULL,
          [gl_account_id] INT NULL,
          [account_code] NVARCHAR(64) NOT NULL,
          [account_name] NVARCHAR(200) NOT NULL,
          [cost_center_id] INT NULL,
          [description] NVARCHAR(500) NOT NULL,
          [debit_amount] NVARCHAR(32) NOT NULL CONSTRAINT [DF_afgl_dr] DEFAULT (N'0.00'),
          [credit_amount] NVARCHAR(32) NOT NULL CONSTRAINT [DF_afgl_cr] DEFAULT (N'0.00'),
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_afgl_curr] DEFAULT (N'INR'),
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_financial_gl_entries] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
    ],
  };
