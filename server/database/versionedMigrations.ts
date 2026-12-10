/**
 * Version-Controlled Database Migrations Engine
 *
 * Capabilities:
 *  - Genuine baseline migrations (`2026.01.001`) for BOTH SQLite and Microsoft SQL Server
 *    (Express, Standard, Enterprise, Azure SQL), enabling fresh SQL Server installation
 *    WITHOUT requiring an existing SQLite database.
 *  - Explicit versioned schema upgrades (`2026.11.002`, `2026.11.003`, ...) supporting new
 *    tables, columns, indexes, constraints, and relationships while preserving existing data.
 *  - Strict SHA-256 checksum verification against `schema_migrations` (blocks drift/tampering,
 *    while seamlessly reconciling the known legacy Phase-0 no-op baseline checksum).
 *  - Cross-instance concurrency lock (`schema_migration_locks` + SQL Server `sp_getapplock` /
 *    SQLite serialized `BEGIN IMMEDIATE` lease) to prevent concurrent migration execution.
 *  - Never executes destructive migrations automatically at startup (`allowDestructive: false`).
 */

import crypto from 'node:crypto';
import os from 'node:os';
import { MSSQL_BASELINE_UP_SQL, SQLITE_BASELINE_UP_SQL } from './baselineSchema.ts';
import {
  AppliedMigrationRecord,
  DatabaseDialect,
  IDatabaseProvider,
  MigrationChecksumMismatchError,
  MigrationLockError,
  SchemaMigrationDefinition,
} from './types.ts';

// Exact historical SHA-256 hashes of the superseded Phase-0 no-op `SELECT 1;` baseline entry
const LEGACY_NOOP_SQLITE_BASELINE_SHA256 = crypto
  .createHash('sha256')
  .update('2026.01.001|sqlite|baseline_inasset_core_and_itam_eam|SELECT 1;')
  .digest('hex');

const LEGACY_NOOP_MSSQL_BASELINE_SHA256 = crypto
  .createHash('sha256')
  .update('2026.01.001|mssql|baseline_inasset_core_and_itam_eam|SELECT 1;')
  .digest('hex');

