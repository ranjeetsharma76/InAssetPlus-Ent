/**
 * Version-Controlled Database Migrations Engine
 *
 * Capabilities:
 *  - Genuine baseline migrations (`2026.01.001`) for BOTH SQLite and Microsoft SQL Server
 *    (Express, Standard, Enterprise, Azure SQL), enabling fresh SQL Server installation
 *    WITHOUT requiring an existing SQLite database.
 *  - Explicit versioned schema upgrades (`2026.11.002`, `2026.11.003`, ...) supporting new
 *    tables, columns, indexes, constraints, and relationships while preserving existing data.
 *  - Strict SHA-256 checksum verification against `schema_migrations` (blocks drift/tampering,
 *    while seamlessly reconciling the known legacy Phase-0 no-op baseline checksum).
 *  - Cross-instance concurrency lock (`schema_migration_locks` + SQL Server `sp_getapplock` /
 *    SQLite serialized `BEGIN IMMEDIATE` lease) to prevent concurrent migration execution.
 *  - Never executes destructive migrations automatically at startup (`allowDestructive: false`).
 */

import crypto from 'node:crypto';
import os from 'node:os';
import { SQLITE_MIGRATIONS } from './migrations/sqlite/index.ts';
import { MSSQL_MIGRATIONS } from './migrations/mssql/index.ts';
import {
  AppliedMigrationRecord,
  DatabaseDialect,
  IDatabaseProvider,
  MigrationChecksumMismatchError,
  MigrationLockError,
  SchemaMigrationDefinition,
} from './types.ts';

// Audit A-14: each migration lives in its own file under ./migrations/<dialect>/ (one per version).
export { SQLITE_MIGRATIONS, MSSQL_MIGRATIONS };

export function getMigrationsForProvider(dialect: DatabaseDialect): SchemaMigrationDefinition[] {
  return dialect === 'mssql' ? MSSQL_MIGRATIONS : SQLITE_MIGRATIONS;
}

export function computeMigrationChecksum(migration: SchemaMigrationDefinition): string {
  return crypto
    .createHash('sha256')
    .update(`${migration.version}|${migration.provider}|${migration.name}|${migration.upSql.join('\n')}`)
    .digest('hex');
}

export async function ensureSchemaMigrationsTable(provider: IDatabaseProvider): Promise<void> {
  if (provider.dialect === 'mssql') {
    await provider.execBatch(`
      IF OBJECT_ID(N'[dbo].[schema_migrations]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[schema_migrations] (
          [version] NVARCHAR(64) NOT NULL PRIMARY KEY,
          [provider] NVARCHAR(32) NOT NULL,
          [name] NVARCHAR(255) NOT NULL,
          [checksum_sha256] NVARCHAR(64) NOT NULL,
          [applied_at] NVARCHAR(64) NOT NULL,
          [execution_ms] INT NOT NULL DEFAULT 0,
          [applied_by] NVARCHAR(128) NOT NULL DEFAULT N'system'
        );
      END;
    `);
  } else {
    await provider.execBatch(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        execution_ms INTEGER NOT NULL DEFAULT 0,
        applied_by TEXT NOT NULL DEFAULT 'system'
      );
    `);
  }
}

export async function ensureMigrationLocksTable(provider: IDatabaseProvider): Promise<void> {
  if (provider.dialect === 'mssql') {
    await provider.execBatch(`
      IF OBJECT_ID(N'[dbo].[schema_migration_locks]', N'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[schema_migration_locks] (
          [lock_name] NVARCHAR(128) NOT NULL PRIMARY KEY,
          [holder_id] NVARCHAR(128) NOT NULL,
          [acquired_at] NVARCHAR(64) NOT NULL,
          [expires_at] NVARCHAR(64) NOT NULL
        );
      END;
    `);
  } else {
    await provider.execBatch(`
      CREATE TABLE IF NOT EXISTS schema_migration_locks (
        lock_name TEXT PRIMARY KEY,
        holder_id TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);
  }
}

