# AssetPlus Enterprise Edition — Database Schema Audit

**Generated:** 2026-11-26  
**Active Provider:** SQLite (`node:sqlite`, WAL mode, `PRAGMA foreign_keys = ON`)  
**Total Tables:** 69  
**Custom Indexes:** 51  
**Integrity Check:** `ok` | **Foreign Key Violations:** `0`

## Applied Versioned Migrations (`schema_migrations`)

| Version | Provider | Name | SHA-256 Checksum |
| :--- | :--- | :--- | :--- |
| `2026.01.001` | `sqlite` | `baseline_inasset_core_and_itam_eam` | `39f2d35a093269cba948f5b592b379d0111508fd7c0b34805783ca0d5f965eed` |
| `2026.11.002` | `sqlite` | `add_asset_document_blobs_table` | `383e76ee264f7fdade7d68e1fa6aca1e47b8f5c9d9fe3e7b69db9b7e6d71b689` |
| `2026.11.003` | `sqlite` | `harden_enterprise_indexes_and_budget_domain_index` | `8893a061965fe0dee3210c4a735d5df74f0eaa1a240d83d805c97964933468d4` |

## Critical Schema Architecture Observations

1. **Single-Book Financial Profile Constraint (`asset_financial_profiles`):** `UNIQUE(asset_id, profile_revision)` omits `financial_book_id`, preventing an asset from maintaining parallel revision-1 depreciation profiles across multiple books (`STATUTORY`, `INCOME_TAX`, `MANAGEMENT`) simultaneously.
2. **Rigid 4-Role Constraint & Single-Company FK (`users`):** `role_code CHECK (role_code IN ('Administrator','Finance','AssetManager','Viewer'))` and scalar `company_id` prevent dedicated Company Admin / Auditor / Maintenance / Approver DB roles or multi-company non-Admin assignments without a `user_company_roles` join table.
3. **Missing Normalized Master Tables:** No `locations`, `cost_centers`, or `gl_accounts` master tables exist yet (deferred per `docs/STAGE2_ASSET_IMPORT_BACKLOG.md`).
4. **SQL Server Parity:** Provider abstraction (`IDatabaseProvider`, `dialectSql.ts`, `tsqlSchemaGenerator.ts`, `mssqlProvider.ts`) achieves zero-SQLite-leakage across domain routes; live SQL Server execution remains infrastructure-blocked in this container.

## Complete Table Inventory (69 Tables)