export const SQLITE_MIGRATIONS: SchemaMigrationDefinition[] = [
  {
    version: '2026.01.001',
    name: 'baseline_inasset_core_and_itam_eam',
    description:
      'Genuine baseline schema establishing all 66 core, financial, verification, governance, ITAM, and EAM tables, foreign keys, check constraints, and indexes.',
    provider: 'sqlite',
    destructive: false,
    upSql: SQLITE_BASELINE_UP_SQL,
    acceptedLegacyChecksums: [LEGACY_NOOP_SQLITE_BASELINE_SHA256],
  },
  {
    version: '2026.11.002',
    name: 'add_asset_document_blobs_table',
    description:
      'Adds optional database-resident document blob storage table with SHA-256 verification metadata.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS asset_document_blobs (
        document_id INTEGER PRIMARY KEY REFERENCES asset_documents(id) ON DELETE CASCADE,
        storage_key TEXT NOT NULL UNIQUE,
        content_type TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        sha256_hash TEXT NOT NULL,
        blob_content BLOB NOT NULL,
        migrated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_asset_document_blobs_key ON asset_document_blobs(storage_key);`,
    ],
  },
  {
    version: '2026.11.003',
    name: 'harden_enterprise_indexes_and_budget_domain_index',
    description:
      'Non-destructive index upgrade fixing idx_budget_items_fy (asset_domain) and adding composite operational lookup indexes for contracts and asset serial numbers.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE INDEX IF NOT EXISTS idx_budget_items_fy ON budget_forecast_items(company_id, fiscal_year, asset_domain);`,
      `CREATE INDEX IF NOT EXISTS idx_contracts_site_dept ON contracts(company_id, site_id, department_id);`,
      `CREATE INDEX IF NOT EXISTS idx_assets_company_serial ON assets(company_id, serial_number);`,
    ],
  },
  {
    version: '2026.11.004',
    name: 'harden_session_token_digest_storage',
    description:
      'Adds SHA-256 session token digest storage, non-authenticating session_public_id, and absolute_expires_at to user_sessions, and revokes any pre-existing plaintext session tokens.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE user_sessions ADD COLUMN session_token_hash TEXT;`,
      `ALTER TABLE user_sessions ADD COLUMN session_public_id TEXT;`,
      `ALTER TABLE user_sessions ADD COLUMN absolute_expires_at TEXT;`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_sessions_token_hash ON user_sessions(session_token_hash);`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_sessions_public_id ON user_sessions(session_public_id);`,
      `UPDATE user_sessions
       SET revoked_at = COALESCE(revoked_at, '2026-11-27T00:00:00.000Z'),
           session_token = 'revoked_legacy_' || id,
           session_public_id = COALESCE(session_public_id, 'sid_legacy_' || id)
       WHERE session_token_hash IS NULL;`,
    ],
  },
  {
    version: '2026.11.005',
    name: 'fix_financial_profile_multibook_uniqueness',
    description:
      'Replaces UNIQUE(asset_id, profile_revision) with UNIQUE(asset_id, financial_book_id, profile_revision) on asset_financial_profiles via safe transactional table rebuild while preserving all records, foreign keys, and indexes.',
    provider: 'sqlite',
    destructive: false,
    requiresForeignKeyOffRebuild: true,
    upSql: [
      `CREATE TABLE asset_financial_profiles__v202611005 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        profile_revision INTEGER NOT NULL DEFAULT 1 CHECK (profile_revision > 0),
        capitalization_date TEXT NOT NULL,
        in_service_date TEXT,
        capitalization_basis TEXT NOT NULL CHECK (capitalization_basis IN ('CAPITALIZED','EXPENSED')),
        depreciable_cost TEXT NOT NULL,
        currency_code TEXT NOT NULL REFERENCES currency_codes(code),
        residual_value TEXT NOT NULL,
        useful_life_months INTEGER NOT NULL CHECK (useful_life_months > 0),
        book_method TEXT NOT NULL CHECK (book_method IN ('SLM','WDV')),
        book_wdv_rate TEXT,
        wdv_rate_basis TEXT,
        depreciation_start_convention TEXT NOT NULL DEFAULT 'NEXT_MONTH',
        depreciation_rounding TEXT NOT NULL DEFAULT 'PER_PERIOD',
        effective_from TEXT NOT NULL,
        change_reason TEXT NOT NULL,
        created_by_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        approved_by_user_id INTEGER REFERENCES users(id),
        approved_at TEXT,
        UNIQUE(asset_id, financial_book_id, profile_revision)
      );`,
      `INSERT INTO asset_financial_profiles__v202611005 (
        id, company_id, asset_id, financial_book_id, profile_revision,
        capitalization_date, in_service_date, capitalization_basis, depreciable_cost,
        currency_code, residual_value, useful_life_months, book_method, book_wdv_rate,
        wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at,
        approved_by_user_id, approved_at
      )
      SELECT
        id, company_id, asset_id, financial_book_id, profile_revision,
        capitalization_date, in_service_date, capitalization_basis, depreciable_cost,
        currency_code, residual_value, useful_life_months, book_method, book_wdv_rate,
        wdv_rate_basis, depreciation_start_convention, depreciation_rounding,
        effective_from, change_reason, created_by_user_id, created_at,
        approved_by_user_id, approved_at
      FROM asset_financial_profiles;`,
      `DROP TABLE asset_financial_profiles;`,
      `ALTER TABLE asset_financial_profiles__v202611005 RENAME TO asset_financial_profiles;`,
      `CREATE INDEX IF NOT EXISTS idx_afp_asset_effective ON asset_financial_profiles(asset_id, effective_from);`,
      `CREATE INDEX IF NOT EXISTS idx_afp_company_book ON asset_financial_profiles(company_id, financial_book_id);`,
      `CREATE INDEX IF NOT EXISTS idx_afp_asset_book_rev ON asset_financial_profiles(asset_id, financial_book_id, profile_revision);`,
    ],
  },
  {
    version: '2026.11.006',
    name: 'add_multibook_primary_flag_and_disposal_book_entries',
    description:
      'Adds is_primary and description columns to financial_books with deterministic primary-book backfill per company, and creates asset_disposal_book_entries for single-event multi-book disposal accounting.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE financial_books ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1));`,
      `ALTER TABLE financial_books ADD COLUMN description TEXT;`,
      `UPDATE financial_books
       SET is_primary = 1
       WHERE id IN (
         SELECT (
           SELECT fb2.id
           FROM financial_books fb2
           WHERE fb2.company_id = fb1.company_id
           ORDER BY
             CASE WHEN fb2.is_active = 1 THEN 0 ELSE 1 END ASC,
             CASE WHEN UPPER(fb2.book_type) = 'STATUTORY' THEN 0 ELSE 1 END ASC,
             fb2.id ASC
           LIMIT 1
         )
         FROM financial_books fb1
         GROUP BY fb1.company_id
       )
       AND company_id NOT IN (
         SELECT company_id FROM financial_books WHERE is_primary = 1
       );`,
      `CREATE TABLE IF NOT EXISTS asset_disposal_book_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        disposal_id INTEGER NOT NULL REFERENCES asset_disposals(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        profile_id INTEGER REFERENCES asset_financial_profiles(id),
        gross_book_value TEXT NOT NULL,
        accumulated_depreciation TEXT NOT NULL,
        net_book_value TEXT NOT NULL,
        sale_proceeds TEXT NOT NULL DEFAULT '0.00',
        disposal_expenses TEXT NOT NULL DEFAULT '0.00',
        profit_loss_amount TEXT NOT NULL,
        currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
        posting_status TEXT NOT NULL DEFAULT 'POSTED',
        posting_reference TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(disposal_id, financial_book_id)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_adbe_company_book ON asset_disposal_book_entries(company_id, financial_book_id);`,
      `CREATE INDEX IF NOT EXISTS idx_adbe_asset_book ON asset_disposal_book_entries(asset_id, financial_book_id);`,
      `CREATE INDEX IF NOT EXISTS idx_adbe_disposal ON asset_disposal_book_entries(disposal_id);`,
    ],
  },
  {
    version: '2026.11.007',
    name: 'add_disposal_gl_entries_and_fx_metadata',
    description:
      'Creates balanced double-entry asset_disposal_gl_entries linked to asset_disposal_book_entries and records source_currency_code / fx_rate_applied for strict multi-book disposal currency integrity.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE asset_disposal_book_entries ADD COLUMN source_currency_code TEXT;`,
      `ALTER TABLE asset_disposal_book_entries ADD COLUMN fx_rate_applied TEXT;`,
      `CREATE TABLE IF NOT EXISTS asset_disposal_gl_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        disposal_book_entry_id INTEGER NOT NULL REFERENCES asset_disposal_book_entries(id) ON DELETE CASCADE,
        disposal_id INTEGER NOT NULL REFERENCES asset_disposals(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        line_number INTEGER NOT NULL CHECK (line_number > 0),
        account_code TEXT NOT NULL,
        account_name TEXT NOT NULL,
        description TEXT,
        debit_amount TEXT NOT NULL DEFAULT '0.00',
        credit_amount TEXT NOT NULL DEFAULT '0.00',
        currency_code TEXT NOT NULL DEFAULT 'INR' REFERENCES currency_codes(code),
        posting_reference TEXT NOT NULL,
        entry_status TEXT NOT NULL DEFAULT 'POSTED' CHECK (entry_status IN ('POSTED','REVERSED')),
        created_by_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_adge_book_entry ON asset_disposal_gl_entries(disposal_book_entry_id);`,
      `CREATE INDEX IF NOT EXISTS idx_adge_company_book_disposal ON asset_disposal_gl_entries(company_id, financial_book_id, disposal_id);`,
    ],
  },
  {
    version: '2026.11.008',
    name: 'add_enterprise_rbac_foundation',
    description:
      'Creates normalized Enterprise RBAC tables (rbac_roles, rbac_permissions, rbac_role_permissions, rbac_user_role_assignments, rbac_delegation_rules, rbac_workflow_delegations, rbac_audit_events, rbac_authz_version) with strict scope CHECK constraints, foreign keys, and indexes.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS rbac_roles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT,
        scope_level TEXT NOT NULL CHECK (scope_level IN ('GLOBAL','COMPANY','SITE','SELF')),
        is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
        is_protected INTEGER NOT NULL DEFAULT 0 CHECK (is_protected IN (0,1)),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        hierarchy_rank INTEGER NOT NULL DEFAULT 10,
        max_delegation_rank INTEGER NOT NULL DEFAULT 0,
        created_by_user_id INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        module TEXT NOT NULL,
        resource TEXT NOT NULL,
        action TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        sensitivity TEXT NOT NULL DEFAULT 'STANDARD' CHECK (sensitivity IN ('STANDARD','ELEVATED','CRITICAL')),
        scope_requirement TEXT NOT NULL DEFAULT 'COMPANY' CHECK (scope_requirement IN ('GLOBAL','COMPANY','SITE','SELF','ANY')),
        requires_maker_checker INTEGER NOT NULL DEFAULT 0 CHECK (requires_maker_checker IN (0,1)),
        is_system INTEGER NOT NULL DEFAULT 1 CHECK (is_system IN (0,1)),
        created_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_role_permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role_id INTEGER NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
        permission_id INTEGER NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
        granted_by_user_id INTEGER REFERENCES users(id),
        granted_at TEXT NOT NULL,
        UNIQUE(role_id, permission_id)
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_user_role_assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role_id INTEGER NOT NULL REFERENCES rbac_roles(id),
        scope_type TEXT NOT NULL CHECK (scope_type IN ('GLOBAL','COMPANY','SITE')),
        company_id INTEGER REFERENCES companies(id),
        site_id INTEGER REFERENCES sites(id),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        effective_from TEXT,
        effective_until TEXT,
        assigned_by_user_id INTEGER REFERENCES users(id),
        assignment_reason TEXT,
        revoked_by_user_id INTEGER REFERENCES users(id),
        revoked_at TEXT,
        revocation_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (
          (scope_type = 'GLOBAL' AND company_id IS NULL AND site_id IS NULL) OR
          (scope_type = 'COMPANY' AND company_id IS NOT NULL AND site_id IS NULL) OR
          (scope_type = 'SITE' AND company_id IS NOT NULL AND site_id IS NOT NULL)
        )
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_delegation_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delegator_role_id INTEGER NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
        target_role_id INTEGER NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
        allowed_scope_types TEXT NOT NULL DEFAULT '["COMPANY"]',
        can_grant_custom_roles INTEGER NOT NULL DEFAULT 0 CHECK (can_grant_custom_roles IN (0,1)),
        can_manage_role_permissions INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_role_permissions IN (0,1)),
        max_sensitivity TEXT NOT NULL DEFAULT 'STANDARD' CHECK (max_sensitivity IN ('STANDARD','ELEVATED','CRITICAL')),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(delegator_role_id, target_role_id)
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_workflow_delegations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delegator_user_id INTEGER NOT NULL REFERENCES users(id),
        delegate_user_id INTEGER NOT NULL REFERENCES users(id),
        permission_code TEXT NOT NULL,
        scope_type TEXT NOT NULL CHECK (scope_type IN ('COMPANY','SITE')),
        company_id INTEGER NOT NULL REFERENCES companies(id),
        site_id INTEGER REFERENCES sites(id),
        valid_from TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        reason TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        revoked_by_user_id INTEGER REFERENCES users(id),
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        CHECK (delegator_user_id <> delegate_user_id),
        CHECK (
          (scope_type = 'COMPANY' AND site_id IS NULL) OR
          (scope_type = 'SITE' AND site_id IS NOT NULL)
        )
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        actor_user_id INTEGER REFERENCES users(id),
        target_user_id INTEGER REFERENCES users(id),
        target_role_id INTEGER REFERENCES rbac_roles(id),
        company_id INTEGER REFERENCES companies(id),
        site_id INTEGER REFERENCES sites(id),
        permission_code TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('ALLOW','DENY','CHANGE','OVERRIDE')),
        reason TEXT,
        metadata_json TEXT,
        ip_address TEXT,
        occurred_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS rbac_authz_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );`,
      `INSERT OR IGNORE INTO rbac_authz_version (id, version, updated_at) VALUES (1, 1, '2026-11-28T00:00:00.000Z');`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_roles_active ON rbac_roles(is_active, scope_level);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_perms_module ON rbac_permissions(module, sensitivity);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_rp_role ON rbac_role_permissions(role_id);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_rp_perm ON rbac_role_permissions(permission_id);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_ura_user_active ON rbac_user_role_assignments(user_id, is_active);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_ura_role_active ON rbac_user_role_assignments(role_id, is_active);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_ura_company_site ON rbac_user_role_assignments(company_id, site_id, is_active);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_wf_del_delegate ON rbac_workflow_delegations(delegate_user_id, is_active, valid_from, valid_until);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_audit_occurred ON rbac_audit_events(occurred_at);`,
      `CREATE INDEX IF NOT EXISTS idx_rbac_audit_target_user ON rbac_audit_events(target_user_id, occurred_at);`,
    ],
  },
  {
    version: '2026.11.009',
    name: 'add_enterprise_appearance_and_org_branding',
    description:
      'Adds organization_appearance_settings singleton table and company_branding_settings table supporting the 8-palette Enterprise Theme Engine, Light/Dark/System defaults, validated colour overrides, and company time zone metadata.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS organization_appearance_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        organization_name TEXT,
        default_palette TEXT NOT NULL DEFAULT 'midnight_enterprise',
        default_mode TEXT NOT NULL DEFAULT 'light' CHECK (default_mode IN ('light','dark','system')),
        primary_color_override TEXT,
        accent_color_override TEXT,
        updated_by_user_id INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS company_branding_settings (
        company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
        palette_id TEXT,
        default_mode TEXT CHECK (default_mode IS NULL OR default_mode IN ('light','dark','system')),
        primary_color_override TEXT,
        accent_color_override TEXT,
        time_zone TEXT DEFAULT 'Asia/Kolkata',
        updated_by_user_id INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL
      );`,
    ],
  },
  {
    version: '2026.11.010',
    name: 'extend_enterprise_appearance_override_and_logo_columns',
    description:
      'Adds allow_user_theme_override, logo_url, and created_at audit columns to organization_appearance_settings and created_at to company_branding_settings.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE organization_appearance_settings ADD COLUMN allow_user_theme_override INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE organization_appearance_settings ADD COLUMN logo_url TEXT;`,
      `ALTER TABLE organization_appearance_settings ADD COLUMN created_at TEXT NOT NULL DEFAULT '2026-11-30T00:00:00.000Z';`,
      `ALTER TABLE company_branding_settings ADD COLUMN created_at TEXT NOT NULL DEFAULT '2026-11-30T00:00:00.000Z';`,
    ],
  },
  {
    version: '2026.11.011',
    name: 'add_enterprise_authentication_and_identity_mapping',
    description:
      'Adds centralized enterprise authentication provider configuration, normalized external identity mapping, pending external identity review workflow, durable OIDC transaction state, session provider lineage, and protected local emergency administrator flag.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS auth_provider_configs (
        provider_id TEXT PRIMARY KEY CHECK (provider_id IN ('LOCAL_AUTH','IIS_WINDOWS_AUTH','MICROSOFT_ENTRA_OIDC','ADFS_OIDC')),
        display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        config_status TEXT NOT NULL DEFAULT 'DISABLED' CHECK (config_status IN ('DISABLED','CONFIGURED','VALIDATED','CONNECTION_TESTED','LIVE_VERIFIED','UNAVAILABLE','INFRASTRUCTURE_BLOCKED')),
        config_json TEXT NOT NULL DEFAULT '{}',
        secret_ref_id TEXT,
        last_validated_at TEXT,
        last_tested_at TEXT,
        last_live_verified_at TEXT,
        last_diagnostic_status TEXT,
        last_diagnostic_message TEXT,
        updated_by_user_id INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS user_external_identities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL CHECK (provider_id IN ('IIS_WINDOWS_AUTH','MICROSOFT_ENTRA_OIDC','ADFS_OIDC')),
        issuer_or_tenant TEXT NOT NULL,
        external_subject TEXT NOT NULL,
        external_username TEXT,
        external_email TEXT,
        display_name TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED')),
        linked_at TEXT NOT NULL,
        linked_by_user_id INTEGER REFERENCES users(id),
        revoked_at TEXT,
        revoked_by_user_id INTEGER REFERENCES users(id),
        last_login_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_user_ext_identities_active
         ON user_external_identities (provider_id, issuer_or_tenant, external_subject)
         WHERE status = 'ACTIVE';`,
      `CREATE INDEX IF NOT EXISTS idx_user_ext_identities_user
         ON user_external_identities (user_id, status);`,
      `CREATE TABLE IF NOT EXISTS pending_external_identities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id TEXT NOT NULL CHECK (provider_id IN ('IIS_WINDOWS_AUTH','MICROSOFT_ENTRA_OIDC','ADFS_OIDC')),
        issuer_or_tenant TEXT NOT NULL,
        external_subject TEXT NOT NULL,
        external_username TEXT,
        external_email TEXT,
        display_name TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','DENIED')),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        reviewed_at TEXT,
        reviewed_by_user_id INTEGER REFERENCES users(id),
        linked_user_id INTEGER REFERENCES users(id),
        review_notes TEXT
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_ext_identities_key
         ON pending_external_identities (provider_id, issuer_or_tenant, external_subject);`,
      `CREATE TABLE IF NOT EXISTS auth_oidc_transactions (
        state_hash TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL CHECK (provider_id IN ('MICROSOFT_ENTRA_OIDC','ADFS_OIDC')),
        nonce TEXT NOT NULL,
        code_verifier TEXT,
        redirect_uri TEXT NOT NULL,
        return_to TEXT NOT NULL DEFAULT '/',
        flow_mode TEXT NOT NULL DEFAULT 'popup' CHECK (flow_mode IN ('popup','redirect')),
        ip_address TEXT,
        user_agent TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auth_oidc_tx_expires
         ON auth_oidc_transactions (expires_at);`,
      `ALTER TABLE users ADD COLUMN is_emergency_admin INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE user_sessions ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'LOCAL_AUTH';`,
      `ALTER TABLE user_sessions ADD COLUMN external_identity_id INTEGER REFERENCES user_external_identities(id);`,
      `ALTER TABLE user_sessions ADD COLUMN is_emergency_session INTEGER NOT NULL DEFAULT 0;`,
    ],
  },
  {
    version: '2026.11.012',
    name: 'add_database_migration_audit_events',
    description:
      'Adds durable in-database migration governance audit ledger (db_migration_audit_events) for Wave 5 Enterprise Database Migration Centre while preserving all historical migrations.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS db_migration_audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NULL,
        pathway TEXT NULL,
        action TEXT NOT NULL,
        actor_user_id INTEGER NULL,
        actor_username TEXT NULL,
        from_state TEXT NULL,
        to_state TEXT NULL,
        source_summary TEXT NULL,
        destination_summary TEXT NULL,
        reauthorized INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL DEFAULT 'SUCCESS',
        details_json TEXT NULL,
        occurred_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_db_migration_audit_job ON db_migration_audit_events(job_id, occurred_at);`,
      `CREATE INDEX IF NOT EXISTS idx_db_migration_audit_action ON db_migration_audit_events(action, occurred_at);`,
    ],
  },
  {
    version: '2026.12.001',
    name: 'wave6_batch1_enterprise_masters_and_finance_tax',
    description:
      'Additive Wave 6A/6B schema: physical location hierarchy, cost/profit centres, equipment masters (manufacturers, brands, models, UoM, classifications), financial masters (chart of accounts, GL mappings, class accounting profiles, financial calendars/periods, effective-dated IT Act rate rules), legacy migration exception log, persisted opening balances on asset_financial_profiles, company-specific IT Act block WDV ledger, CWIP projects, and double-entry financial transaction controls.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      // --- Wave 6A: Organizational Hierarchy Masters ---
      `CREATE TABLE IF NOT EXISTS locations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        site_id INTEGER NOT NULL REFERENCES sites(id),
        parent_location_id INTEGER NULL REFERENCES locations(id),
        location_type TEXT NOT NULL CHECK (location_type IN ('BUILDING','FLOOR','ROOM','ZONE','STOCKROOM','STORAGE','PHYSICAL')),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        effective_from TEXT NULL,
        effective_to TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_locations_company_site_code ON locations(company_id, site_id, code);`,
      `CREATE INDEX IF NOT EXISTS idx_locations_parent ON locations(parent_location_id);`,
      `CREATE TABLE IF NOT EXISTS cost_centers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        site_id INTEGER NULL REFERENCES sites(id),
        parent_cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NULL,
        owner_employee_id INTEGER NULL REFERENCES employees(id),
        is_active INTEGER NOT NULL DEFAULT 1,
        effective_from TEXT NULL,
        effective_to TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_centers_company_code ON cost_centers(company_id, code);`,
      `CREATE TABLE IF NOT EXISTS profit_centers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        parent_profit_center_id INTEGER NULL REFERENCES profit_centers(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NULL,
        owner_employee_id INTEGER NULL REFERENCES employees(id),
        is_active INTEGER NOT NULL DEFAULT 1,
        effective_from TEXT NULL,
        effective_to TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_profit_centers_company_code ON profit_centers(company_id, code);`,
      // --- Wave 6A: Asset & Equipment Masters ---
      `CREATE TABLE IF NOT EXISTS manufacturers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_company_id INTEGER NULL REFERENCES companies(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        website TEXT NULL,
        support_email TEXT NULL,
        country_code TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_manufacturers_scope_code ON manufacturers(COALESCE(scope_company_id, 0), code);`,
      `CREATE TABLE IF NOT EXISTS asset_brands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_company_id INTEGER NULL REFERENCES companies(id),
        manufacturer_id INTEGER NULL REFERENCES manufacturers(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_brands_scope_code ON asset_brands(COALESCE(scope_company_id, 0), code);`,
      `CREATE TABLE IF NOT EXISTS asset_models (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_company_id INTEGER NULL REFERENCES companies(id),
        manufacturer_id INTEGER NULL REFERENCES manufacturers(id),
        brand_id INTEGER NULL REFERENCES asset_brands(id),
        category_id INTEGER NULL REFERENCES asset_categories(id),
        asset_class_id INTEGER NULL REFERENCES asset_classes(id),
        model_code TEXT NOT NULL,
        model_name TEXT NOT NULL,
        spec_summary TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_models_scope_code ON asset_models(COALESCE(scope_company_id, 0), model_code);`,
      `CREATE TABLE IF NOT EXISTS units_of_measurement (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        uom_group TEXT NOT NULL DEFAULT 'COUNT',
        decimal_precision INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS asset_classifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_company_id INTEGER NULL REFERENCES companies(id),
        classification_type TEXT NOT NULL CHECK (classification_type IN ('CRITICALITY','CONDITION')),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        severity_rank INTEGER NOT NULL DEFAULT 1,
        description TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_classifications_scope_type_code ON asset_classifications(COALESCE(scope_company_id, 0), classification_type, code);`,
      // --- Wave 6A: Financial & Tax Masters ---
      `CREATE TABLE IF NOT EXISTS gl_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        account_code TEXT NOT NULL,
        account_name TEXT NOT NULL,
        account_type TEXT NOT NULL CHECK (account_type IN ('ASSET','ACCUMULATED_DEPRECIATION','DEPRECIATION_EXPENSE','CWIP','DISPOSAL_GAIN_LOSS','REVALUATION_RESERVE','IMPAIRMENT_LOSS','CLEARING','LIABILITY','EQUITY','REVENUE','EXPENSE')),
        parent_account_id INTEGER NULL REFERENCES gl_accounts(id),
        currency_code TEXT NULL REFERENCES currency_codes(code),
        is_postable INTEGER NOT NULL DEFAULT 1,
        is_active INTEGER NOT NULL DEFAULT 1,
        effective_from TEXT NULL,
        effective_to TEXT NULL,
        description TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_accounts_company_code ON gl_accounts(company_id, account_code);`,
      `CREATE TABLE IF NOT EXISTS company_gl_mappings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        financial_book_id INTEGER NULL REFERENCES financial_books(id),
        asset_class_id INTEGER NULL REFERENCES asset_classes(id),
        category_id INTEGER NULL REFERENCES asset_categories(id),
        event_type TEXT NOT NULL CHECK (event_type IN ('ACQUISITION','CAPITALIZATION','DEPRECIATION','DISPOSAL','IMPAIRMENT','REVALUATION','ADJUSTMENT')),
        debit_gl_account_id INTEGER NOT NULL REFERENCES gl_accounts(id),
        credit_gl_account_id INTEGER NOT NULL REFERENCES gl_accounts(id),
        description TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        effective_from TEXT NULL,
        effective_to TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_company_gl_mappings_lookup ON company_gl_mappings(company_id, financial_book_id, event_type, is_active);`,
      `CREATE TABLE IF NOT EXISTS asset_class_accounting_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        asset_class_id INTEGER NOT NULL REFERENCES asset_classes(id),
        depreciation_method TEXT NOT NULL CHECK (depreciation_method IN ('SLM','WDV')),
        useful_life_months INTEGER NOT NULL,
        residual_value_percent TEXT NOT NULL DEFAULT '5.00',
        wdv_rate TEXT NULL,
        depreciation_start_convention TEXT NOT NULL DEFAULT 'NEXT_MONTH',
        allow_revaluation INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        effective_from TEXT NULL,
        effective_to TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_class_acct_profile_scope ON asset_class_accounting_profiles(company_id, financial_book_id, asset_class_id);`,
      `CREATE TABLE IF NOT EXISTS financial_calendars (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        calendar_code TEXT NOT NULL,
        calendar_name TEXT NOT NULL,
        fy_start_month INTEGER NOT NULL DEFAULT 4,
        fy_end_month INTEGER NOT NULL DEFAULT 3,
        period_frequency TEXT NOT NULL DEFAULT 'MONTHLY' CHECK (period_frequency IN ('MONTHLY','QUARTERLY','ANNUAL')),
        is_default INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_financial_calendars_company_code ON financial_calendars(company_id, calendar_code);`,
      `CREATE TABLE IF NOT EXISTS financial_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        calendar_id INTEGER NOT NULL REFERENCES financial_calendars(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        fiscal_year TEXT NOT NULL,
        period_number INTEGER NOT NULL,
        period_code TEXT NOT NULL,
        period_name TEXT NOT NULL,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','REOPENED')),
        closed_by_user_id INTEGER NULL REFERENCES users(id),
        closed_at TEXT NULL,
        reopened_by_user_id INTEGER NULL REFERENCES users(id),
        reopened_at TEXT NULL,
        reopen_reason TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_financial_periods_book_code ON financial_periods(company_id, financial_book_id, period_code);`,
      `CREATE INDEX IF NOT EXISTS idx_financial_periods_range ON financial_periods(company_id, financial_book_id, period_start, period_end, status);`,
      `CREATE TABLE IF NOT EXISTS income_tax_rate_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NULL REFERENCES companies(id),
        tax_block_id INTEGER NOT NULL REFERENCES income_tax_blocks(id),
        effective_from TEXT NOT NULL,
        effective_to TEXT NULL,
        statutory_rate TEXT NOT NULL,
        half_year_rule_days INTEGER NOT NULL DEFAULT 180,
        half_year_multiplier TEXT NOT NULL DEFAULT '0.50',
        legal_reference TEXT NULL,
        notes TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_it_rate_rules_lookup ON income_tax_rate_rules(tax_block_id, company_id, effective_from, is_active);`,
      `CREATE TABLE IF NOT EXISTS master_data_migration_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        company_id INTEGER NULL REFERENCES companies(id),
        entity_type TEXT NOT NULL,
        source_table TEXT NOT NULL,
        source_record_id INTEGER NOT NULL,
        source_field TEXT NOT NULL,
        raw_value TEXT NOT NULL,
        exception_type TEXT NOT NULL CHECK (exception_type IN ('UNMAPPED','AMBIGUOUS','INVALID_SCOPE')),
        candidate_ids_json TEXT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED','IGNORED')),
        resolved_target_id INTEGER NULL,
        resolved_by_user_id INTEGER NULL REFERENCES users(id),
        resolved_at TEXT NULL,
        notes TEXT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_master_mig_exc_company_status ON master_data_migration_exceptions(company_id, status, entity_type);`,
      // --- Wave 6A: Additive Nullable FK Columns (Preserving all legacy columns) ---
      `ALTER TABLE assets ADD COLUMN location_id INTEGER NULL REFERENCES locations(id);`,
      `ALTER TABLE assets ADD COLUMN cost_center_id INTEGER NULL REFERENCES cost_centers(id);`,
      `ALTER TABLE assets ADD COLUMN profit_center_id INTEGER NULL REFERENCES profit_centers(id);`,
      `ALTER TABLE assets ADD COLUMN gl_account_id INTEGER NULL REFERENCES gl_accounts(id);`,
      `ALTER TABLE assets ADD COLUMN manufacturer_id INTEGER NULL REFERENCES manufacturers(id);`,
      `ALTER TABLE assets ADD COLUMN brand_id INTEGER NULL REFERENCES asset_brands(id);`,
      `ALTER TABLE assets ADD COLUMN model_id INTEGER NULL REFERENCES asset_models(id);`,
      `ALTER TABLE assets ADD COLUMN uom_id INTEGER NULL REFERENCES units_of_measurement(id);`,
      `ALTER TABLE assets ADD COLUMN criticality_classification_id INTEGER NULL REFERENCES asset_classifications(id);`,
      `ALTER TABLE assets ADD COLUMN condition_classification_id INTEGER NULL REFERENCES asset_classifications(id);`,
      `ALTER TABLE assets ADD COLUMN legacy_cost_center_text TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN legacy_gl_account_text TEXT NULL;`,
      `ALTER TABLE departments ADD COLUMN cost_center_id INTEGER NULL REFERENCES cost_centers(id);`,
      `ALTER TABLE departments ADD COLUMN effective_from TEXT NULL;`,
      `ALTER TABLE departments ADD COLUMN effective_to TEXT NULL;`,
      `ALTER TABLE income_tax_blocks ADD COLUMN scope_company_id INTEGER NULL REFERENCES companies(id);`,
      `ALTER TABLE income_tax_blocks ADD COLUMN effective_from TEXT NULL;`,
      `ALTER TABLE income_tax_blocks ADD COLUMN effective_to TEXT NULL;`,
      `ALTER TABLE income_tax_blocks ADD COLUMN statutory_section TEXT NULL DEFAULT 'Section 32 / Appendix I';`,
      // --- Wave 6B: Opening Balances on asset_financial_profiles ---
      `ALTER TABLE asset_financial_profiles ADD COLUMN original_acquisition_cost TEXT NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_accumulated_depreciation TEXT NOT NULL DEFAULT '0.00';`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_net_book_value TEXT NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_balance_effective_date TEXT NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN historical_capitalization_date TEXT NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN remaining_useful_life_months INTEGER NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN is_dep_applicable INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN expected_life_end_date TEXT NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_balance_doc_ref TEXT NULL;`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_balance_status TEXT NOT NULL DEFAULT 'NONE';`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_balance_approved_by_user_id INTEGER NULL REFERENCES users(id);`,
      `ALTER TABLE asset_financial_profiles ADD COLUMN opening_balance_approved_at TEXT NULL;`,
      // --- Wave 6B: Company-Specific Indian Income Tax Block WDV Ledger ---
      `CREATE TABLE IF NOT EXISTS income_tax_block_wdv_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        fiscal_year TEXT NOT NULL,
        tax_block_id INTEGER NOT NULL REFERENCES income_tax_blocks(id),
        effective_rate TEXT NOT NULL,
        opening_wdv TEXT NOT NULL DEFAULT '0.00',
        opening_wdv_source TEXT NOT NULL DEFAULT 'EXPLICIT_OPENING' CHECK (opening_wdv_source IN ('EXPLICIT_OPENING','PRIOR_FY_ROLLFORWARD','CALCULATED')),
        additions_gte_180_days TEXT NOT NULL DEFAULT '0.00',
        additions_lt_180_days TEXT NOT NULL DEFAULT '0.00',
        disposal_consideration TEXT NOT NULL DEFAULT '0.00',
        authorized_adjustments TEXT NOT NULL DEFAULT '0.00',
        depreciation_base_full TEXT NOT NULL DEFAULT '0.00',
        depreciation_base_half TEXT NOT NULL DEFAULT '0.00',
        normal_depreciation TEXT NOT NULL DEFAULT '0.00',
        closing_wdv TEXT NOT NULL DEFAULT '0.00',
        block_ceased_sec50 INTEGER NOT NULL DEFAULT 0,
        short_term_capital_gain_sec50 TEXT NOT NULL DEFAULT '0.00',
        short_term_capital_loss_sec50 TEXT NOT NULL DEFAULT '0.00',
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED')),
        supporting_doc_ref TEXT NULL,
        notes TEXT NULL,
        prepared_by_user_id INTEGER NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        approved_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_it_block_wdv_ledger ON income_tax_block_wdv_ledger(company_id, fiscal_year, tax_block_id);`,
      // --- Wave 6B: CWIP Projects & Costs ---
      `CREATE TABLE IF NOT EXISTS asset_cwip_projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        site_id INTEGER NULL REFERENCES sites(id),
        cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        cwip_code TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NULL,
        category_id INTEGER NULL REFERENCES asset_categories(id),
        asset_class_id INTEGER NULL REFERENCES asset_classes(id),
        cwip_gl_account_id INTEGER NULL REFERENCES gl_accounts(id),
        target_asset_gl_account_id INTEGER NULL REFERENCES gl_accounts(id),
        currency_code TEXT NOT NULL DEFAULT 'INR',
        budgeted_amount TEXT NOT NULL DEFAULT '0.00',
        accumulated_cost TEXT NOT NULL DEFAULT '0.00',
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PARTIALLY_CAPITALIZED','CAPITALIZED','CANCELLED')),
        capitalized_asset_id INTEGER NULL REFERENCES assets(id),
        capitalization_date TEXT NULL,
        created_by_user_id INTEGER NOT NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        approved_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_cwip_company_code ON asset_cwip_projects(company_id, cwip_code);`,
      `CREATE TABLE IF NOT EXISTS asset_cwip_costs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        cwip_project_id INTEGER NOT NULL REFERENCES asset_cwip_projects(id),
        posting_key TEXT NOT NULL UNIQUE,
        cost_date TEXT NOT NULL,
        vendor_id INTEGER NULL REFERENCES vendors(id),
        invoice_number TEXT NULL,
        description TEXT NOT NULL,
        amount TEXT NOT NULL,
        currency_code TEXT NOT NULL DEFAULT 'INR',
        posting_status TEXT NOT NULL DEFAULT 'POSTED' CHECK (posting_status IN ('DRAFT','POSTED','REVERSED')),
        created_by_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );`,
      // --- Wave 6B: Controlled Financial Transactions & Balanced Double-Entry GL Ledger ---
      `CREATE TABLE IF NOT EXISTS asset_financial_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        asset_id INTEGER NULL REFERENCES assets(id),
        cwip_project_id INTEGER NULL REFERENCES asset_cwip_projects(id),
        component_asset_id INTEGER NULL REFERENCES assets(id),
        transaction_number TEXT NOT NULL,
        posting_key TEXT NOT NULL UNIQUE,
        transaction_type TEXT NOT NULL CHECK (transaction_type IN (
          'OPENING_BALANCE','CWIP_ADDITION','CWIP_CAPITALIZATION','COMPONENT_CAPITALIZATION',
          'ADDITIONAL_CAPITALIZATION','IMPAIRMENT','IMPAIRMENT_REVERSAL',
          'REVALUATION_UP','REVALUATION_DOWN','FINANCIAL_ADJUSTMENT','DEPRECIATION_POSTING','DISPOSAL_POSTING'
        )),
        effective_date TEXT NOT NULL,
        fiscal_year TEXT NULL,
        period_id INTEGER NULL REFERENCES financial_periods(id),
        amount TEXT NOT NULL,
        currency_code TEXT NOT NULL DEFAULT 'INR',
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','POSTED','REVERSED','REJECTED')),
        supporting_doc_ref TEXT NULL,
        reason TEXT NOT NULL,
        reverses_transaction_id INTEGER NULL REFERENCES asset_financial_transactions(id),
        prepared_by_user_id INTEGER NOT NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        approved_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_asset_fin_tx_book_date ON asset_financial_transactions(company_id, financial_book_id, effective_date, status);`,
      `CREATE TABLE IF NOT EXISTS asset_financial_gl_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        financial_book_id INTEGER NOT NULL REFERENCES financial_books(id),
        transaction_id INTEGER NOT NULL REFERENCES asset_financial_transactions(id),
        line_number INTEGER NOT NULL,
        gl_account_id INTEGER NULL REFERENCES gl_accounts(id),
        account_code TEXT NOT NULL,
        account_name TEXT NOT NULL,
        cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        description TEXT NOT NULL,
        debit_amount TEXT NOT NULL DEFAULT '0.00',
        credit_amount TEXT NOT NULL DEFAULT '0.00',
        currency_code TEXT NOT NULL DEFAULT 'INR',
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_asset_fin_gl_tx ON asset_financial_gl_entries(transaction_id, line_number);`,
      `CREATE INDEX IF NOT EXISTS idx_asset_fin_gl_book_acct ON asset_financial_gl_entries(company_id, financial_book_id, account_code);`,
      // --- Seed Standard Units of Measurement & Criticality/Condition Classifications idempotently ---
      `INSERT OR IGNORE INTO units_of_measurement (code, name, uom_group, decimal_precision, is_active, created_at, updated_at) VALUES
        ('EA', 'Each / Unit', 'COUNT', 0, 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        ('SET', 'Set / Assembly', 'COUNT', 0, 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        ('SQM', 'Square Meter', 'AREA', 2, 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        ('KW', 'Kilowatt', 'POWER', 2, 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        ('HR', 'Operating Hour', 'TIME', 2, 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        ('LIC', 'Software License Seat', 'LICENSE', 0, 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');`,
      `INSERT OR IGNORE INTO asset_classifications (scope_company_id, classification_type, code, name, severity_rank, description, is_active, created_at, updated_at) VALUES
        (NULL, 'CRITICALITY', 'TIER_1_MISSION_CRITICAL', 'Mission Critical', 1, 'Zero-tolerance production or regulatory infrastructure', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CRITICALITY', 'TIER_2_BUSINESS_IMPORTANT', 'Business Important', 2, 'Key operational equipment with planned redundancy', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CRITICALITY', 'TIER_3_STANDARD', 'Standard Operational', 3, 'General workplace and support assets', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CONDITION', 'NEW', 'New / Mint', 1, 'Newly acquired or unused asset', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CONDITION', 'GOOD', 'Good Working Order', 2, 'Operating within normal specification', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CONDITION', 'FAIR', 'Fair / Minor Wear', 3, 'Serviceable with routine maintenance attention', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CONDITION', 'POOR', 'Poor / Needs Repair', 4, 'Degraded performance or awaiting overhaul', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z'),
        (NULL, 'CONDITION', 'CONDEMNED', 'Condemned / Beyond Repair', 5, 'Candidate for retirement or disposal', 1, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');`,
    ],
  },
  {
    version: '2026.12.002',
    provider: 'sqlite',
    name: 'wave6_batch2_lifecycle_workflows_and_stage2_import',
    description:
      'Wave 6C + Wave 6H additive schema: Stage-2 bulk import columns (CustomerAssetNo, BarcodeOption, PODate, ReceivedDate, BillNo/Date, Quantity, Capacity, YearOfManufacture, TaxOpeningWDV), import batch governance ledger, bulk quantity movements, controlled intra/inter-company transfer requests, split/merge/component restructures, and maker-checker retirement requests.',
    upSql: [
      // --- Additive Stage-2 & Lifecycle columns on assets ---
      `ALTER TABLE assets ADD COLUMN customer_asset_number TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN barcode_option TEXT NOT NULL DEFAULT 'ASSET_CODE';`,
      `ALTER TABLE assets ADD COLUMN po_date TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN received_date TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN invoice_number TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN invoice_date TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN tracking_mode TEXT NOT NULL DEFAULT 'INDIVIDUAL';`,
      `ALTER TABLE assets ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE assets ADD COLUMN capacity_value TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN capacity_unit TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN year_of_manufacture INTEGER NULL;`,
      `ALTER TABLE assets ADD COLUMN transferred_from_asset_id INTEGER NULL REFERENCES assets(id);`,
      `ALTER TABLE assets ADD COLUMN import_batch_id INTEGER NULL;`,
      `CREATE INDEX IF NOT EXISTS idx_assets_customer_no ON assets(company_id, customer_asset_number);`,
      `CREATE INDEX IF NOT EXISTS idx_assets_tracking_mode ON assets(company_id, tracking_mode);`,
      `CREATE INDEX IF NOT EXISTS idx_assets_import_batch ON assets(company_id, import_batch_id);`,
      // --- Additive Stage-2 tax opening WDV column on asset_financial_profiles ---
      `ALTER TABLE asset_financial_profiles ADD COLUMN tax_opening_wdv TEXT NULL;`,
      // --- Stage-2 #18: Bulk Import Batch Governance Ledger ---
      `CREATE TABLE IF NOT EXISTS asset_import_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_number TEXT NOT NULL UNIQUE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        filename TEXT NOT NULL,
        file_format TEXT NOT NULL DEFAULT 'CSV',
        file_sha256 TEXT NOT NULL,
        total_rows INTEGER NOT NULL DEFAULT 0,
        valid_count INTEGER NOT NULL DEFAULT 0,
        imported_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'COMPLETED',
        options_json TEXT NULL,
        actor_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        completed_at TEXT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_import_batches_company ON asset_import_batches(company_id, created_at DESC);`,
      `CREATE TABLE IF NOT EXISTS asset_import_batch_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id INTEGER NOT NULL REFERENCES asset_import_batches(id),
        row_number INTEGER NOT NULL,
        status TEXT NOT NULL,
        asset_id INTEGER NULL REFERENCES assets(id),
        asset_number TEXT NULL,
        field TEXT NULL,
        reason TEXT NULL,
        raw_data_json TEXT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_import_batch_rows_batch ON asset_import_batch_rows(batch_id, row_number);`,
      // --- Stage-2 #10 & Wave 6C: Bulk Quantity Movements Ledger ---
      `CREATE TABLE IF NOT EXISTS asset_quantity_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        movement_type TEXT NOT NULL,
        quantity_delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        related_asset_id INTEGER NULL REFERENCES assets(id),
        reference_code TEXT NULL,
        effective_date TEXT NOT NULL,
        notes TEXT NULL,
        actor_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_qty_movements_asset ON asset_quantity_movements(company_id, asset_id, created_at DESC);`,
      // --- Wave 6C: Controlled Intra-Company & Inter-Company Transfer Requests ---
      `CREATE TABLE IF NOT EXISTS asset_transfer_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transfer_number TEXT NOT NULL UNIQUE,
        transfer_scope TEXT NOT NULL DEFAULT 'INTRA_COMPANY',
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        from_company_id INTEGER NOT NULL REFERENCES companies(id),
        to_company_id INTEGER NOT NULL REFERENCES companies(id),
        from_site_id INTEGER NOT NULL REFERENCES sites(id),
        to_site_id INTEGER NOT NULL REFERENCES sites(id),
        from_location_id INTEGER NULL REFERENCES locations(id),
        to_location_id INTEGER NULL REFERENCES locations(id),
        to_location_text TEXT NULL,
        from_department_id INTEGER NULL REFERENCES departments(id),
        to_department_id INTEGER NULL REFERENCES departments(id),
        from_cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        to_cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        from_employee_id INTEGER NULL REFERENCES employees(id),
        to_employee_id INTEGER NULL REFERENCES employees(id),
        transfer_quantity INTEGER NOT NULL DEFAULT 1,
        effective_date TEXT NOT NULL,
        reason TEXT NOT NULL,
        gatepass_number TEXT NULL,
        dispatch_notes TEXT NULL,
        receiving_condition TEXT NULL,
        receiving_notes TEXT NULL,
        carrying_gross_cost TEXT NULL,
        carrying_accumulated_depreciation TEXT NULL,
        carrying_nbv TEXT NULL,
        currency_code TEXT NOT NULL DEFAULT 'INR',
        destination_asset_id INTEGER NULL REFERENCES assets(id),
        financial_transaction_id INTEGER NULL REFERENCES asset_financial_transactions(id),
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
        requested_by_user_id INTEGER NOT NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        approved_at TEXT NULL,
        dispatched_by_user_id INTEGER NULL REFERENCES users(id),
        dispatched_at TEXT NULL,
        received_by_user_id INTEGER NULL REFERENCES users(id),
        received_at TEXT NULL,
        rejection_reason TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_transfer_req_company_status ON asset_transfer_requests(from_company_id, status, created_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_transfer_req_to_company ON asset_transfer_requests(to_company_id, status);`,
      `CREATE INDEX IF NOT EXISTS idx_transfer_req_asset ON asset_transfer_requests(asset_id, status);`,
      // --- Wave 6C: Asset Split, Merge & Componentization Restructure Ledger ---
      `CREATE TABLE IF NOT EXISTS asset_lifecycle_restructures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        restructure_number TEXT NOT NULL UNIQUE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        operation_type TEXT NOT NULL,
        primary_asset_id INTEGER NOT NULL REFERENCES assets(id),
        effective_date TEXT NOT NULL,
        reason TEXT NOT NULL,
        before_snapshot_json TEXT NOT NULL,
        after_snapshot_json TEXT NOT NULL,
        resulting_asset_ids_json TEXT NOT NULL,
        actor_user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_restructures_company ON asset_lifecycle_restructures(company_id, operation_type, created_at DESC);`,
      // --- Wave 6C: Maker-Checker Pre-Disposal Retirement & Buyback Approval Requests ---
      `CREATE TABLE IF NOT EXISTS asset_retirement_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_number TEXT NOT NULL UNIQUE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id),
        retirement_type TEXT NOT NULL,
        proposed_disposal_date TEXT NOT NULL,
        estimated_proceeds TEXT NOT NULL DEFAULT '0.00',
        carrying_gross_cost TEXT NOT NULL DEFAULT '0.00',
        carrying_accumulated_depreciation TEXT NOT NULL DEFAULT '0.00',
        carrying_nbv TEXT NOT NULL DEFAULT '0.00',
        currency_code TEXT NOT NULL DEFAULT 'INR',
        buyer_or_recipient TEXT NULL,
        committee_doc_ref TEXT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
        requested_by_user_id INTEGER NOT NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        approved_at TEXT NULL,
        rejection_reason TEXT NULL,
        linked_disposal_id INTEGER NULL REFERENCES asset_disposals(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_retirement_req_company_status ON asset_retirement_requests(company_id, status, created_at DESC);`,
    ],
  },
  {
    version: '2026.12.003',
    provider: 'sqlite',
    name: 'wave6_batch3_itam_sam_and_eam_maintenance',
    description:
      'Wave 6D + Wave 6E additive schema: ITAM hardware discovery runs & drift snapshots, CMDB asset relationships, discovered software installations, SAM reclamation policies, incident SLA tracking, EAM PM schedule plans, work-order task checklists, spare-part inventory movement ledger, meter rollover tracking, and work-order reliability/downtime fields.',
    upSql: [
      `CREATE TABLE IF NOT EXISTS itam_discovery_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        run_number TEXT NOT NULL UNIQUE,
        source_system TEXT NOT NULL DEFAULT 'AGENT_SYNC',
        total_records INTEGER NOT NULL DEFAULT 0,
        matched_count INTEGER NOT NULL DEFAULT 0,
        drifted_count INTEGER NOT NULL DEFAULT 0,
        unmatched_count INTEGER NOT NULL DEFAULT 0,
        software_detected_count INTEGER NOT NULL DEFAULT 0,
        actor_user_id INTEGER NULL REFERENCES users(id),
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_itam_disc_runs_company ON itam_discovery_runs(company_id, completed_at DESC);`,
      `CREATE TABLE IF NOT EXISTS itam_discovery_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES itam_discovery_runs(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        hostname TEXT NULL,
        os_name TEXT NULL,
        os_version TEXT NULL,
        firmware_version TEXT NULL,
        ip_address TEXT NULL,
        mac_address TEXT NULL,
        cpu_spec TEXT NULL,
        ram_gb INTEGER NULL,
        storage_gb INTEGER NULL,
        mdm_enrolled INTEGER NOT NULL DEFAULT 1,
        drift_detected INTEGER NOT NULL DEFAULT 0 CHECK (drift_detected IN (0,1)),
        drift_summary_json TEXT NULL,
        observed_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_itam_disc_snap_asset ON itam_discovery_snapshots(company_id, asset_id, observed_at DESC);`,
      `CREATE TABLE IF NOT EXISTS itam_cmdb_relationships (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        source_asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        target_asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        relationship_type TEXT NOT NULL CHECK (relationship_type IN ('HOSTED_ON','DEPENDS_ON','CONNECTS_TO','CLUSTER_MEMBER','BACKUP_FOR','MANAGED_BY')),
        criticality TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (criticality IN ('CRITICAL','HIGH','MEDIUM','LOW')),
        notes TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        created_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_itam_cmdb_company ON itam_cmdb_relationships(company_id, is_active, source_asset_id, target_asset_id);`,
      `CREATE TABLE IF NOT EXISTS itam_software_installations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        license_id INTEGER NULL REFERENCES itam_software_licenses(id) ON DELETE SET NULL,
        software_name TEXT NOT NULL,
        publisher TEXT NOT NULL DEFAULT 'Unknown',
        version TEXT NULL,
        is_authorized INTEGER NOT NULL DEFAULT 1 CHECK (is_authorized IN (0,1)),
        last_seen_at TEXT NOT NULL,
        first_seen_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_itam_sw_inst_company ON itam_software_installations(company_id, software_name, asset_id);`,
      `CREATE TABLE IF NOT EXISTS itam_sam_reclamation_policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        license_id INTEGER NULL REFERENCES itam_software_licenses(id) ON DELETE CASCADE,
        policy_name TEXT NOT NULL,
        inactivity_days_threshold INTEGER NOT NULL DEFAULT 30 CHECK (inactivity_days_threshold >= 1),
        auto_flag_candidates INTEGER NOT NULL DEFAULT 1 CHECK (auto_flag_candidates IN (0,1)),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        updated_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_itam_sam_pol_company ON itam_sam_reclamation_policies(company_id, is_active);`,
      `ALTER TABLE itam_incidents ADD COLUMN sla_due_at TEXT NULL;`,
      `ALTER TABLE itam_incidents ADD COLUMN sla_breached INTEGER NOT NULL DEFAULT 0;`,
      `CREATE TABLE IF NOT EXISTS eam_pm_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        schedule_code TEXT NOT NULL,
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        wo_type TEXT NOT NULL DEFAULT 'PREVENTIVE' CHECK (wo_type IN ('PREVENTIVE','CALIBRATION','SAFETY_INSPECTION')),
        trigger_type TEXT NOT NULL DEFAULT 'TIME_BASED' CHECK (trigger_type IN ('TIME_BASED','METER_BASED','COMBINED')),
        frequency_days INTEGER NULL,
        next_due_date TEXT NULL,
        meter_interval REAL NULL,
        last_triggered_meter REAL NULL,
        next_due_meter REAL NULL,
        lead_time_days INTEGER NOT NULL DEFAULT 7,
        estimated_hours REAL NOT NULL DEFAULT 2,
        priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('EMERGENCY','HIGH','MEDIUM','LOW')),
        checklist_json TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        last_generated_wo_id INTEGER NULL REFERENCES eam_work_orders(id),
        last_completed_at TEXT NULL,
        created_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(company_id, schedule_code)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_eam_pm_sched_company ON eam_pm_schedules(company_id, is_active, asset_id);`,
      `CREATE TABLE IF NOT EXISTS eam_work_order_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_order_id INTEGER NOT NULL REFERENCES eam_work_orders(id) ON DELETE CASCADE,
        sequence_no INTEGER NOT NULL DEFAULT 1,
        task_title TEXT NOT NULL,
        is_completed INTEGER NOT NULL DEFAULT 0 CHECK (is_completed IN (0,1)),
        completed_by_user_id INTEGER NULL REFERENCES users(id),
        completed_at TEXT NULL,
        notes TEXT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_eam_wo_tasks_wo ON eam_work_order_tasks(work_order_id, sequence_no);`,
      `CREATE TABLE IF NOT EXISTS eam_spare_part_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        spare_part_id INTEGER NOT NULL REFERENCES eam_spare_parts(id) ON DELETE CASCADE,
        work_order_id INTEGER NULL REFERENCES eam_work_orders(id),
        movement_type TEXT NOT NULL CHECK (movement_type IN ('INITIAL_STOCK','RESTOCK','WO_ISSUE','WO_RETURN','ADJUSTMENT')),
        quantity_delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        unit_cost REAL NOT NULL DEFAULT 0,
        reference_code TEXT NULL,
        notes TEXT NULL,
        actor_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_eam_spare_mov_company ON eam_spare_part_movements(company_id, spare_part_id, created_at DESC);`,
      `ALTER TABLE eam_work_orders ADD COLUMN pm_schedule_id INTEGER NULL REFERENCES eam_pm_schedules(id);`,
      `ALTER TABLE eam_work_orders ADD COLUMN downtime_hours REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE eam_work_orders ADD COLUMN failure_code TEXT NULL;`,
      `ALTER TABLE eam_work_orders ADD COLUMN root_cause TEXT NULL;`,
      `ALTER TABLE eam_work_orders ADD COLUMN total_cost REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE eam_work_orders ADD COLUMN cancelled_reason TEXT NULL;`,
      `CREATE INDEX IF NOT EXISTS idx_eam_wo_pm_sched ON eam_work_orders(pm_schedule_id, status);`,
      `ALTER TABLE eam_meter_readings ADD COLUMN is_rollover INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE eam_meter_readings ADD COLUMN previous_reading REAL NULL;`,
      `ALTER TABLE eam_meter_readings ADD COLUMN delta_value REAL NOT NULL DEFAULT 0;`,
    ],
  },
  {
    version: '2026.12.004',
    name: 'wave6_batch4_procurement_warranties_verification_and_capex_budget',
    description:
      'Wave 6 Batch 4 (6F + 6G): Procurement GRN & 3-way match receipts, warranty claims, contract SLA evaluations, unrecorded/found verification assets, campaign sign-off, multi-year CAPEX plans & allocations, budget commitments/encumbrances, and governed budget revisions/virements.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS procurement_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        procurement_request_id INTEGER NOT NULL REFERENCES procurement_requests(id) ON DELETE CASCADE,
        grn_number TEXT NOT NULL,
        po_number TEXT NULL,
        received_date TEXT NOT NULL,
        received_quantity INTEGER NOT NULL CHECK (received_quantity > 0),
        accepted_quantity INTEGER NOT NULL CHECK (accepted_quantity >= 0),
        rejected_quantity INTEGER NOT NULL DEFAULT 0 CHECK (rejected_quantity >= 0),
        unit_cost REAL NOT NULL DEFAULT 0,
        invoice_number TEXT NULL,
        invoice_date TEXT NULL,
        invoice_amount REAL NULL,
        variance_amount REAL NOT NULL DEFAULT 0,
        three_way_match_status TEXT NOT NULL DEFAULT 'MATCHED' CHECK (three_way_match_status IN ('MATCHED','VARIANCE_HOLD','OVERRIDE_APPROVED')),
        variance_override_by_user_id INTEGER NULL REFERENCES users(id),
        variance_override_reason TEXT NULL,
        capitalization_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (capitalization_status IN ('PENDING','CAPITALIZED','EXPENSED')),
        capitalized_count INTEGER NOT NULL DEFAULT 0,
        capitalized_at TEXT NULL,
        capitalized_by_user_id INTEGER NULL REFERENCES users(id),
        inspection_notes TEXT NULL,
        received_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(company_id, grn_number)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_proc_receipts_pr ON procurement_receipts(company_id, procurement_request_id);`,
      `CREATE TABLE IF NOT EXISTS asset_warranty_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        claim_number TEXT NOT NULL,
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        contract_id INTEGER NULL REFERENCES contracts(id),
        vendor_id INTEGER NULL REFERENCES vendors(id),
        coverage_type TEXT NOT NULL DEFAULT 'OEM_WARRANTY' CHECK (coverage_type IN ('OEM_WARRANTY','EXTENDED_WARRANTY','AMC','SLA')),
        claim_date TEXT NOT NULL,
        issue_summary TEXT NOT NULL,
        failure_category TEXT NULL,
        status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','VENDOR_ACKNOWLEDGED','IN_REPAIR','REPLACEMENT_APPROVED','RESOLVED','REJECTED','CLOSED')),
        claimed_amount REAL NOT NULL DEFAULT 0,
        recovered_amount REAL NOT NULL DEFAULT 0,
        vendor_ticket_ref TEXT NULL,
        sla_response_due_at TEXT NULL,
        resolved_at TEXT NULL,
        resolution_notes TEXT NULL,
        created_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(company_id, claim_number)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_warranty_claims_company ON asset_warranty_claims(company_id, status, asset_id);`,
      `CREATE TABLE IF NOT EXISTS contract_sla_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
        evaluation_period TEXT NOT NULL,
        sla_metric TEXT NOT NULL,
        target_value TEXT NOT NULL,
        actual_value TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'MET' CHECK (status IN ('MET','WARNING','BREACHED')),
        penalty_credit_amount REAL NOT NULL DEFAULT 0,
        notes TEXT NULL,
        logged_by_user_id INTEGER NULL REFERENCES users(id),
        logged_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_contract_sla_company ON contract_sla_logs(company_id, contract_id, status);`,
      `CREATE TABLE IF NOT EXISTS verification_found_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        campaign_id INTEGER NOT NULL REFERENCES verification_campaigns(id) ON DELETE CASCADE,
        found_tag_or_serial TEXT NOT NULL,
        observed_name TEXT NOT NULL,
        observed_category TEXT NULL,
        observed_site_id INTEGER NULL REFERENCES sites(id),
        observed_location_text TEXT NULL,
        observed_custodian_text TEXT NULL,
        condition_observed TEXT NOT NULL DEFAULT 'GOOD' CHECK (condition_observed IN ('EXCELLENT','GOOD','FAIR','POOR','DAMAGED')),
        photo_url TEXT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','MATCHED_TO_EXISTING','REGISTERED_NEW_ASSET','WRITTEN_OFF_UNOWNED')),
        matched_asset_id INTEGER NULL REFERENCES assets(id),
        resolution_notes TEXT NULL,
        reported_by_user_id INTEGER NULL REFERENCES users(id),
        resolved_by_user_id INTEGER NULL REFERENCES users(id),
        reported_at TEXT NOT NULL,
        resolved_at TEXT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_ver_found_campaign ON verification_found_assets(company_id, campaign_id, status);`,
      `CREATE TABLE IF NOT EXISTS capex_plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        plan_code TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NULL,
        asset_domain TEXT NOT NULL CHECK (asset_domain IN ('ITAM','EAM')),
        department_id INTEGER NULL REFERENCES departments(id),
        cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        site_id INTEGER NULL REFERENCES sites(id),
        start_fiscal_year TEXT NOT NULL,
        horizon_years INTEGER NOT NULL DEFAULT 3 CHECK (horizon_years >= 1 AND horizon_years <= 5),
        total_planned_capex REAL NOT NULL DEFAULT 0,
        total_planned_opex REAL NOT NULL DEFAULT 0,
        expected_roi_pct REAL NULL,
        payback_months INTEGER NULL,
        priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('CRITICAL','HIGH','MEDIUM','LOW')),
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','ACTIVE','CLOSED','REJECTED')),
        requested_by_user_id INTEGER NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        approved_at TEXT NULL,
        approval_notes TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(company_id, plan_code)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_capex_plans_company ON capex_plans(company_id, status, start_fiscal_year);`,
      `CREATE TABLE IF NOT EXISTS capex_plan_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        capex_plan_id INTEGER NOT NULL REFERENCES capex_plans(id) ON DELETE CASCADE,
        fiscal_year TEXT NOT NULL,
        planned_capex REAL NOT NULL DEFAULT 0,
        planned_opex REAL NOT NULL DEFAULT 0,
        revised_capex REAL NULL,
        revised_opex REAL NULL,
        notes TEXT NULL,
        UNIQUE(capex_plan_id, fiscal_year)
      );`,
      `CREATE TABLE IF NOT EXISTS budget_commitments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        fiscal_year TEXT NOT NULL,
        asset_domain TEXT NOT NULL CHECK (asset_domain IN ('ITAM','EAM')),
        expense_type TEXT NOT NULL DEFAULT 'CAPEX' CHECK (expense_type IN ('CAPEX','OPEX')),
        department_id INTEGER NULL REFERENCES departments(id),
        cost_center_id INTEGER NULL REFERENCES cost_centers(id),
        capex_plan_id INTEGER NULL REFERENCES capex_plans(id),
        procurement_request_id INTEGER NULL REFERENCES procurement_requests(id),
        receipt_id INTEGER NULL REFERENCES procurement_receipts(id),
        commitment_stage TEXT NOT NULL CHECK (commitment_stage IN ('RESERVED','COMMITTED','ACTUALIZED','RELEASED')),
        amount REAL NOT NULL DEFAULT 0,
        reference_number TEXT NULL,
        notes TEXT NULL,
        actor_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_budget_commit_company ON budget_commitments(company_id, fiscal_year, commitment_stage);`,
      `CREATE TABLE IF NOT EXISTS budget_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        fiscal_year TEXT NOT NULL,
        revision_number TEXT NOT NULL,
        revision_type TEXT NOT NULL CHECK (revision_type IN ('SUPPLEMENT','REDUCTION','VIREMENT_TRANSFER')),
        source_target_id INTEGER NULL REFERENCES budget_targets(id),
        destination_target_id INTEGER NULL REFERENCES budget_targets(id),
        expense_type TEXT NOT NULL CHECK (expense_type IN ('CAPEX','OPEX')),
        amount REAL NOT NULL CHECK (amount > 0),
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'APPLIED' CHECK (status IN ('APPLIED')),
        requested_by_user_id INTEGER NULL REFERENCES users(id),
        approved_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        UNIQUE(company_id, revision_number)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_budget_rev_company ON budget_revisions(company_id, fiscal_year);`,
      `ALTER TABLE procurement_requests ADD COLUMN fiscal_year TEXT NULL;`,
      `ALTER TABLE procurement_requests ADD COLUMN department_id INTEGER NULL REFERENCES departments(id);`,
      `ALTER TABLE procurement_requests ADD COLUMN cost_center_id INTEGER NULL REFERENCES cost_centers(id);`,
      `ALTER TABLE procurement_requests ADD COLUMN capex_plan_id INTEGER NULL REFERENCES capex_plans(id);`,
      `ALTER TABLE procurement_requests ADD COLUMN po_date TEXT NULL;`,
      `ALTER TABLE procurement_requests ADD COLUMN received_quantity INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE procurement_requests ADD COLUMN capitalized_quantity INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE procurement_requests ADD COLUMN strict_budget_check INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE verification_campaigns ADD COLUMN signoff_user_id INTEGER NULL REFERENCES users(id);`,
      `ALTER TABLE verification_campaigns ADD COLUMN signoff_at TEXT NULL;`,
      `ALTER TABLE verification_campaigns ADD COLUMN signoff_notes TEXT NULL;`,
      `ALTER TABLE verification_campaigns ADD COLUMN signoff_hash TEXT NULL;`,
      `ALTER TABLE budget_targets ADD COLUMN cost_center_id INTEGER NULL REFERENCES cost_centers(id);`,
      `ALTER TABLE budget_targets ADD COLUMN is_locked INTEGER NOT NULL DEFAULT 0;`,
    ],
  },
  {
    version: '2026.12.005',
    name: 'wave6_batch5_notifications_integrations_and_automation',
    description:
      'Wave 6I: Event-driven notification rules, in-app notification inbox, outbound webhook & ERP integration connectors with encrypted secrets and circuit breakers, durable transactional outbox & Dead-Letter Queue (DLQ), delivery attempt telemetry, and lease-locked scheduled automation jobs.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS integration_endpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        connector_type TEXT NOT NULL DEFAULT 'WEBHOOK' CHECK (connector_type IN ('WEBHOOK','SAP_ERP','ORACLE_ERP','DYNAMICS_365','SERVICENOW','GENERIC_REST')),
        target_url TEXT NOT NULL,
        http_method TEXT NOT NULL DEFAULT 'POST' CHECK (http_method IN ('POST','PUT','PATCH')),
        event_types_json TEXT NOT NULL DEFAULT '["*"]',
        auth_mode TEXT NOT NULL DEFAULT 'HMAC_SHA256' CHECK (auth_mode IN ('HMAC_SHA256','BEARER_TOKEN','API_KEY_HEADER','NONE')),
        auth_header_name TEXT NULL,
        secret_vault_ref TEXT NULL,
        encrypted_secret_json TEXT NULL,
        secret_last4 TEXT NULL,
        custom_headers_json TEXT NOT NULL DEFAULT '{}',
        timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
        max_retries INTEGER NOT NULL DEFAULT 3 CHECK (max_retries BETWEEN 0 AND 10),
        is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
        circuit_state TEXT NOT NULL DEFAULT 'CLOSED' CHECK (circuit_state IN ('CLOSED','OPEN','HALF_OPEN')),
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        circuit_open_until TEXT NULL,
        last_success_at TEXT NULL,
        last_failure_at TEXT NULL,
        last_error_message TEXT NULL,
        created_by_user_id INTEGER NULL REFERENCES users(id),
        updated_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(company_id, code)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_int_ep_company ON integration_endpoints(company_id, is_enabled, connector_type);`,
      `CREATE TABLE IF NOT EXISTS notification_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        name TEXT NOT NULL,
        event_type TEXT NOT NULL,
        severity_min TEXT NOT NULL DEFAULT 'INFO' CHECK (severity_min IN ('INFO','UPCOMING','WARNING','CRITICAL')),
        channel_type TEXT NOT NULL DEFAULT 'IN_APP' CHECK (channel_type IN ('IN_APP','EMAIL_DIGEST','WEBHOOK','ERP_SYNC')),
        recipient_roles_json TEXT NOT NULL DEFAULT '["Administrator","AssetManager"]',
        recipient_emails_json TEXT NOT NULL DEFAULT '[]',
        webhook_endpoint_id INTEGER NULL REFERENCES integration_endpoints(id),
        throttle_minutes INTEGER NOT NULL DEFAULT 0 CHECK (throttle_minutes >= 0),
        is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
        created_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_notif_rules_company ON notification_rules(company_id, event_type, is_enabled);`,
      `CREATE TABLE IF NOT EXISTS in_app_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        rule_id INTEGER NULL REFERENCES notification_rules(id),
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO','UPCOMING','WARNING','CRITICAL')),
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        entity_type TEXT NULL,
        entity_id INTEGER NULL,
        action_url TEXT NULL,
        dedup_key TEXT NULL,
        is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0,1)),
        read_at TEXT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_in_app_notif_user ON in_app_notifications(company_id, user_id, is_read, created_at);`,
      `CREATE TABLE IF NOT EXISTS integration_outbox_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        idempotency_key TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'INFO',
        entity_type TEXT NULL,
        entity_id INTEGER NULL,
        channel_type TEXT NOT NULL DEFAULT 'WEBHOOK' CHECK (channel_type IN ('EMAIL_DIGEST','WEBHOOK','ERP_SYNC')),
        endpoint_id INTEGER NULL REFERENCES integration_endpoints(id),
        rule_id INTEGER NULL REFERENCES notification_rules(id),
        recipient_summary TEXT NULL,
        payload_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSING','DELIVERED','RETRY_SCHEDULED','DEAD_LETTERED','CANCELLED')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 3,
        next_attempt_at TEXT NOT NULL,
        last_http_status INTEGER NULL,
        last_response_excerpt TEXT NULL,
        last_error TEXT NULL,
        delivered_at TEXT NULL,
        replayed_from_dlq_count INTEGER NOT NULL DEFAULT 0,
        created_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_outbox_due ON integration_outbox_events(company_id, status, next_attempt_at);`,
      `CREATE INDEX IF NOT EXISTS idx_outbox_event_type ON integration_outbox_events(company_id, event_type, created_at);`,
      `CREATE TABLE IF NOT EXISTS integration_delivery_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        outbox_event_id INTEGER NOT NULL REFERENCES integration_outbox_events(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        endpoint_id INTEGER NULL REFERENCES integration_endpoints(id),
        attempt_number INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('DELIVERED','FAILED','CIRCUIT_OPEN','BLOCKED_SSRF')),
        http_status INTEGER NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        signature_header_present INTEGER NOT NULL DEFAULT 0 CHECK (signature_header_present IN (0,1)),
        response_excerpt TEXT NULL,
        error_message TEXT NULL,
        attempted_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_delivery_att_outbox ON integration_delivery_attempts(outbox_event_id, attempt_number);`,
      `CREATE TABLE IF NOT EXISTS automation_job_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        job_key TEXT NOT NULL,
        name TEXT NOT NULL,
        job_type TEXT NOT NULL CHECK (job_type IN (
          'ALERT_EVALUATION',
          'SCHEDULED_REPORTS_DISPATCH',
          'PM_WORK_ORDER_GENERATION',
          'SAM_RECLAMATION_SCAN',
          'OUTBOX_DELIVERY_DRAIN',
          'WARRANTY_CONTRACT_EXPIRY_DIGEST'
        )),
        interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (interval_minutes BETWEEN 1 AND 43200),
        is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
        config_json TEXT NOT NULL DEFAULT '{}',
        next_run_at TEXT NOT NULL,
        last_run_at TEXT NULL,
        last_run_status TEXT NULL,
        last_run_summary TEXT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        locked_by TEXT NULL,
        lock_expires_at TEXT NULL,
        created_by_user_id INTEGER NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(company_id, job_key)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auto_jobs_due ON automation_job_schedules(is_enabled, next_run_at);`,
      `CREATE TABLE IF NOT EXISTS automation_job_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schedule_id INTEGER NOT NULL REFERENCES automation_job_schedules(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        job_type TEXT NOT NULL,
        trigger_type TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (trigger_type IN ('SCHEDULED','MANUAL')),
        triggered_by_user_id INTEGER NULL REFERENCES users(id),
        status TEXT NOT NULL CHECK (status IN ('RUNNING','COMPLETED','SKIPPED_MAINTENANCE','SKIPPED_LOCKED','FAILED')),
        items_processed INTEGER NOT NULL DEFAULT 0,
        summary_text TEXT NULL,
        error_message TEXT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        completed_at TEXT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auto_runs_sched ON automation_job_runs(company_id, schedule_id, started_at);`,
    ],
  },
  {
    version: '2026.12.006',
    name: 'wave6k_backup_verification_and_scheduler_persistence',
    description:
      'Adds backup verification timestamps, schema version and origin metadata to backups, plus retention duration, destination directory, verification timestamp, and failure telemetry to backup_schedules.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE backups ADD COLUMN last_verified_at TEXT NULL;`,
      `ALTER TABLE backups ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED';`,
      `ALTER TABLE backups ADD COLUMN source_origin TEXT NOT NULL DEFAULT 'SERVER_GENERATED';`,
      `ALTER TABLE backups ADD COLUMN schema_version TEXT NULL;`,
      `ALTER TABLE backup_schedules ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 30;`,
      `ALTER TABLE backup_schedules ADD COLUMN destination_dir TEXT NULL;`,
      `ALTER TABLE backup_schedules ADD COLUMN last_verified_at TEXT NULL;`,
      `ALTER TABLE backup_schedules ADD COLUMN last_error TEXT NULL;`,
      `ALTER TABLE backup_schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;`,
    ],
  },
  {
    version: '2026.12.007',
    name: 'stage1_audit_ledger_hash_chain_and_checkpoints',
    description:
      'Stage 1 Audit Integrity: Adds site_id, monotonic chain_seq, prev_hash, event_hash, and chain_version to audit_logs (leaving pre-existing legacy rows NULL/unanchored) and creates audit_ledger_checkpoints for independently signed integrity anchors.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE audit_logs ADD COLUMN site_id INTEGER NULL REFERENCES sites(id);`,
      `ALTER TABLE audit_logs ADD COLUMN chain_seq INTEGER NULL;`,
      `ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT NULL;`,
      `ALTER TABLE audit_logs ADD COLUMN event_hash TEXT NULL;`,
      `ALTER TABLE audit_logs ADD COLUMN chain_version INTEGER NULL;`,
      `CREATE UNIQUE INDEX IF NOT EXISTS ux_audit_logs_chain_seq ON audit_logs(chain_seq) WHERE chain_seq IS NOT NULL;`,
      `CREATE INDEX IF NOT EXISTS idx_audit_logs_company_site ON audit_logs(company_id, site_id, id DESC);`,
      `CREATE TABLE IF NOT EXISTS audit_ledger_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        checkpoint_seq INTEGER NOT NULL UNIQUE,
        last_audit_id INTEGER NOT NULL,
        last_chain_seq INTEGER NOT NULL,
        last_event_hash TEXT NOT NULL,
        anchored_event_count INTEGER NOT NULL,
        legacy_unanchored_count INTEGER NOT NULL DEFAULT 0,
        hmac_signature TEXT NOT NULL,
        key_fingerprint TEXT NOT NULL,
        key_source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        actor_user_id INTEGER NULL REFERENCES users(id)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_audit_checkpoints_seq ON audit_ledger_checkpoints(checkpoint_seq DESC);`,
    ],
  },
  {
    version: '2026.12.008',
    name: 'stage1_auth_durable_replay_and_browser_binding',
    description:
      'Stage 1 Auth & Secrets: Adds browser_binding_hash to auth_oidc_transactions, durable auth_replay_nonces for IIS/OIDC replay defense, and durable single-use auth_oidc_exchange_tickets.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE auth_oidc_transactions ADD COLUMN browser_binding_hash TEXT NULL;`,
      `CREATE TABLE IF NOT EXISTS auth_replay_nonces (
        nonce_hash TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auth_replay_nonces_exp ON auth_replay_nonces(expires_at);`,
      `CREATE TABLE IF NOT EXISTS auth_oidc_exchange_tickets (
        ticket_hash TEXT PRIMARY KEY,
        browser_binding_hash TEXT NULL,
        payload_json TEXT NOT NULL,
        return_to TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auth_oidc_tickets_exp ON auth_oidc_exchange_tickets(expires_at);`,
    ],
  },
  {
    version: '2026.12.009',
    name: 'stage1_password_lifecycle_controls',
    description:
      'Adds must_change_password and password_reset_requested_at to users for first-login password rotation and admin-reviewed reset requests.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE users ADD COLUMN password_reset_requested_at TEXT NULL;`,
    ],
  },
  {
    version: '2026.12.010',
    name: 'stage1_statutory_compliance_schema',
    description:
      'Adds Indian statutory compliance fields: company tax_regime/effective_tax_rate, asset HSN/ITC/GST/shift_mode/residual_justification, CWIP Schedule III start/expected/suspension fields, disposal GST/Sec 18(6) fields, vendor MSME fields, and missing Income Tax Appendix I blocks.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE companies ADD COLUMN tax_regime TEXT NOT NULL DEFAULT '115BAA';`,
      `ALTER TABLE companies ADD COLUMN effective_tax_rate REAL NOT NULL DEFAULT 0.2517;`,
      `ALTER TABLE assets ADD COLUMN hsn_code TEXT NULL;`,
      `ALTER TABLE assets ADD COLUMN itc_eligibility TEXT NOT NULL DEFAULT 'ELIGIBLE';`,
      `ALTER TABLE assets ADD COLUMN itc_claimed_amount REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE assets ADD COLUMN gst_rate_pct REAL NOT NULL DEFAULT 18;`,
      `ALTER TABLE assets ADD COLUMN shift_mode TEXT NOT NULL DEFAULT 'SINGLE';`,
      `ALTER TABLE assets ADD COLUMN residual_justification TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN project_start_date TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN expected_completion_date TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN is_temporarily_suspended INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN suspended_since_date TEXT NULL;`,
      `ALTER TABLE asset_cwip_projects ADD COLUMN suspension_reason TEXT NULL;`,
      `ALTER TABLE asset_disposals ADD COLUMN hsn_code TEXT NULL;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_rate_pct REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_output_amount REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_itc_reversal_sec18_6 REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE asset_disposals ADD COLUMN gst_payable_amount REAL NOT NULL DEFAULT 0;`,
      `ALTER TABLE vendors ADD COLUMN msme_category TEXT NULL;`,
      `ALTER TABLE vendors ADD COLUMN msme_udyam_number TEXT NULL;`,
      `INSERT OR IGNORE INTO income_tax_blocks (block_code, block_name, statutory_rate, description, is_active, created_at)
       SELECT v.block_code, v.block_name, v.statutory_rate, v.description, 1, datetime('now')
       FROM (
         SELECT 'BLOCK_RESIDENTIAL_BUILDINGS_5' AS block_code, 'Buildings (Residential)' AS block_name, 0.05 AS statutory_rate, 'Buildings used mainly for residential purposes except hotels/boarding houses (Appendix I)' AS description
         UNION ALL SELECT 'BLOCK_TEMP_STRUCTURES_40', 'Purely Temporary Erections', 0.40, 'Purely temporary erections such as wooden structures (Appendix I)'
         UNION ALL SELECT 'BLOCK_POLLUTION_ENERGY_40', 'Pollution Control & Energy Saving Devices', 0.40, 'Air/water pollution control equipment, solid waste recycling, renewable & energy-saving devices (Appendix I)'
         UNION ALL SELECT 'BLOCK_COMMERCIAL_HIRE_VEHICLES_30', 'Motor Buses, Lorries & Taxis (On Hire)', 0.30, 'Motor buses, motor lorries and motor taxis used in a business of running them on hire (Appendix I)'
       ) v
       WHERE EXISTS (SELECT 1 FROM income_tax_blocks WHERE block_code = 'BLOCK_COMPUTERS_40');`,
    ],
  },
];

