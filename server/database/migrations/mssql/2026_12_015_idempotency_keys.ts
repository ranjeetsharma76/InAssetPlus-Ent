// Schema migration 2026.12.015 (mssql): idempotency_keys

import type { SchemaMigrationDefinition } from '../../types.ts';

export const m_2026_12_015_idempotency_keys: SchemaMigrationDefinition = {
  version: '2026.12.015',
  name: 'idempotency_keys',
  description:
    'Durable Idempotency-Key response cache and payload-mismatch guard (MSSQL parity).',
  provider: 'mssql',
  destructive: false,
  upSql: [
    `IF OBJECT_ID(N'[dbo].[idempotency_keys]', N'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[idempotency_keys] (
        [id] INT IDENTITY(1,1) NOT NULL CONSTRAINT [PK_idempotency_keys] PRIMARY KEY,
        [scope] NVARCHAR(160) NOT NULL,
        [key_hash] NVARCHAR(128) NOT NULL,
        [user_id] INT NOT NULL,
        [request_hash] NVARCHAR(128) NOT NULL,
        [status_code] INT NOT NULL,
        [response_json] NVARCHAR(MAX) NOT NULL,
        [created_at] NVARCHAR(64) NOT NULL,
        [expires_at] BIGINT NOT NULL,
        CONSTRAINT [UQ_idempotency_keys_scope_key_user] UNIQUE ([scope], [key_hash], [user_id])
      );
      CREATE INDEX [IX_idempotency_keys_expires] ON [dbo].[idempotency_keys]([expires_at]);
    END;`,
  ],
};
