// Schema migration 2026.12.011 (sqlite): audit_a03_local_account_mfa
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_011_audit_a03_local_account_mfa: SchemaMigrationDefinition = {
    version: '2026.12.011',
    name: 'audit_a03_local_account_mfa',
    description:
      'Adds user_mfa_factors for TOTP two-step verification on local accounts: encrypted authenticator secret, pending enrolment, replay step and hashed recovery codes (audit A-03).',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS user_mfa_factors (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        totp_secret_enc TEXT NULL,
        pending_secret_enc TEXT NULL,
        pending_created_at TEXT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 0,
        enabled_at TEXT NULL,
        last_used_step INTEGER NOT NULL DEFAULT 0,
        recovery_codes_json TEXT NULL,
        recovery_codes_generated_at TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
    ],
  };