export const MSSQL_MIGRATIONS: SchemaMigrationDefinition[] = [
  {
    version: '2026.01.001',
    name: 'baseline_inasset_core_and_itam_eam',
    description:
      'Genuine standalone SQL Server baseline schema establishing all 66 core, financial, verification, governance, ITAM, and EAM tables, PK/UNIQUE candidate keys, 208 FKs, translated CHECKs, and secondary/filtered indexes without requiring SQLite.',
    provider: 'mssql',
    destructive: false,
    upSql: MSSQL_BASELINE_UP_SQL,
    acceptedLegacyChecksums: [LEGACY_NOOP_MSSQL_BASELINE_SHA256],
  },
  {
    version: '2026.11.002',
    name: 'add_asset_document_blobs_table',
    description:
      'Adds optional VARBINARY(MAX) SQL Server document blob storage table with SHA-256 verification metadata and foreign key to asset_documents.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[asset_document_blobs]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_document_blobs] (
          [document_id] INT NOT NULL PRIMARY KEY,
          [storage_key] NVARCHAR(255) NOT NULL,
          [content_type] NVARCHAR(255) NOT NULL,
          [file_size_bytes] BIGINT NOT NULL,
          [sha256_hash] NVARCHAR(128) NOT NULL,
          [blob_content] VARBINARY(MAX) NOT NULL,
          [migrated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [UQ_asset_document_blobs_storage_key] UNIQUE ([storage_key])
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_asset_document_blobs_document_id_asset_documents')
      BEGIN
        ALTER TABLE [dbo].[asset_document_blobs] WITH CHECK ADD CONSTRAINT [FK_asset_document_blobs_document_id_asset_documents]
        FOREIGN KEY ([document_id]) REFERENCES [dbo].[asset_documents] ([id]) ON DELETE CASCADE;
        ALTER TABLE [dbo].[asset_document_blobs] CHECK CONSTRAINT [FK_asset_document_blobs_document_id_asset_documents];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_asset_document_blobs_key' AND object_id = OBJECT_ID(N'[dbo].[asset_document_blobs]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_asset_document_blobs_key] ON [dbo].[asset_document_blobs] ([storage_key]);
      END;`,
    ],
  },
  {
    version: '2026.11.003',
    name: 'harden_enterprise_indexes_and_budget_domain_index',
    description:
      'Non-destructive index upgrade adding idx_budget_items_fy (asset_domain), idx_contracts_site_dept, and idx_assets_company_serial.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_budget_items_fy' AND object_id = OBJECT_ID(N'[dbo].[budget_forecast_items]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_budget_items_fy] ON [dbo].[budget_forecast_items] ([company_id], [fiscal_year], [asset_domain]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_contracts_site_dept' AND object_id = OBJECT_ID(N'[dbo].[contracts]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_contracts_site_dept] ON [dbo].[contracts] ([company_id], [site_id], [department_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_assets_company_serial' AND object_id = OBJECT_ID(N'[dbo].[assets]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_assets_company_serial] ON [dbo].[assets] ([company_id], [serial_number]);
      END;`,
    ],
  },
  {
    version: '2026.11.004',
    name: 'harden_session_token_digest_storage',
    description:
      'Adds SHA-256 session token digest storage, non-authenticating session_public_id, and absolute_expires_at to user_sessions, and revokes any pre-existing plaintext session tokens.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'session_token_hash') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions] ADD [session_token_hash] NVARCHAR(128) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'session_public_id') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions] ADD [session_public_id] NVARCHAR(64) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[user_sessions]', N'absolute_expires_at') IS NULL
      BEGIN
        ALTER TABLE [dbo].[user_sessions] ADD [absolute_expires_at] NVARCHAR(64) NULL;
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_user_sessions_token_hash' AND object_id = OBJECT_ID(N'[dbo].[user_sessions]'))
      BEGIN
        CREATE UNIQUE NONCLUSTERED INDEX [idx_user_sessions_token_hash]
        ON [dbo].[user_sessions] ([session_token_hash])
        WHERE [session_token_hash] IS NOT NULL;
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_user_sessions_public_id' AND object_id = OBJECT_ID(N'[dbo].[user_sessions]'))
      BEGIN
        CREATE UNIQUE NONCLUSTERED INDEX [idx_user_sessions_public_id]
        ON [dbo].[user_sessions] ([session_public_id])
        WHERE [session_public_id] IS NOT NULL;
      END;`,
      `UPDATE [dbo].[user_sessions]
       SET [revoked_at] = COALESCE([revoked_at], N'2026-11-27T00:00:00.000Z'),
           [session_token] = N'revoked_legacy_' + CAST([id] AS NVARCHAR(20)),
           [session_public_id] = COALESCE([session_public_id], N'sid_legacy_' + CAST([id] AS NVARCHAR(20)))
       WHERE [session_token_hash] IS NULL;`,
    ],
  },
  {
    version: '2026.11.005',
    name: 'fix_financial_profile_multibook_uniqueness',
    description:
      'Replaces UQ_asset_financial_profiles_asset_id_profile_revision with UQ_asset_financial_profiles_asset_book_revision on (asset_id, financial_book_id, profile_revision) for full multi-book financial profile support.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF EXISTS (
        SELECT 1 FROM sys.key_constraints
        WHERE name = N'UQ_asset_financial_profiles_asset_id_profile_revision'
          AND parent_object_id = OBJECT_ID(N'[dbo].[asset_financial_profiles]')
      )
      BEGIN
        ALTER TABLE [dbo].[asset_financial_profiles]
        DROP CONSTRAINT [UQ_asset_financial_profiles_asset_id_profile_revision];
      END;`,
      `IF NOT EXISTS (
        SELECT 1 FROM sys.key_constraints
        WHERE name = N'UQ_asset_financial_profiles_asset_book_revision'
          AND parent_object_id = OBJECT_ID(N'[dbo].[asset_financial_profiles]')
      )
      BEGIN
        ALTER TABLE [dbo].[asset_financial_profiles]
        ADD CONSTRAINT [UQ_asset_financial_profiles_asset_book_revision]
        UNIQUE ([asset_id], [financial_book_id], [profile_revision]);
      END;`,
      `IF NOT EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE name = N'idx_afp_asset_book_rev'
          AND object_id = OBJECT_ID(N'[dbo].[asset_financial_profiles]')
      )
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_afp_asset_book_rev]
        ON [dbo].[asset_financial_profiles] ([asset_id], [financial_book_id], [profile_revision]);
      END;`,
    ],
  },
  {
    version: '2026.11.006',
    name: 'add_multibook_primary_flag_and_disposal_book_entries',
    description:
      'Adds is_primary and description columns to financial_books with deterministic primary-book backfill per company, and creates asset_disposal_book_entries for single-event multi-book disposal accounting.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[financial_books]', N'is_primary') IS NULL
      BEGIN
        ALTER TABLE [dbo].[financial_books] ADD [is_primary] BIT NOT NULL CONSTRAINT [DF_financial_books_is_primary] DEFAULT (0);
      END;`,
      `IF COL_LENGTH(N'[dbo].[financial_books]', N'description') IS NULL
      BEGIN
        ALTER TABLE [dbo].[financial_books] ADD [description] NVARCHAR(MAX) NULL;
      END;`,
      `WITH ranked_books AS (
        SELECT [id], [company_id],
               ROW_NUMBER() OVER (
                 PARTITION BY [company_id]
                 ORDER BY CASE WHEN [is_active] = 1 THEN 0 ELSE 1 END ASC,
                          CASE WHEN UPPER([book_type]) = N'STATUTORY' THEN 0 ELSE 1 END ASC,
                          [id] ASC
               ) AS rn
        FROM [dbo].[financial_books]
      )
      UPDATE fb
      SET [is_primary] = 1
      FROM [dbo].[financial_books] fb
      INNER JOIN ranked_books rb ON rb.[id] = fb.[id] AND rb.rn = 1
      WHERE NOT EXISTS (
        SELECT 1 FROM [dbo].[financial_books] p
        WHERE p.[company_id] = fb.[company_id] AND p.[is_primary] = 1
      );`,
      `IF OBJECT_ID(N'[dbo].[asset_disposal_book_entries]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_disposal_book_entries] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [disposal_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [profile_id] INT NULL,
          [gross_book_value] NVARCHAR(64) NOT NULL,
          [accumulated_depreciation] NVARCHAR(64) NOT NULL,
          [net_book_value] NVARCHAR(64) NOT NULL,
          [sale_proceeds] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adbe_sale_proceeds] DEFAULT (N'0.00'),
          [disposal_expenses] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adbe_disposal_expenses] DEFAULT (N'0.00'),
          [profit_loss_amount] NVARCHAR(64) NOT NULL,
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_adbe_currency] DEFAULT (N'INR'),
          [posting_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_adbe_posting_status] DEFAULT (N'POSTED'),
          [posting_reference] NVARCHAR(128) NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_disposal_book_entries] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [UQ_asset_disposal_book_entries_disposal_book] UNIQUE ([disposal_id], [financial_book_id])
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_disposal_id_asset_disposals')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_disposal_id_asset_disposals]
        FOREIGN KEY ([disposal_id]) REFERENCES [dbo].[asset_disposals] ([id]) ON DELETE CASCADE;
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_disposal_id_asset_disposals];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_company_id_companies')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_company_id_companies]
        FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_company_id_companies];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_asset_id_assets')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_asset_id_assets]
        FOREIGN KEY ([asset_id]) REFERENCES [dbo].[assets] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_asset_id_assets];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_financial_book_id_financial_books')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_financial_book_id_financial_books]
        FOREIGN KEY ([financial_book_id]) REFERENCES [dbo].[financial_books] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_financial_book_id_financial_books];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adbe_profile_id_asset_financial_profiles')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] WITH CHECK ADD CONSTRAINT [FK_adbe_profile_id_asset_financial_profiles]
        FOREIGN KEY ([profile_id]) REFERENCES [dbo].[asset_financial_profiles] ([id]);
        ALTER TABLE [dbo].[asset_disposal_book_entries] CHECK CONSTRAINT [FK_adbe_profile_id_asset_financial_profiles];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adbe_company_book' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_book_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adbe_company_book] ON [dbo].[asset_disposal_book_entries] ([company_id], [financial_book_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adbe_asset_book' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_book_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adbe_asset_book] ON [dbo].[asset_disposal_book_entries] ([asset_id], [financial_book_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adbe_disposal' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_book_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adbe_disposal] ON [dbo].[asset_disposal_book_entries] ([disposal_id]);
      END;`,
    ],
  },
  {
    version: '2026.11.007',
    name: 'add_disposal_gl_entries_and_fx_metadata',
    description:
      'Creates balanced double-entry asset_disposal_gl_entries linked to asset_disposal_book_entries and records source_currency_code / fx_rate_applied for strict multi-book disposal currency integrity.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[asset_disposal_book_entries]', N'source_currency_code') IS NULL
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] ADD [source_currency_code] NVARCHAR(16) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[asset_disposal_book_entries]', N'fx_rate_applied') IS NULL
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_book_entries] ADD [fx_rate_applied] NVARCHAR(64) NULL;
      END;`,
      `IF OBJECT_ID(N'[dbo].[asset_disposal_gl_entries]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[asset_disposal_gl_entries] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [disposal_book_entry_id] INT NOT NULL,
          [disposal_id] INT NOT NULL,
          [company_id] INT NOT NULL,
          [financial_book_id] INT NOT NULL,
          [asset_id] INT NOT NULL,
          [line_number] INT NOT NULL,
          [account_code] NVARCHAR(32) NOT NULL,
          [account_name] NVARCHAR(255) NOT NULL,
          [description] NVARCHAR(512) NULL,
          [debit_amount] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adge_debit] DEFAULT (N'0.00'),
          [credit_amount] NVARCHAR(64) NOT NULL CONSTRAINT [DF_adge_credit] DEFAULT (N'0.00'),
          [currency_code] NVARCHAR(16) NOT NULL CONSTRAINT [DF_adge_currency] DEFAULT (N'INR'),
          [posting_reference] NVARCHAR(128) NOT NULL,
          [entry_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_adge_status] DEFAULT (N'POSTED'),
          [created_by_user_id] INT NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_asset_disposal_gl_entries] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_adge_line_number] CHECK ([line_number] > 0),
          CONSTRAINT [CK_adge_status] CHECK ([entry_status] IN (N'POSTED', N'REVERSED'))
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_book_entry')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_book_entry]
        FOREIGN KEY ([disposal_book_entry_id]) REFERENCES [dbo].[asset_disposal_book_entries] ([id]) ON DELETE CASCADE;
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_book_entry];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_company')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_company]
        FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_company];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_financial_book')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_financial_book]
        FOREIGN KEY ([financial_book_id]) REFERENCES [dbo].[financial_books] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_financial_book];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_asset')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_asset]
        FOREIGN KEY ([asset_id]) REFERENCES [dbo].[assets] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_asset];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_adge_created_by')
      BEGIN
        ALTER TABLE [dbo].[asset_disposal_gl_entries] WITH CHECK ADD CONSTRAINT [FK_adge_created_by]
        FOREIGN KEY ([created_by_user_id]) REFERENCES [dbo].[users] ([id]);
        ALTER TABLE [dbo].[asset_disposal_gl_entries] CHECK CONSTRAINT [FK_adge_created_by];
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adge_book_entry' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_gl_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adge_book_entry] ON [dbo].[asset_disposal_gl_entries] ([disposal_book_entry_id]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_adge_company_book_disposal' AND object_id = OBJECT_ID(N'[dbo].[asset_disposal_gl_entries]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_adge_company_book_disposal] ON [dbo].[asset_disposal_gl_entries] ([company_id], [financial_book_id], [disposal_id]);
      END;`,
    ],
  },
  {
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
  },
  {
    version: '2026.11.009',
    name: 'add_enterprise_appearance_and_org_branding',
    description:
      'Adds organization_appearance_settings singleton table and company_branding_settings table supporting the 8-palette Enterprise Theme Engine, Light/Dark/System defaults, validated colour overrides, and company time zone metadata.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[organization_appearance_settings]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[organization_appearance_settings] (
          [id] INT NOT NULL,
          [organization_name] NVARCHAR(200) NULL,
          [default_palette] NVARCHAR(64) NOT NULL CONSTRAINT [DF_org_app_palette] DEFAULT (N'midnight_enterprise'),
          [default_mode] NVARCHAR(16) NOT NULL CONSTRAINT [DF_org_app_mode] DEFAULT (N'light'),
          [primary_color_override] NVARCHAR(16) NULL,
          [accent_color_override] NVARCHAR(16) NULL,
          [updated_by_user_id] INT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_org_appearance_settings] PRIMARY KEY CLUSTERED ([id]),
          CONSTRAINT [CK_org_appearance_id] CHECK ([id] = 1),
          CONSTRAINT [CK_org_appearance_mode] CHECK ([default_mode] IN (N'light', N'dark', N'system'))
        );
      END;`,
      `IF OBJECT_ID(N'[dbo].[company_branding_settings]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[company_branding_settings] (
          [company_id] INT NOT NULL,
          [palette_id] NVARCHAR(64) NULL,
          [default_mode] NVARCHAR(16) NULL,
          [primary_color_override] NVARCHAR(16) NULL,
          [accent_color_override] NVARCHAR(16) NULL,
          [time_zone] NVARCHAR(64) NULL CONSTRAINT [DF_company_branding_tz] DEFAULT (N'Asia/Kolkata'),
          [updated_by_user_id] INT NULL,
          [updated_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_company_branding_settings] PRIMARY KEY CLUSTERED ([company_id]),
          CONSTRAINT [FK_company_branding_company] FOREIGN KEY ([company_id]) REFERENCES [dbo].[companies] ([id]) ON DELETE CASCADE,
          CONSTRAINT [CK_company_branding_mode] CHECK ([default_mode] IS NULL OR [default_mode] IN (N'light', N'dark', N'system'))
        );
      END;`,
    ],
  },
  {
    version: '2026.11.010',
    name: 'extend_enterprise_appearance_override_and_logo_columns',
    description:
      'Adds allow_user_theme_override, logo_url, and created_at audit columns to organization_appearance_settings and created_at to company_branding_settings.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'[dbo].[organization_appearance_settings]', N'allow_user_theme_override') IS NULL
      BEGIN
        ALTER TABLE [dbo].[organization_appearance_settings]
        ADD [allow_user_theme_override] BIT NOT NULL CONSTRAINT [DF_org_app_user_override] DEFAULT (1);
      END;`,
      `IF COL_LENGTH(N'[dbo].[organization_appearance_settings]', N'logo_url') IS NULL
      BEGIN
        ALTER TABLE [dbo].[organization_appearance_settings]
        ADD [logo_url] NVARCHAR(512) NULL;
      END;`,
      `IF COL_LENGTH(N'[dbo].[organization_appearance_settings]', N'created_at') IS NULL
      BEGIN
        ALTER TABLE [dbo].[organization_appearance_settings]
        ADD [created_at] NVARCHAR(64) NOT NULL CONSTRAINT [DF_org_app_created_at] DEFAULT (N'2026-11-30T00:00:00.000Z');
      END;`,
      `IF COL_LENGTH(N'[dbo].[company_branding_settings]', N'created_at') IS NULL
      BEGIN
        ALTER TABLE [dbo].[company_branding_settings]
        ADD [created_at] NVARCHAR(64) NOT NULL CONSTRAINT [DF_comp_brand_created_at] DEFAULT (N'2026-11-30T00:00:00.000Z');
      END;`,
    ],
  },
  {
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
  },
  {
    version: '2026.11.012',
    name: 'add_database_migration_audit_events',
    description:
      'Adds durable in-database migration governance audit ledger (db_migration_audit_events) for Wave 5 Enterprise Database Migration Centre while preserving all historical migrations.',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF OBJECT_ID(N'[dbo].[db_migration_audit_events]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[db_migration_audit_events] (
          [id] INT IDENTITY(1,1) NOT NULL,
          [job_id] NVARCHAR(128) NULL,
          [pathway] NVARCHAR(64) NULL,
          [action] NVARCHAR(64) NOT NULL,
          [actor_user_id] INT NULL,
          [actor_username] NVARCHAR(160) NULL,
          [from_state] NVARCHAR(48) NULL,
          [to_state] NVARCHAR(48) NULL,
          [source_summary] NVARCHAR(512) NULL,
          [destination_summary] NVARCHAR(512) NULL,
          [reauthorized] BIT NOT NULL CONSTRAINT [DF_db_mig_audit_reauth] DEFAULT (0),
          [outcome] NVARCHAR(32) NOT NULL CONSTRAINT [DF_db_mig_audit_outcome] DEFAULT (N'SUCCESS'),
          [details_json] NVARCHAR(MAX) NULL,
          [occurred_at] NVARCHAR(64) NOT NULL,
          CONSTRAINT [PK_db_migration_audit_events] PRIMARY KEY CLUSTERED ([id])
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_db_migration_audit_job' AND object_id = OBJECT_ID(N'[dbo].[db_migration_audit_events]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_db_migration_audit_job] ON [dbo].[db_migration_audit_events] ([job_id], [occurred_at]);
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_db_migration_audit_action' AND object_id = OBJECT_ID(N'[dbo].[db_migration_audit_events]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_db_migration_audit_action] ON [dbo].[db_migration_audit_events] ([action], [occurred_at]);
      END;`,
    ],
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
    version: '2026.12.006',
    name: 'wave6k_backup_verification_and_scheduler_persistence',
    description:
      'Adds backup verification timestamps, schema version and origin metadata to backups, plus retention duration, destination directory, verification timestamp, and failure telemetry to backup_schedules (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.backups', N'last_verified_at') IS NULL
         ALTER TABLE [dbo].[backups] ADD [last_verified_at] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.backups', N'verification_status') IS NULL
         ALTER TABLE [dbo].[backups] ADD [verification_status] NVARCHAR(32) NOT NULL CONSTRAINT [DF_backups_ver_status] DEFAULT (N'UNVERIFIED');`,
      `IF COL_LENGTH(N'dbo.backups', N'source_origin') IS NULL
         ALTER TABLE [dbo].[backups] ADD [source_origin] NVARCHAR(32) NOT NULL CONSTRAINT [DF_backups_origin] DEFAULT (N'SERVER_GENERATED');`,
      `IF COL_LENGTH(N'dbo.backups', N'schema_version') IS NULL
         ALTER TABLE [dbo].[backups] ADD [schema_version] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'retention_days') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [retention_days] INT NOT NULL CONSTRAINT [DF_bkpsched_ret_days] DEFAULT (30);`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'destination_dir') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [destination_dir] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'last_verified_at') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [last_verified_at] NVARCHAR(64) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'last_error') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [last_error] NVARCHAR(1000) NULL;`,
      `IF COL_LENGTH(N'dbo.backup_schedules', N'consecutive_failures') IS NULL
         ALTER TABLE [dbo].[backup_schedules] ADD [consecutive_failures] INT NOT NULL CONSTRAINT [DF_bkpsched_fail_cnt] DEFAULT (0);`,
    ],
  },
  {
    version: '2026.12.007',
    name: 'stage1_audit_ledger_hash_chain_and_checkpoints',
    description:
      'Stage 1 Audit Integrity: Adds site_id, monotonic chain_seq, prev_hash, event_hash, and chain_version to audit_logs (leaving pre-existing legacy rows NULL/unanchored) and creates audit_ledger_checkpoints for independently signed integrity anchors (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.audit_logs', N'site_id') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [site_id] INT NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'chain_seq') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [chain_seq] INT NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'prev_hash') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [prev_hash] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'event_hash') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [event_hash] NVARCHAR(128) NULL;`,
      `IF COL_LENGTH(N'dbo.audit_logs', N'chain_version') IS NULL
         ALTER TABLE [dbo].[audit_logs] ADD [chain_version] INT NULL;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'ux_audit_logs_chain_seq' AND object_id = OBJECT_ID(N'[dbo].[audit_logs]'))
      BEGIN
        CREATE UNIQUE NONCLUSTERED INDEX [ux_audit_logs_chain_seq] ON [dbo].[audit_logs] ([chain_seq]) WHERE [chain_seq] IS NOT NULL;
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_audit_logs_company_site' AND object_id = OBJECT_ID(N'[dbo].[audit_logs]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_audit_logs_company_site] ON [dbo].[audit_logs] ([company_id], [site_id], [id] DESC);
      END;`,
      `IF OBJECT_ID(N'[dbo].[audit_ledger_checkpoints]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[audit_ledger_checkpoints] (
          [id] INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
          [checkpoint_seq] INT NOT NULL CONSTRAINT [UQ_audit_checkpoints_seq] UNIQUE,
          [last_audit_id] INT NOT NULL,
          [last_chain_seq] INT NOT NULL,
          [last_event_hash] NVARCHAR(128) NOT NULL,
          [anchored_event_count] INT NOT NULL,
          [legacy_unanchored_count] INT NOT NULL CONSTRAINT [DF_audit_cp_legacy] DEFAULT (0),
          [hmac_signature] NVARCHAR(128) NOT NULL,
          [key_fingerprint] NVARCHAR(64) NOT NULL,
          [key_source] NVARCHAR(64) NOT NULL,
          [created_at] NVARCHAR(64) NOT NULL,
          [actor_user_id] INT NULL
        );
      END;`,
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_audit_checkpoints_seq' AND object_id = OBJECT_ID(N'[dbo].[audit_ledger_checkpoints]'))
      BEGIN
        CREATE NONCLUSTERED INDEX [idx_audit_checkpoints_seq] ON [dbo].[audit_ledger_checkpoints] ([checkpoint_seq] DESC);
      END;`,
    ],
  },
  {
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
  },
  {
    version: '2026.12.009',
    name: 'stage1_password_lifecycle_controls',
    description:
      'Adds must_change_password and password_reset_requested_at to users for first-login password rotation and admin-reviewed reset requests (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.users', N'must_change_password') IS NULL
         ALTER TABLE [dbo].[users] ADD [must_change_password] BIT NOT NULL CONSTRAINT [DF_users_must_change_password] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.users', N'password_reset_requested_at') IS NULL
         ALTER TABLE [dbo].[users] ADD [password_reset_requested_at] NVARCHAR(64) NULL;`,
    ],
  },
  {
    version: '2026.12.010',
    name: 'stage1_statutory_compliance_schema',
    description:
      'Adds Indian statutory compliance fields and missing Income Tax Appendix I blocks (MSSQL parity).',
    provider: 'mssql',
    destructive: false,
    upSql: [
      `IF COL_LENGTH(N'dbo.companies', N'tax_regime') IS NULL
         ALTER TABLE [dbo].[companies] ADD [tax_regime] NVARCHAR(32) NOT NULL CONSTRAINT [DF_companies_tax_regime] DEFAULT (N'115BAA');`,
      `IF COL_LENGTH(N'dbo.companies', N'effective_tax_rate') IS NULL
         ALTER TABLE [dbo].[companies] ADD [effective_tax_rate] FLOAT NOT NULL CONSTRAINT [DF_companies_eff_tax_rate] DEFAULT (0.2517);`,
      `IF COL_LENGTH(N'dbo.assets', N'hsn_code') IS NULL ALTER TABLE [dbo].[assets] ADD [hsn_code] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.assets', N'itc_eligibility') IS NULL
         ALTER TABLE [dbo].[assets] ADD [itc_eligibility] NVARCHAR(32) NOT NULL CONSTRAINT [DF_assets_itc_elig] DEFAULT (N'ELIGIBLE');`,
      `IF COL_LENGTH(N'dbo.assets', N'itc_claimed_amount') IS NULL
         ALTER TABLE [dbo].[assets] ADD [itc_claimed_amount] FLOAT NOT NULL CONSTRAINT [DF_assets_itc_claimed] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.assets', N'gst_rate_pct') IS NULL
         ALTER TABLE [dbo].[assets] ADD [gst_rate_pct] FLOAT NOT NULL CONSTRAINT [DF_assets_gst_rate] DEFAULT (18);`,
      `IF COL_LENGTH(N'dbo.assets', N'shift_mode') IS NULL
         ALTER TABLE [dbo].[assets] ADD [shift_mode] NVARCHAR(16) NOT NULL CONSTRAINT [DF_assets_shift_mode] DEFAULT (N'SINGLE');`,
      `IF COL_LENGTH(N'dbo.assets', N'residual_justification') IS NULL
         ALTER TABLE [dbo].[assets] ADD [residual_justification] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'project_start_date') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [project_start_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'expected_completion_date') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [expected_completion_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'is_temporarily_suspended') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [is_temporarily_suspended] BIT NOT NULL CONSTRAINT [DF_cwip_suspended] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'suspended_since_date') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [suspended_since_date] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_cwip_projects', N'suspension_reason') IS NULL
         ALTER TABLE [dbo].[asset_cwip_projects] ADD [suspension_reason] NVARCHAR(500) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'hsn_code') IS NULL ALTER TABLE [dbo].[asset_disposals] ADD [hsn_code] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_rate_pct') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_rate_pct] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_rate] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_output_amount') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_output_amount] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_out] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_itc_reversal_sec18_6') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_itc_reversal_sec18_6] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_rev] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.asset_disposals', N'gst_payable_amount') IS NULL
         ALTER TABLE [dbo].[asset_disposals] ADD [gst_payable_amount] FLOAT NOT NULL CONSTRAINT [DF_disp_gst_pay] DEFAULT (0);`,
      `IF COL_LENGTH(N'dbo.vendors', N'msme_category') IS NULL ALTER TABLE [dbo].[vendors] ADD [msme_category] NVARCHAR(32) NULL;`,
      `IF COL_LENGTH(N'dbo.vendors', N'msme_udyam_number') IS NULL ALTER TABLE [dbo].[vendors] ADD [msme_udyam_number] NVARCHAR(64) NULL;`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_RESIDENTIAL_BUILDINGS_5')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_RESIDENTIAL_BUILDINGS_5', N'Buildings (Residential)', 0.05, N'Buildings used mainly for residential purposes except hotels/boarding houses (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_TEMP_STRUCTURES_40')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_TEMP_STRUCTURES_40', N'Purely Temporary Erections', 0.40, N'Purely temporary erections such as wooden structures (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_POLLUTION_ENERGY_40')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_POLLUTION_ENERGY_40', N'Pollution Control & Energy Saving Devices', 0.40, N'Air/water pollution control equipment, solid waste recycling, renewable & energy-saving devices (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
      `IF EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMPUTERS_40')
         AND NOT EXISTS (SELECT 1 FROM [dbo].[income_tax_blocks] WHERE [block_code] = N'BLOCK_COMMERCIAL_HIRE_VEHICLES_30')
         INSERT INTO [dbo].[income_tax_blocks] ([block_code], [block_name], [statutory_rate], [description], [is_active], [created_at])
         VALUES (N'BLOCK_COMMERCIAL_HIRE_VEHICLES_30', N'Motor Buses, Lorries & Taxis (On Hire)', 0.30, N'Motor buses, motor lorries and motor taxis used in a business of running them on hire (Appendix I)', 1, CONVERT(NVARCHAR(32), SYSUTCDATETIME(), 127));`,
    ],
  },
];

