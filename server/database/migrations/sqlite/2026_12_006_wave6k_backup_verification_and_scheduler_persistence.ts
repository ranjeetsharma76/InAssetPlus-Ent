// Schema migration 2026.12.006 (sqlite): wave6k_backup_verification_and_scheduler_persistence
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_006_wave6k_backup_verification_and_scheduler_persistence: SchemaMigrationDefinition = {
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
  };
