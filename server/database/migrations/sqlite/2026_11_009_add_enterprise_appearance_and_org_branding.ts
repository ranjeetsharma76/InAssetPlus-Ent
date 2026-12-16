// Schema migration 2026.11.009 (sqlite): add_enterprise_appearance_and_org_branding
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_009_add_enterprise_appearance_and_org_branding: SchemaMigrationDefinition = {
    version: '2026.11.009',
    name: 'add_enterprise_appearance_and_org_branding',
    description:
      'Adds organization_appearance_settings singleton table and company_branding_settings table supporting the 8-palette Enterprise Theme Engine, Light/Dark/System defaults, validated colour overrides, and company time zone metadata.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS organization_appearance_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        organization_name TEXT,
        default_palette TEXT NOT NULL DEFAULT 'midnight_enterprise',
        default_mode TEXT NOT NULL DEFAULT 'light' CHECK (default_mode IN ('light','dark','system')),
        primary_color_override TEXT,
        accent_color_override TEXT,
        updated_by_user_id INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS company_branding_settings (
        company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
        palette_id TEXT,
        default_mode TEXT CHECK (default_mode IS NULL OR default_mode IN ('light','dark','system')),
        primary_color_override TEXT,
        accent_color_override TEXT,
        time_zone TEXT DEFAULT 'Asia/Kolkata',
        updated_by_user_id INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL
      );`,
    ],
  };
