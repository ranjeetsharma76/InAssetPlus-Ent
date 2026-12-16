// Schema migration 2026.12.015 (sqlite): idempotency_keys

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_015_idempotency_keys: SchemaMigrationDefinition = {
  version: '2026.12.015',
  name: 'idempotency_keys',
  description:
    'Durable Idempotency-Key response cache and payload-mismatch guard for financial, custody, close, and verification mutations.',
  provider: 'sqlite',
  destructive: false,
  upSql: [
    `CREATE TABLE IF NOT EXISTS idempotency_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      request_hash TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      UNIQUE(scope, key_hash, user_id)
    );`,
    `CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires ON idempotency_keys(expires_at);`,
  ],
};