export function getMigrationsForProvider(dialect: DatabaseDialect): SchemaMigrationDefinition[] {
  return dialect === 'mssql' ? MSSQL_MIGRATIONS : SQLITE_MIGRATIONS;
}

export function computeMigrationChecksum(migration: SchemaMigrationDefinition): string {
  return crypto
    .createHash('sha256')
    .update(`${migration.version}|${migration.provider}|${migration.name}|${migration.upSql.join('\n')}`)
    .digest('hex');
}

export async function ensureSchemaMigrationsTable(provider: IDatabaseProvider): Promise<void> {
  if (provider.dialect === 'mssql') {
    await provider.execBatch(`
      IF OBJECT_ID(N'[dbo].[schema_migrations]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[schema_migrations] (
          [version] NVARCHAR(64) NOT NULL PRIMARY KEY,
          [provider] NVARCHAR(32) NOT NULL,
          [name] NVARCHAR(255) NOT NULL,
          [checksum_sha256] NVARCHAR(64) NOT NULL,
          [applied_at] NVARCHAR(64) NOT NULL,
          [execution_ms] INT NOT NULL DEFAULT 0,
          [applied_by] NVARCHAR(128) NOT NULL DEFAULT N'system'
        );
      END;
    `);
  } else {
    await provider.execBatch(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        execution_ms INTEGER NOT NULL DEFAULT 0,
        applied_by TEXT NOT NULL DEFAULT 'system'
      );
    `);
  }
}

export async function ensureMigrationLocksTable(provider: IDatabaseProvider): Promise<void> {
  if (provider.dialect === 'mssql') {
    await provider.execBatch(`
      IF OBJECT_ID(N'[dbo].[schema_migration_locks]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[schema_migration_locks] (
          [lock_name] NVARCHAR(128) NOT NULL PRIMARY KEY,
          [holder_id] NVARCHAR(128) NOT NULL,
          [acquired_at] NVARCHAR(64) NOT NULL,
          [expires_at] NVARCHAR(64) NOT NULL
        );
      END;
    `);
  } else {
    await provider.execBatch(`
      CREATE TABLE IF NOT EXISTS schema_migration_locks (
        lock_name TEXT PRIMARY KEY,
        holder_id TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);
  }
}

