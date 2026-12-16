// SQL Server schema migrations, applied in this order. Add new migrations as new files and append them here.

import type { SchemaMigrationDefinition } from '../../types.ts';
import { m_2026_01_001_baseline_inasset_core_and_itam_eam } from './2026_01_001_baseline_inasset_core_and_itam_eam.ts';
import { m_2026_11_002_add_asset_document_blobs_table } from './2026_11_002_add_asset_document_blobs_table.ts';
import { m_2026_11_003_harden_enterprise_indexes_and_budget_domain_index } from './2026_11_003_harden_enterprise_indexes_and_budget_domain_index.ts';
import { m_2026_11_004_harden_session_token_digest_storage } from './2026_11_004_harden_session_token_digest_storage.ts';
import { m_2026_11_005_fix_financial_profile_multibook_uniqueness } from './2026_11_005_fix_financial_profile_multibook_uniqueness.ts';
import { m_2026_11_006_add_multibook_primary_flag_and_disposal_book_entries } from './2026_11_006_add_multibook_primary_flag_and_disposal_book_entries.ts';
import { m_2026_11_007_add_disposal_gl_entries_and_fx_metadata } from './2026_11_007_add_disposal_gl_entries_and_fx_metadata.ts';
import { m_2026_11_008_add_enterprise_rbac_foundation } from './2026_11_008_add_enterprise_rbac_foundation.ts';
import { m_2026_11_009_add_enterprise_appearance_and_org_branding } from './2026_11_009_add_enterprise_appearance_and_org_branding.ts';
import { m_2026_11_010_extend_enterprise_appearance_override_and_logo_columns } from './2026_11_010_extend_enterprise_appearance_override_and_logo_columns.ts';
import { m_2026_11_011_add_enterprise_authentication_and_identity_mapping } from './2026_11_011_add_enterprise_authentication_and_identity_mapping.ts';
import { m_2026_11_012_add_database_migration_audit_events } from './2026_11_012_add_database_migration_audit_events.ts';
import { m_2026_12_001_wave6_batch1_enterprise_masters_and_finance_tax } from './2026_12_001_wave6_batch1_enterprise_masters_and_finance_tax.ts';
import { m_2026_12_002_wave6_batch2_lifecycle_workflows_and_stage2_import } from './2026_12_002_wave6_batch2_lifecycle_workflows_and_stage2_import.ts';
import { m_2026_12_003_wave6_batch3_itam_sam_and_eam_maintenance } from './2026_12_003_wave6_batch3_itam_sam_and_eam_maintenance.ts';
import { m_2026_12_004_wave6_batch4_procurement_warranties_verification_and_capex_budget } from './2026_12_004_wave6_batch4_procurement_warranties_verification_and_capex_budget.ts';
import { m_2026_12_005_wave6_batch5_notifications_integrations_and_automation } from './2026_12_005_wave6_batch5_notifications_integrations_and_automation.ts';
import { m_2026_12_006_wave6k_backup_verification_and_scheduler_persistence } from './2026_12_006_wave6k_backup_verification_and_scheduler_persistence.ts';
import { m_2026_12_007_stage1_audit_ledger_hash_chain_and_checkpoints } from './2026_12_007_stage1_audit_ledger_hash_chain_and_checkpoints.ts';
import { m_2026_12_008_stage1_auth_durable_replay_and_browser_binding } from './2026_12_008_stage1_auth_durable_replay_and_browser_binding.ts';
import { m_2026_12_009_stage1_password_lifecycle_controls } from './2026_12_009_stage1_password_lifecycle_controls.ts';
import { m_2026_12_010_stage1_statutory_compliance_schema } from './2026_12_010_stage1_statutory_compliance_schema.ts';
import { m_2026_12_011_audit_a03_local_account_mfa } from './2026_12_011_audit_a03_local_account_mfa.ts';
import { m_2026_12_012_access_recovery_password_reset_tickets } from './2026_12_012_access_recovery_password_reset_tickets.ts';
import { m_2026_12_013_audit_a10_exact_money_columns } from './2026_12_013_audit_a10_exact_money_columns.ts';
import { m_2026_12_014_audit_a07_shared_rate_limit_store } from './2026_12_014_audit_a07_shared_rate_limit_store.ts';
import { m_2026_12_015_idempotency_keys } from './2026_12_015_idempotency_keys.ts';

export const MSSQL_MIGRATIONS: SchemaMigrationDefinition[] = [
  m_2026_01_001_baseline_inasset_core_and_itam_eam,
  m_2026_11_002_add_asset_document_blobs_table,
  m_2026_11_003_harden_enterprise_indexes_and_budget_domain_index,
  m_2026_11_004_harden_session_token_digest_storage,
  m_2026_11_005_fix_financial_profile_multibook_uniqueness,
  m_2026_11_006_add_multibook_primary_flag_and_disposal_book_entries,
  m_2026_11_007_add_disposal_gl_entries_and_fx_metadata,
  m_2026_11_008_add_enterprise_rbac_foundation,
  m_2026_11_009_add_enterprise_appearance_and_org_branding,
  m_2026_11_010_extend_enterprise_appearance_override_and_logo_columns,
  m_2026_11_011_add_enterprise_authentication_and_identity_mapping,
  m_2026_11_012_add_database_migration_audit_events,
  m_2026_12_001_wave6_batch1_enterprise_masters_and_finance_tax,
  m_2026_12_002_wave6_batch2_lifecycle_workflows_and_stage2_import,
  m_2026_12_003_wave6_batch3_itam_sam_and_eam_maintenance,
  m_2026_12_004_wave6_batch4_procurement_warranties_verification_and_capex_budget,
  m_2026_12_005_wave6_batch5_notifications_integrations_and_automation,
  m_2026_12_006_wave6k_backup_verification_and_scheduler_persistence,
  m_2026_12_007_stage1_audit_ledger_hash_chain_and_checkpoints,
  m_2026_12_008_stage1_auth_durable_replay_and_browser_binding,
  m_2026_12_009_stage1_password_lifecycle_controls,
  m_2026_12_010_stage1_statutory_compliance_schema,
  m_2026_12_011_audit_a03_local_account_mfa,
  m_2026_12_012_access_recovery_password_reset_tickets,
  m_2026_12_013_audit_a10_exact_money_columns,
  m_2026_12_014_audit_a07_shared_rate_limit_store,
  m_2026_12_015_idempotency_keys,
];
