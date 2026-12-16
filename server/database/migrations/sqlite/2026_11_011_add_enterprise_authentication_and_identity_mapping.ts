// Schema migration 2026.11.011 (sqlite): add_enterprise_authentication_and_identity_mapping
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_011_add_enterprise_authentication_and_identity_mapping: SchemaMigrationDefinition = {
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
  };
