// Schema migration 2026.11.002 (sqlite): add_asset_document_blobs_table
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_11_002_add_asset_document_blobs_table: SchemaMigrationDefinition = {
    version: '2026.11.002',
    name: 'add_asset_document_blobs_table',
    description:
      'Adds optional database-resident document blob storage table with SHA-256 verification metadata.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `CREATE TABLE IF NOT EXISTS asset_document_blobs (
        document_id INTEGER PRIMARY KEY REFERENCES asset_documents(id) ON DELETE CASCADE,
        storage_key TEXT NOT NULL UNIQUE,
        content_type TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        sha256_hash TEXT NOT NULL,
        blob_content BLOB NOT NULL,
        migrated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_asset_document_blobs_key ON asset_document_blobs(storage_key);`,
    ],
  };
