// Schema migration 2026.11.010 (sqlite): extend_enterprise_appearance_override_and_logo_columns
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_010_extend_enterprise_appearance_override_and_logo_columns: SchemaMigrationDefinition = {
    version: '2026.11.010',
    name: 'extend_enterprise_appearance_override_and_logo_columns',
    description:
      'Adds allow_user_theme_override, logo_url, and created_at audit columns to organization_appearance_settings and created_at to company_branding_settings.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE organization_appearance_settings ADD COLUMN allow_user_theme_override INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE organization_appearance_settings ADD COLUMN logo_url TEXT;`,
      `ALTER TABLE organization_appearance_settings ADD COLUMN created_at TEXT NOT NULL DEFAULT '2026-11-30T00:00:00.000Z';`,
      `ALTER TABLE company_branding_settings ADD COLUMN created_at TEXT NOT NULL DEFAULT '2026-11-30T00:00:00.000Z';`,
    ],
  };
