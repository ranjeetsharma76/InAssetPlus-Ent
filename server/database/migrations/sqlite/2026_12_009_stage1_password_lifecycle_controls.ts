// Schema migration 2026.12.009 (sqlite): stage1_password_lifecycle_controls
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_009_stage1_password_lifecycle_controls: SchemaMigrationDefinition = {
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
  };
