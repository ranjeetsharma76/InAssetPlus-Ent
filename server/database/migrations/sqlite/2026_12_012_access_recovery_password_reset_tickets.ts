// Schema migration 2026.12.012 (sqlite): access_recovery_password_reset_tickets
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_012_access_recovery_password_reset_tickets: SchemaMigrationDefinition = {
    version: '2026.12.012',
    name: 'access_recovery_password_reset_tickets',
    description:
      'Adds password_reset_tickets: administrator-issued one-time password reset codes (hashed, expiring, attempt-limited) for deployments without email.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS password_reset_tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        issued_by_user_id INTEGER NULL,
        reset_mfa INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        used_at TEXT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_password_reset_tickets_user ON password_reset_tickets(user_id);`,
    ],
  };