export async function getAppliedMigrations(
  provider: IDatabaseProvider
): Promise<AppliedMigrationRecord[]> {
  await ensureSchemaMigrationsTable(provider);
  return provider.queryAll<AppliedMigrationRecord>(
    'SELECT version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by FROM schema_migrations ORDER BY version ASC'
  );
}

const MIGRATION_LOCK_NAME = 'inasset_schema_migrations';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquires a cross-instance exclusive migration lease lock backed by `schema_migration_locks`
 * (and coordinated with `sp_getapplock` on Microsoft SQL Server and serialized `BEGIN IMMEDIATE`
 * transactions on SQLite). Automatically reclaims expired leases from crashed instances.
 */
async function acquireMigrationLock(
  provider: IDatabaseProvider,
  holderId: string,
  options?: { leaseTtlMs?: number; lockTimeoutMs?: number }
): Promise<void> {
  await ensureMigrationLocksTable(provider);
  const leaseTtlMs = options?.leaseTtlMs ?? 120_000;
  const lockTimeoutMs = options?.lockTimeoutMs ?? 30_000;
  const deadline = Date.now() + lockTimeoutMs;

  while (Date.now() <= deadline) {
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();

    const acquired = await provider.withTransaction(async (tx) => {
      if (tx.dialect === 'mssql') {
        const lockRow = await tx.queryOne<{ lockResult: number }>(
          `DECLARE @rc INT;
           EXEC @rc = sp_getapplock
             @Resource = N'InAsset_Schema_Migration_Lock',
             @LockMode = N'Exclusive',
             @LockOwner = N'Transaction',
             @LockTimeout = 5000;
           SELECT @rc AS lockResult;`
        );
        if (Number(lockRow?.lockResult ?? -999) < 0) {
          return false;
        }
      }

      const existing = await tx.queryOne<{ holder_id: string; expires_at: string }>(
        'SELECT holder_id, expires_at FROM schema_migration_locks WHERE lock_name = ?',
        [MIGRATION_LOCK_NAME]
      );

      if (!existing) {
        await tx.execute(
          `INSERT INTO schema_migration_locks (lock_name, holder_id, acquired_at, expires_at)
           VALUES (?, ?, ?, ?)`,
          [MIGRATION_LOCK_NAME, holderId, nowIso, expiresIso]
        );
        return true;
      }

      // Take over if existing lease expired or is already owned by us
      if (existing.holder_id === holderId || existing.expires_at <= nowIso) {
        const upd = await tx.execute(
          `UPDATE schema_migration_locks
           SET holder_id = ?, acquired_at = ?, expires_at = ?
           WHERE lock_name = ? AND (holder_id = ? OR expires_at <= ?)`,
          [holderId, nowIso, expiresIso, MIGRATION_LOCK_NAME, holderId, nowIso]
        );
        return upd.rowsAffected > 0;
      }

      return false;
    });

    if (acquired) {
      return;
    }

    await sleep(100);
  }

  throw new MigrationLockError(
    `Timed out after ${lockTimeoutMs}ms waiting to acquire exclusive schema migration lock "${MIGRATION_LOCK_NAME}". Another instance may be running migrations.`
  );
}

async function renewMigrationLock(
  provider: IDatabaseProvider,
  holderId: string,
  leaseTtlMs: number
): Promise<boolean> {
  const expiresIso = new Date(Date.now() + leaseTtlMs).toISOString();
  const upd = await provider.execute(
    `UPDATE schema_migration_locks
     SET expires_at = ?
     WHERE lock_name = ? AND holder_id = ?`,
    [expiresIso, MIGRATION_LOCK_NAME, holderId]
  );
  return upd.rowsAffected > 0;
}

async function assertMigrationLockOwnedInTx(
  tx: { queryOne: IDatabaseProvider['queryOne'] },
  holderId: string
): Promise<void> {
  const row = await tx.queryOne<{ holder_id: string }>(
    'SELECT holder_id FROM schema_migration_locks WHERE lock_name = ?',
    [MIGRATION_LOCK_NAME]
  );
  if (!row || row.holder_id !== holderId) {
    throw new MigrationLockError(
      `Schema migration lock fencing verification failed: lock "${MIGRATION_LOCK_NAME}" is no longer owned by "${holderId}".`
    );
  }
}

