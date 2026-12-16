// Schema migration 2026.11.004 (sqlite): harden_session_token_digest_storage
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_004_harden_session_token_digest_storage: SchemaMigrationDefinition = {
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
  };