export async function getAppliedMigrations(
  provider: IDatabaseProvider
): Promise<AppliedMigrationRecord[]> {
  await ensureSchemaMigrationsTable(provider);
  return provider.queryAll<AppliedMigrationRecord>(
    'SELECT version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by FROM schema_migrations ORDER BY version ASC'
  );
}

const MIGRATION_LOCK_NAME = 'inasset_schema_migrations';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquires a cross-instance exclusive migration lease lock backed by `schema_migration_locks`
 * (and coordinated with `sp_getapplock` on Microsoft SQL Server and serialized `BEGIN IMMEDIATE`
 * transactions on SQLite). Automatically reclaims expired leases from crashed instances.
 */
async function acquireMigrationLock(
  provider: IDatabaseProvider,
  holderId: string,
  options?: { leaseTtlMs?: number; lockTimeoutMs?: number }
): Promise<void> {
  await ensureMigrationLocksTable(provider);
  const leaseTtlMs = options?.leaseTtlMs ?? 120_000;
  const lockTimeoutMs = options?.lockTimeoutMs ?? 30_000;
  const deadline = Date.now() + lockTimeoutMs;

  while (Date.now() <= deadline) {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();

    const acquired = await provider.withTransaction(async (tx) => {
      if (tx.dialect === 'mssql') {
        const lockRow = await tx.queryOne<{ lockResult: number }>(
          `DECLARE @rc INT;
           EXEC @rc = sp_getapplock
             @Resource = N'InAsset_Schema_Migration_Lock',
             @LockMode = N'Exclusive',
             @LockOwner = N'Transaction',
             @LockTimeout = 5000;
           SELECT @rc AS lockResult;`
        );
        if (Number(lockRow?.lockResult ?? -999) < 0) {
          return false;
        }
      }

      const existing = await tx.queryOne<{ holder_id: string; expires_at: string }>(
        'SELECT holder_id, expires_at FROM schema_migration_locks WHERE lock_name = ?',
        [MIGRATION_LOCK_NAME]
      );

      if (!existing) {
        await tx.execute(
          `INSERT INTO schema_migration_locks (lock_name, holder_id, acquired_at, expires_at)
           VALUES (?, ?, ?, ?)`,
          [MIGRATION_LOCK_NAME, holderId, nowIso, expiresIso]
        );
        return true;
      }

      // Take over if existing lease expired or is already owned by us
      if (existing.holder_id === holderId || existing.expires_at <= nowIso) {
        const upd = await tx.execute(
          `UPDATE schema_migration_locks
           SET holder_id = ?, acquired_at = ?, expires_at = ?
           WHERE lock_name = ? AND (holder_id = ? OR expires_at <= ?)`,
          [holderId, nowIso, expiresIso, MIGRATION_LOCK_NAME, holderId, nowIso]
        );
        return upd.rowsAffected > 0;
      }

      return false;
    });

    if (acquired) {
      return;
    }

    await sleep(100);
  }

  throw new MigrationLockError(
    `Timed out after ${lockTimeoutMs}ms waiting to acquire exclusive schema migration lock "${MIGRATION_LOCK_NAME}". Another instance may be running migrations.`
  );
}

