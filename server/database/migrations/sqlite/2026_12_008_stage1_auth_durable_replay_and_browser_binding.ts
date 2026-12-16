// Schema migration 2026.12.008 (sqlite): stage1_auth_durable_replay_and_browser_binding
// Moved unchanged from versionedMigrations.ts (audit A-14); its checksum must never change once released.

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_008_stage1_auth_durable_replay_and_browser_binding: SchemaMigrationDefinition = {
    version: '2026.12.008',
    name: 'stage1_auth_durable_replay_and_browser_binding',
    description:
      'Stage 1 Auth & Secrets: Adds browser_binding_hash to auth_oidc_transactions, durable auth_replay_nonces for IIS/OIDC replay defense, and durable single-use auth_oidc_exchange_tickets.',
    provider: 'sqlite',
    destructive: false,
    upSql: [
      `ALTER TABLE auth_oidc_transactions ADD COLUMN browser_binding_hash TEXT NULL;`,
      `CREATE TABLE IF NOT EXISTS auth_replay_nonces (
        nonce_hash TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auth_replay_nonces_exp ON auth_replay_nonces(expires_at);`,
      `CREATE TABLE IF NOT EXISTS auth_oidc_exchange_tickets (
        ticket_hash TEXT PRIMARY KEY,
        browser_binding_hash TEXT NULL,
        payload_json TEXT NOT NULL,
        return_to TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_auth_oidc_tickets_exp ON auth_oidc_exchange_tickets(expires_at);`,
    ],
  };
