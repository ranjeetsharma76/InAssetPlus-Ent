// Schema migration 2026.12.014 (sqlite): audit_a07_shared_rate_limit_store
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_014_audit_a07_shared_rate_limit_store: SchemaMigrationDefinition = {
    version: '2026.12.014',
    name: 'audit_a07_shared_rate_limit_store',
    description:
      'Audit A-07: rate_limit_buckets table used when ASSETPLUS_RATE_LIMIT_STORE=database, so sign-in limits are shared across instances and survive restarts.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS rate_limit_buckets (
        bucket_key TEXT NOT NULL PRIMARY KEY,
        hit_count INTEGER NOT NULL DEFAULT 0,
        reset_at INTEGER NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset ON rate_limit_buckets(reset_at);`,
    ],
  };