async function releaseMigrationLock(provider: IDatabaseProvider, holderId: string): Promise<void> {
  try {
    await provider.execute(
      'DELETE FROM schema_migration_locks WHERE lock_name = ? AND holder_id = ?',
      [MIGRATION_LOCK_NAME, holderId]
    );
  } catch {
    // Best-effort cleanup; lease TTL also guarantees recovery
  }
}

export interface MigrationChecksumVerificationResult {
  valid: boolean;
  checkedCount: number;
  reconciledLegacyVersions: string[];
  mismatches: Array<{
    version: string;
    expectedChecksum: string;
    storedChecksum: string;
  }>;
}

/**
 * Verifies every applied migration record's SHA-256 checksum against the current
 * versioned migration definitions. Detects tampered or drifted migration scripts.
 */
export async function verifyAppliedMigrationChecksums(
  provider: IDatabaseProvider,
  definitionsOverride?: SchemaMigrationDefinition[]
): Promise<MigrationChecksumVerificationResult> {
  await ensureSchemaMigrationsTable(provider);
  const existing = await getAppliedMigrations(provider);
  const definitions = definitionsOverride ?? getMigrationsForProvider(provider.dialect);
  const defByVersion = new Map(definitions.map((d) => [d.version, d]));

  const mismatches: MigrationChecksumVerificationResult['mismatches'] = [];
  const reconciledLegacyVersions: string[] = [];

  for (const row of existing) {
    const def = defByVersion.get(row.version);
    if (!def) continue;
    const expected = computeMigrationChecksum(def);
    if (row.checksum_sha256 === expected) {
      continue;
    }
    if (def.acceptedLegacyChecksums?.includes(row.checksum_sha256)) {
      reconciledLegacyVersions.push(row.version);
      continue;
    }
    mismatches.push({
      version: row.version,
      expectedChecksum: expected,
      storedChecksum: row.checksum_sha256,
    });
  }

  return {
    valid: mismatches.length === 0,
    checkedCount: existing.length,
    reconciledLegacyVersions,
    mismatches,
  };
}

export interface RunMigrationsOptions {
  allowDestructive?: boolean;
  appliedBy?: string;
  verifyChecksums?: boolean;
  lockTimeoutMs?: number;
  leaseTtlMs?: number;
  /** Optional custom migration list for isolated upgrade / integrity tests */
  migrationsOverride?: SchemaMigrationDefinition[];
}

export interface RunMigrationsResult {
  applied: string[];
  reconciledLegacyChecksums: string[];
  skippedDestructive: string[];
  checksumsVerified: number;
  totalApplied: number;
}

/**
 * Applies pending non-destructive migrations idempotently under an exclusive cross-instance
 * migration lock with strict SHA-256 checksum verification.
 *
 * Destructive migrations are blocked unless `allowDestructive: true` is explicitly passed.
 */
