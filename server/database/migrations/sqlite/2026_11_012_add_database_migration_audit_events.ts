// Schema migration 2026.11.012 (sqlite): add_database_migration_audit_events
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_012_add_database_migration_audit_events: SchemaMigrationDefinition = {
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
  };
