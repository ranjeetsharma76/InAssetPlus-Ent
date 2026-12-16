// Schema migration 2026.12.007 (sqlite): stage1_audit_ledger_hash_chain_and_checkpoints
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_007_stage1_audit_ledger_hash_chain_and_checkpoints: SchemaMigrationDefinition = {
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
  };