export async function runPendingMigrations(
  provider: IDatabaseProvider,
  options?: RunMigrationsOptions
): Promise<RunMigrationsResult> {
  await ensureSchemaMigrationsTable(provider);
  const holderId = `${os.hostname()}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
  const effectiveLeaseTtlMs = options?.leaseTtlMs ?? 120_000;
  await acquireMigrationLock(provider, holderId, {
    lockTimeoutMs: options?.lockTimeoutMs,
    leaseTtlMs: effectiveLeaseTtlMs,
  });

  let lockLost = false;
  const renewIntervalMs = Math.max(1000, Math.floor(effectiveLeaseTtlMs / 3));
  const leaseHeartbeat = setInterval(() => {
    void renewMigrationLock(provider, holderId, effectiveLeaseTtlMs)
      .then((renewed) => {
        if (!renewed) lockLost = true;
      })
      .catch(() => {
        // Re-verified strictly inside each migration transaction via assertMigrationLockOwnedInTx
      });
  }, renewIntervalMs);
  if (typeof leaseHeartbeat.unref === 'function') {
    leaseHeartbeat.unref();
  }

  try {
    const existing = await getAppliedMigrations(provider);
    const existingByVersion = new Map(existing.map((m) => [m.version, m]));
    const definitions = options?.migrationsOverride ?? getMigrationsForProvider(provider.dialect);

    const applied: string[] = [];
    const reconciledLegacyChecksums: string[] = [];
    const skippedDestructive: string[] = [];
    const appliedBy = options?.appliedBy || 'system';
    const shouldVerify = options?.verifyChecksums !== false;

    // 1. Verify checksums of ALL already-applied migrations BEFORE applying any new migration
    let checksumsVerified = 0;
    for (const mig of definitions) {
      const recorded = existingByVersion.get(mig.version);
      if (!recorded) continue;

      const expectedChecksum = computeMigrationChecksum(mig);
      checksumsVerified++;

      if (recorded.checksum_sha256 === expectedChecksum) {
        continue;
      }

      if (mig.acceptedLegacyChecksums?.includes(recorded.checksum_sha256)) {
        // Safely reconcile superseded no-op baseline entry -> ensure idempotent DDL + update checksum
        await provider.withTransaction(async (tx) => {
          await assertMigrationLockOwnedInTx(tx, holderId);
          for (const stmt of mig.upSql) {
            if (stmt.trim() && stmt.trim() !== 'SELECT 1;') {
              await tx.execBatch(stmt);
            }
          }
          await tx.execute(
            `UPDATE schema_migrations SET checksum_sha256 = ? WHERE version = ?`,
            [expectedChecksum, mig.version]
          );
        });
        reconciledLegacyChecksums.push(mig.version);
        continue;
      }

      if (shouldVerify) {
        throw new MigrationChecksumMismatchError(
          mig.version,
          expectedChecksum,
          recorded.checksum_sha256
        );
      }
    }

    // 2. Apply pending migrations in version order with fencing verification
    for (const mig of definitions) {
      if (existingByVersion.has(mig.version)) continue;
      if (mig.destructive && !options?.allowDestructive) {
        skippedDestructive.push(mig.version);
        continue;
      }
      if (lockLost) {
        throw new MigrationLockError(
          `Schema migration lease lock was lost prior to applying migration ${mig.version}.`
        );
      }

      const started = Date.now();
      const checksum = computeMigrationChecksum(mig);
      const useSqliteFkRebuild =
        provider.dialect === 'sqlite' && Boolean(mig.requiresForeignKeyOffRebuild);

      if (useSqliteFkRebuild) {
        await provider.execBatch('PRAGMA foreign_keys = OFF;');
      }
      try {
        await provider.withTransaction(async (tx) => {
          await assertMigrationLockOwnedInTx(tx, holderId);
          for (const stmt of mig.upSql) {
            const trimmed = stmt.trim();
            if (trimmed && trimmed !== 'SELECT 1;') {
              await tx.execBatch(trimmed);
            }
          }
          if (useSqliteFkRebuild) {
            const fkViolations = await tx.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
            if (fkViolations.length > 0) {
              throw new Error(
                `Migration ${mig.version} failed referential integrity verification (${fkViolations.length} foreign key violation(s)).`
              );
            }
          }
          // Re-verify lock fencing immediately before committing the schema_migrations record
          await assertMigrationLockOwnedInTx(tx, holderId);
          await tx.execute(
            `INSERT INTO schema_migrations (version, provider, name, checksum_sha256, applied_at, execution_ms, applied_by)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              mig.version,
              mig.provider,
              mig.name,
              checksum,
              new Date().toISOString(),
              Date.now() - started,
              appliedBy,
            ]
          );
        });
      } finally {
        if (useSqliteFkRebuild) {
          await provider.execBatch('PRAGMA foreign_keys = ON;');
        }
      }
      applied.push(mig.version);
    }

    return {
      applied,
      reconciledLegacyChecksums,
      skippedDestructive,
      checksumsVerified,
      totalApplied: existing.length + applied.length,
    };
  } finally {
    clearInterval(leaseHeartbeat);
    await releaseMigrationLock(provider, holderId);
  }
}