async function renewMigrationLock(
  provider: IDatabaseProvider,
  holderId: string,
  leaseTtlMs: number
): Promise<boolean> {
  const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
  const upd = await provider.execute(
    `UPDATE schema_migration_locks
     SET expires_at = ?
     WHERE lock_name = ? AND holder_id = ?`,
    [expiresIso, MIGRATION_LOCK_NAME, holderId]
  );
  return upd.rowsAffected > 0;
}

async function assertMigrationLockOwnedInTx(
  tx: { queryOne: IDatabaseProvider['queryOne'] },
  holderId: string
): Promise<void> {
  const row = await tx.queryOne<{ holder_id: string }>(
    'SELECT holder_id FROM schema_migration_locks WHERE lock_name = ?',
    [MIGRATION_LOCK_NAME]
  );
  if (!row || row.holder_id !== holderId) {
    throw new MigrationLockError(
      `Schema migration lock fencing verification failed: lock "${MIGRATION_LOCK_NAME}" is no longer owned by "${holderId}".`
    );
  }
}

async function releaseMigrationLock(provider: IDatabaseProvider, holderId: string): Promise<void> {
  try {
    await provider.execute(
      'DELETE FROM schema_migration_locks WHERE lock_name = ? AND holder_id = ?',
      [MIGRATION_LOCK_NAME, holderId]
    );
  } catch {
    // Best-effort cleanup; lease TTL also guarantees recovery
  }
}