| # | Table Name | Columns | FKs | Demo Row Count | Constraints Summary |
| :---: | :--- | :---: | :---: | :---: | :--- |
| 1 | `alert_audit_logs` | 8 | 3 | 316 | 0 CHECK, 0 UNIQUE |
| 2 | `alert_evaluation_runs` | 12 | 1 | 29 | 1 CHECK, 0 UNIQUE |
| 3 | `alert_records` | 39 | 6 | 246 | 7 CHECK, 1 UNIQUE |
| 4 | `asset_alert_snoozes` | 7 | 2 | 0 | 0 CHECK, 1 UNIQUE |
| 5 | `asset_amc_renewals` | 20 | 4 | 12 | 0 CHECK, 0 UNIQUE |
| 6 | `asset_catalog_items` | 18 | 5 | 15 | 1 CHECK, 1 UNIQUE |
| 7 | `asset_categories` | 10 | 2 | 15 | 1 CHECK, 1 UNIQUE |
| 8 | `asset_classes` | 11 | 1 | 25 | 2 CHECK, 0 UNIQUE |
| 9 | `asset_custody_events` | 13 | 7 | 45 | 1 CHECK, 0 UNIQUE |
| 10 | `asset_custom_field_definitions` | 10 | 2 | 0 | 1 CHECK, 1 UNIQUE |
| 11 | `asset_disposals` | 27 | 4 | 18 | 2 CHECK, 1 UNIQUE |
| 12 | `asset_document_blobs` | 7 | 1 | 0 | 0 CHECK, 1 UNIQUE |
| 13 | `asset_documents` | 17 | 5 | 50 | 0 CHECK, 1 UNIQUE |
| 14 | `asset_financial_profiles` | 23 | 6 | 550 | 4 CHECK, 1 UNIQUE |
| 15 | `asset_movement_history` | 12 | 7 | 20 | 0 CHECK, 0 UNIQUE |
| 16 | `asset_number_sequences` | 4 | 1 | 2 | 1 CHECK, 0 UNIQUE |
| 17 | `assets` | 44 | 18 | 550 | 0 CHECK, 2 UNIQUE |
| 18 | `audit_logs` | 11 | 2 | 2 | 0 CHECK, 0 UNIQUE |
| 19 | `backup_schedules` | 14 | 0 | 0 | 0 CHECK, 0 UNIQUE |
| 20 | `backups` | 13 | 1 | 1 | 0 CHECK, 1 UNIQUE |
| 21 | `budget_forecast_items` | 22 | 5 | 24 | 6 CHECK, 0 UNIQUE |
| 22 | `budget_targets` | 11 | 4 | 8 | 1 CHECK, 0 UNIQUE |
| 23 | `buyback_policies` | 13 | 2 | 2 | 1 CHECK, 0 UNIQUE |
| 24 | `category_accounting_class_mappings` | 4 | 2 | 25 | 0 CHECK, 1 UNIQUE |
| 25 | `companies` | 25 | 1 | 2 | 1 CHECK, 1 UNIQUE |
| 26 | `contract_renewals` | 16 | 3 | 6 | 0 CHECK, 0 UNIQUE |
| 27 | `contracts` | 26 | 4 | 16 | 6 CHECK, 1 UNIQUE |
| 28 | `currency_codes` | 4 | 0 | 4 | 3 CHECK, 0 UNIQUE |
| 29 | `departments` | 8 | 3 | 15 | 1 CHECK, 2 UNIQUE |
| 30 | `eam_asset_profiles` | 15 | 1 | 100 | 4 CHECK, 0 UNIQUE |
| 31 | `eam_meter_readings` | 8 | 3 | 40 | 0 CHECK, 0 UNIQUE |
| 32 | `eam_rma_recalls` | 14 | 3 | 6 | 2 CHECK, 1 UNIQUE |
| 33 | `eam_spare_parts` | 12 | 3 | 20 | 2 CHECK, 1 UNIQUE |
| 34 | `eam_work_order_parts` | 7 | 3 | 30 | 1 CHECK, 0 UNIQUE |
| 35 | `eam_work_orders` | 21 | 4 | 50 | 3 CHECK, 1 UNIQUE |
| 36 | `employee_buyback_applications` | 22 | 6 | 10 | 1 CHECK, 1 UNIQUE |
| 37 | `employees` | 17 | 7 | 100 | 1 CHECK, 2 UNIQUE |
| 38 | `financial_adjustments` | 15 | 6 | 4 | 1 CHECK, 0 UNIQUE |
| 39 | `financial_books` | 10 | 2 | 6 | 2 CHECK, 2 UNIQUE |
| 40 | `financial_close_events` | 9 | 2 | 4 | 0 CHECK, 0 UNIQUE |
| 41 | `financial_close_snapshots` | 19 | 4 | 226 | 0 CHECK, 0 UNIQUE |
| 42 | `financial_year_closes` | 15 | 4 | 2 | 2 CHECK, 0 UNIQUE |
| 43 | `income_tax_blocks` | 7 | 0 | 6 | 0 CHECK, 1 UNIQUE |
| 44 | `itam_hardware_profiles` | 13 | 1 | 150 | 2 CHECK, 0 UNIQUE |
| 45 | `itam_incidents` | 15 | 4 | 18 | 3 CHECK, 1 UNIQUE |
| 46 | `itam_lifecycle_workflows` | 16 | 4 | 10 | 2 CHECK, 1 UNIQUE |
| 47 | `itam_software_allocations` | 10 | 4 | 60 | 1 CHECK, 0 UNIQUE |
| 48 | `itam_software_licenses` | 18 | 4 | 30 | 4 CHECK, 0 UNIQUE |
| 49 | `physical_verifications` | 15 | 4 | 78 | 2 CHECK, 0 UNIQUE |
| 50 | `posting_batch_lines` | 13 | 4 | 40 | 0 CHECK, 0 UNIQUE |
| 51 | `posting_batches` | 12 | 4 | 1 | 1 CHECK, 0 UNIQUE |
| 52 | `procurement_requests` | 21 | 6 | 12 | 4 CHECK, 1 UNIQUE |
| 53 | `scheduled_report_runs` | 13 | 3 | 4 | 2 CHECK, 0 UNIQUE |
| 54 | `scheduled_reports` | 20 | 2 | 4 | 5 CHECK, 0 UNIQUE |
| 55 | `schema_migration_locks` | 4 | 0 | 0 | 0 CHECK, 0 UNIQUE |
| 56 | `schema_migrations` | 7 | 0 | 3 | 0 CHECK, 0 UNIQUE |
| 57 | `sites` | 13 | 1 | 8 | 1 CHECK, 2 UNIQUE |
| 58 | `stockrooms` | 11 | 3 | 8 | 2 CHECK, 1 UNIQUE |
| 59 | `system_security_settings` | 8 | 0 | 1 | 1 CHECK, 0 UNIQUE |
| 60 | `tax_block_mappings` | 5 | 3 | 30 | 0 CHECK, 1 UNIQUE |
| 61 | `transfer_notification_logs` | 10 | 3 | 15 | 1 CHECK, 0 UNIQUE |
| 62 | `user_preferences` | 5 | 1 | 0 | 0 CHECK, 1 UNIQUE |
| 63 | `user_sessions` | 9 | 1 | 4 | 0 CHECK, 1 UNIQUE |
| 64 | `users` | 18 | 1 | 12 | 4 CHECK, 1 UNIQUE |
| 65 | `vendors` | 13 | 1 | 20 | 1 CHECK, 0 UNIQUE |
| 66 | `verification_campaign_assets` | 10 | 4 | 120 | 2 CHECK, 1 UNIQUE |
| 67 | `verification_campaigns` | 20 | 7 | 5 | 1 CHECK, 1 UNIQUE |
| 68 | `verification_discrepancies` | 17 | 5 | 14 | 4 CHECK, 1 UNIQUE |
| 69 | `verification_policies` | 14 | 3 | 4 | 1 CHECK, 0 UNIQUE |

## Index Inventory (51 Indexes)

| Table | Index Name |
| :--- | :--- |
| `alert_audit_logs` | `idx_alert_audit_alert` |
| `alert_evaluation_runs` | `idx_alert_runs_created` |
| `alert_records` | `idx_alert_records_assignee` |
| `alert_records` | `idx_alert_records_company_status` |
| `alert_records` | `idx_alert_records_domain_cat` |
| `alert_records` | `idx_alert_records_sla` |
| `asset_amc_renewals` | `idx_amc_renewals_asset` |
| `asset_custody_events` | `idx_custody_asset_effective` |
| `asset_disposals` | `idx_disposals_asset` |
| `asset_disposals` | `idx_disposals_company_date` |
| `asset_document_blobs` | `idx_asset_document_blobs_key` |
| `asset_documents` | `idx_docs_asset` |
| `asset_financial_profiles` | `idx_afp_asset_effective` |
| `asset_financial_profiles` | `idx_afp_company_book` |
| `asset_movement_history` | `idx_movement_asset_effective` |
| `assets` | `idx_assets_asset_number_unique` |
| `assets` | `idx_assets_category` |
| `assets` | `idx_assets_class` |
| `assets` | `idx_assets_company_asset_tag` |
| `assets` | `idx_assets_company_mfg_serial` |
| `assets` | `idx_assets_company_serial` |
| `assets` | `idx_assets_company_status` |
| `assets` | `idx_assets_contract` |
| `assets` | `idx_assets_domain` |
| `assets` | `idx_assets_employee` |
| `assets` | `idx_assets_parent` |
| `assets` | `idx_assets_site` |
| `assets` | `idx_assets_stockroom` |
| `assets` | `idx_assets_tag_unique` |
| `assets` | `idx_assets_vendor` |
| `audit_logs` | `idx_audit_company_occurred` |
| `audit_logs` | `idx_audit_target` |
| `budget_forecast_items` | `idx_budget_items_fy` |
| `budget_targets` | `idx_budget_targets_fy` |
| `contracts` | `idx_contracts_company_type` |
| `contracts` | `idx_contracts_end_date` |
| `contracts` | `idx_contracts_site_dept` |
| `eam_work_orders` | `idx_eam_wo_asset` |
| `eam_work_orders` | `idx_eam_wo_company_status` |
| `financial_close_snapshots` | `idx_close_snapshots_close` |
| `itam_hardware_profiles` | `idx_itam_hw_asset` |
| `itam_software_allocations` | `idx_itam_sw_alloc_emp` |
| `itam_software_allocations` | `idx_itam_sw_alloc_license` |
| `physical_verifications` | `idx_phys_verif_asset` |
| `physical_verifications` | `idx_phys_verif_campaign` |
| `posting_batch_lines` | `idx_posting_lines_batch` |
| `scheduled_report_runs` | `idx_sched_report_runs_sched` |
| `scheduled_reports` | `idx_sched_reports_company` |
| `stockrooms` | `idx_stockrooms_company` |
| `user_sessions` | `idx_user_sessions_token` |
| `user_sessions` | `idx_user_sessions_user` |