export interface MigrationChecksumVerificationResult {
  valid: boolean;
  checkedCount: number;
  reconciledLegacyVersions: string[];
  mismatches: Array<{
    version: string;
    expectedChecksum: string;
    storedChecksum: string;
  }>;
}

/**
 * Verifies every applied migration record's SHA-256 checksum against the current
 * versioned migration definitions. Detects tampered or drifted migration scripts.
 */
export async function verifyAppliedMigrationChecksums(
  provider: IDatabaseProvider,
  definitionsOverride?: SchemaMigrationDefinition[]
): Promise<MigrationChecksumVerificationResult> {
  await ensureSchemaMigrationsTable(provider);
  const existing = await getAppliedMigrations(provider);
  const definitions = definitionsOverride ?? getMigrationsForProvider(provider.dialect);
  const defByVersion = new Map(definitions.map((d) => [d.version, d]));

  const mismatches: MigrationChecksumVerificationResult['mismatches'] = [];
  const reconciledLegacyVersions: string[] = [];

  for (const row of existing) {
    const def = defByVersion.get(row.version);
    if (!def) continue;
    const expected = computeMigrationChecksum(def);
    if (row.checksum_sha256 === expected) {
      continue;
    }
    if (def.acceptedLegacyChecksums?.includes(row.checksum_sha256)) {
      reconciledLegacyVersions.push(row.version);
      continue;
    }
    mismatches.push({
      version: row.version,
      expectedChecksum: expected,
      storedChecksum: row.checksum_sha256,
    });
  }

  return {
    valid: mismatches.length === 0,
    checkedCount: existing.length,
    reconciledLegacyVersions,
    mismatches,
  };
}

export interface RunMigrationsOptions {
  allowDestructive?: boolean;
  appliedBy?: string;
  verifyChecksums?: boolean;
  lockTimeoutMs?: number;
  leaseTtlMs?: number;
  /** Optional custom migration list for isolated upgrade / integrity tests */
  migrationsOverride?: SchemaMigrationDefinition[];
}

export interface RunMigrationsResult {
  applied: string[];
  reconciledLegacyChecksums: string[];
  skippedDestructive: string[];
  checksumsVerified: number;
  totalApplied: number;
}

/**
 * Applies pending non-destructive migrations idempotently under an exclusive cross-instance
 * migration lock with strict SHA-256 checksum verification.
 *
 * Destructive migrations are blocked unless `allowDestructive: true` is explicitly passed.
 */
export async function runPendingMigrations(
  provider: IDatabaseProvider,
  options?: RunMigrationsOptions
): Promise<RunMigrationsResult> {
  await ensureSchemaMigrationsTable(provider);
  const holderId = `${os.hostname()}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
  const effectiveLeaseTtlMs = options?.leaseTtlMs ?? 120_000;
  await acquireMigrationLock(provider, holderId, {
    lockTimeoutMs: options?.lockTimeoutMs,
    leaseTtlMs: effectiveLeaseTtlMs,
  });

  let lockLost = false;
  const renewIntervalMs = Math.max(1000, Math.floor(effectiveLeaseTtlMs / 3));
  const leaseHeartbeat = setInterval(() => {
    void renewMigrationLock(provider, holderId, effectiveLeaseTtlMs)
      .then((renewed) => {
        if (!renewed) lockLost = true;
      })
      .catch(() => {
        // Re-verified strictly inside each migration transaction via assertMigrationLockOwnedInTx
      });
  }, renewIntervalMs);
  if (typeof leaseHeartbeat.unref === 'function') {
    leaseHeartbeat.unref();
  }

  try {
    const existing = await getAppliedMigrations(provider);
    const existingByVersion = new Map(existing.map((m) => [m.version, m]));
    const definitions = options?.migrationsOverride ?? getMigrationsForProvider(provider.dialect);

    const applied: string[] = [];
    const reconciledLegacyChecksums: string[] = [];
    const skippedDestructive: string[] = [];
    const appliedBy = options?.appliedBy || 'system';
    const shouldVerify = options?.verifyChecksums !== false;

    // 1. Verify checksums of ALL already-applied migrations BEFORE applying any new migration
    let checksumsVerified = 0;
    for (const mig of definitions) {
      const recorded = existingByVersion.get(mig.version);
      if (!recorded) continue;

      const expectedChecksum = computeMigrationChecksum(mig);
      checksumsVerified++;

      if (recorded.checksum_sha256 === expectedChecksum) {
        continue;
      }

      if (mig.acceptedLegacyChecksums?.includes(recorded.checksum_sha256)) {
        // Safely reconcile superseded no-op baseline entry -> ensure idempotent DDL + update checksum
        await provider.withTransaction(async (tx) => {
          await assertMigrationLockOwnedInTx(tx, holderId);
          for (const stmt of mig.upSql) {
            if (stmt.trim() && stmt.trim() !== 'SELECT 1;') {
              await tx.execBatch(stmt);
            }
          }
          await tx.execute(
            `UPDATE schema_migrations SET checksum_sha256 = ? WHERE version = ?`,
            [expectedChecksum, mig.version]
          );
        });
        reconciledLegacyChecksums.push(mig.version);
        continue;
      }

      if (shouldVerify) {
        throw new MigrationChecksumMismatchError(
          mig.version,
          expectedChecksum,
          recorded.checksum_sha256
        );
      }
    }

    // 2. Apply pending migrations in version order with fencing verification
    for (const mig of definitions) {
      if (existingByVersion.has(mig.version)) continue;
      if (mig.destructive && !options?.allowDestructive) {
        skippedDestructive.push(mig.version);
        continue;
      }
      if (lockLost) {
        throw new MigrationLockError(
          `Schema migration lease lock was lost prior to applying migration ${mig.version}.`
        );
      }

      const started = Date.now();
      const checksum = computeMigrationChecksum(mig);
      const useSqliteFkRebuild =
        provider.dialect === 'sqlite' && Boolean(mig.requiresForeignKeyOffRebuild);

      if (useSqliteFkRebuild) {
        await provider.execBatch('PRAGMA foreign_keys = OFF;');
      }
      try {
        await provider.withTransaction(async (tx) => {
          await assertMigrationLockOwnedInTx(tx, holderId);
          for (const stmt of mig.upSql) {
            const trimmed = stmt.trim();
            if (trimmed && trimmed !== 'SELECT 1;') {
              await tx.execBatch(trimmed);
            }
          }
          if (useSqliteFkRebuild) {
            const fkViolations = await tx.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
            if (fkViolations.length > 0) {
              throw new Error(
                `Migration ${mig.version} failed referential integrity verification (${fkViolations.length} foreign key violation(s)).`
              );
            }
          }
          // Re-verify lock fencing immediately before committing the schema_migrations record
          await assertMigrationLockOwnedInTx(tx, holderId);
          await tx.execute(
            `INSERT INTO schema_migrations (version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              mig.version,
              mig.provider,
              mig.name,
              checksum,
              new Date().toISOString(),
              Date.now() - started,
              appliedBy,
            ]
          );
        });
      } finally {
        if (useSqliteFkRebuild) {
          await provider.execBatch('PRAGMA foreign_keys = ON;');
        }
      }
      applied.push(mig.version);
    }

    return {
      applied,
      reconciledLegacyChecksums,
      skippedDestructive,
      checksumsVerified,
      totalApplied: existing.length + applied.length,
    };
  } finally {
    clearInterval(leaseHeartbeat);
    await releaseMigrationLock(provider, holderId);
  }
}
