/**
 * Active Database Provider Registry & Runtime Cutover Controller
 *
 * Phase 4A Lazy Initialization Architecture:
 *  - Importing this module NEVER opens, creates, or initializes a SQLite database.
 *  - The SQLite provider and its underlying `DatabaseSync` handle are created lazily
 *    ONLY when SQLite is the configured active provider or when an explicitly authorized
 *    SQLite operation (such as Administrator rollback) requests it.
 *  - Once SQL Server is configured (`activeProvider === 'mssql'`), startup NEVER opens
 *    SQLite and NEVER silently falls back to SQLite on connection failure or locked vault.
 */

import {
  getDecryptedMssqlProfile,
  readRuntimeConfig,
  recordCutoverState,
} from './cryptoConfig.ts';
import { SqlServerDatabaseProvider } from './mssqlProvider.ts';
import { DB_PATH } from './paths.ts';
import {
  closeSqliteDatabaseSync,
  getSqliteDatabaseSync,
  isSqliteConnectionOpen,
} from './sqliteConnection.ts';
import { SqliteDatabaseProvider } from './sqliteProvider.ts';
import {
  DatabaseDialect,
  DatabaseProviderUnavailableError,
  DocumentStorageMode,
  IDatabaseProvider,
  MssqlConnectionConfig,
  ProviderLifecycleState,
} from './types.ts';
import { runPendingMigrations } from './versionedMigrations.ts';

export type MssqlProviderFactory = (
  profile: MssqlConnectionConfig
) => IDatabaseProvider & { connect?: () => Promise<unknown> };

let sqliteProviderInstance: SqliteDatabaseProvider | null = null;
let sqliteProviderPath: string | null = null;
let activeProvider: IDatabaseProvider | null = null;
let configuredDialect: DatabaseDialect = 'sqlite';
let providerStatus: ProviderLifecycleState = 'UNINITIALIZED';
let mssqlProviderInstance: (IDatabaseProvider & { connect?: () => Promise<unknown> }) | null = null;
let lastProviderInitError: string | null = null;

/**
 * Lazily creates (or returns the cached) SQLite provider bound to `targetPath` (default `DB_PATH`).
 * Must NOT be invoked on module load or when SQL Server is configured.
 */
export function getSqliteProvider(targetPath: string = DB_PATH): SqliteDatabaseProvider {
  if (sqliteProviderInstance && sqliteProviderPath === targetPath && isSqliteConnectionOpen()) {
    return sqliteProviderInstance;
  }
  if (sqliteProviderInstance && sqliteProviderPath && sqliteProviderPath !== targetPath) {
    closeSqliteDatabaseSync();
    sqliteProviderInstance = null;
    sqliteProviderPath = null;
  }
  const rawDb = getSqliteDatabaseSync(targetPath);
  sqliteProviderInstance = new SqliteDatabaseProvider(rawDb, targetPath, false);
  sqliteProviderPath = targetPath;
  return sqliteProviderInstance;
}

export function getActiveSqlitePath(): string {
  return sqliteProviderPath || DB_PATH;
}

export function isSqliteProviderInitialized(): boolean {
  return sqliteProviderInstance !== null && isSqliteConnectionOpen();
}

export function getActiveDb(): IDatabaseProvider {
  if (!activeProvider || providerStatus !== 'READY') {
    const defaultMsg =
      providerStatus === 'UNINITIALIZED'
        ? 'Database provider has not finished initialization yet. Refusing request until startup completes.'
        : 'Configured Microsoft SQL Server database provider is unavailable. Refusing silent fallback to SQLite; restore SQL Server connectivity or perform an explicit Administrator rollback.';
    throw new DatabaseProviderUnavailableError(
      lastProviderInitError || defaultMsg,
      configuredDialect
    );
  }
  return activeProvider;
}

export function getActiveDialect(): DatabaseDialect {
  return activeProvider ? activeProvider.dialect : configuredDialect;
}

export function getProviderStatus(): ProviderLifecycleState {
  return providerStatus;
}

export function getLastProviderInitError(): string | null {
  return lastProviderInitError;
}

export function getActiveDocumentStorageMode(configPath?: string): DocumentStorageMode {
  const cfg = readRuntimeConfig(configPath);
  return cfg.documentStorageMode || 'filesystem';
}

/**
 * Resolves the configured database dialect from runtime configuration WITHOUT opening
 * any database connection.
 */
export function resolveConfiguredDialect(configPath?: string): DatabaseDialect {
  const runtimeCfg = readRuntimeConfig(configPath);
  const raw = runtimeCfg.activeProvider;
  if (raw !== undefined && raw !== 'sqlite' && raw !== 'mssql') {
    throw new Error(`Invalid activeProvider '${String(raw)}' in database runtime configuration.`);
  }
  return raw || 'sqlite';
}

/**
 * Initializes the configured database provider (SQLite or Microsoft SQL Server) and applies
 * non-destructive versioned migrations.
 *
 * Safety invariants:
 *  - When `activeProvider === 'mssql'`, SQLite is NEVER opened or created.
 *  - When SQL Server connection, vault decryption, or migration fails, the registry enters
 *    `MSSQL_UNAVAILABLE` (fail-closed) unless `INDOZUKI_ALLOW_EMERGENCY_SQLITE_FALLBACK=true`.
 */
export async function initializeDatabaseProviderRegistry(options?: {
  configPath?: string;
  profileOverride?: MssqlConnectionConfig | null;
  sqliteDbPath?: string;
  mssqlProviderFactory?: MssqlProviderFactory;
  skipMigrations?: boolean;
}): Promise<IDatabaseProvider | null> {
  lastProviderInitError = null;

  let runtimeCfg;
  try {
    runtimeCfg = readRuntimeConfig(options?.configPath);
  } catch (err: any) {
    activeProvider = null;
    providerStatus = 'UNINITIALIZED';
    lastProviderInitError = `Database runtime configuration could not be loaded: ${err?.message || 'unknown error'}`;
    throw new DatabaseProviderUnavailableError(lastProviderInitError, configuredDialect);
  }

  const targetSqlitePath = options?.sqliteDbPath || runtimeCfg.activeSqlitePath || DB_PATH;

  const rawProvider = runtimeCfg.activeProvider as string | undefined;
  if (rawProvider !== undefined && rawProvider !== 'sqlite' && rawProvider !== 'mssql') {
    activeProvider = null;
    providerStatus = 'UNINITIALIZED';
    lastProviderInitError = `Invalid database provider configuration '${rawProvider}'. Expected 'sqlite' or 'mssql'.`;
    throw new DatabaseProviderUnavailableError(lastProviderInitError, configuredDialect);
  }

  configuredDialect = (rawProvider as DatabaseDialect) || 'sqlite';

  if (configuredDialect === 'mssql') {
    const allowEmergencyFallback = process.env.INDOZUKI_ALLOW_EMERGENCY_SQLITE_FALLBACK === 'true';
    let profile: MssqlConnectionConfig | null = null;

    try {
      profile =
        options?.profileOverride !== undefined
          ? options.profileOverride
          : getDecryptedMssqlProfile(options?.configPath);
    } catch (err: any) {
      lastProviderInitError =
        err?.message ||
        'Secret Vault is in Locked Recovery Mode; SQL Server credentials could not be decrypted.';
      if (allowEmergencyFallback) {
        const sqliteProv = getSqliteProvider(targetSqlitePath);
        activeProvider = sqliteProv;
        providerStatus = 'READY';
        return activeProvider;
      }
      activeProvider = null;
      providerStatus = 'MSSQL_UNAVAILABLE';
      return null;
    }

    if (!profile) {
      lastProviderInitError =
        'Runtime config specifies Microsoft SQL Server, but encrypted credentials could not be found in the Secret Vault.';
      if (allowEmergencyFallback) {
        const sqliteProv = getSqliteProvider(targetSqlitePath);
        activeProvider = sqliteProv;
        providerStatus = 'READY';
        return activeProvider;
      }
      activeProvider = null;
      providerStatus = 'MSSQL_UNAVAILABLE';
      return null;
    }

    const factory: MssqlProviderFactory =
      options?.mssqlProviderFactory ?? ((cfg) => new SqlServerDatabaseProvider(cfg));
    const candidate = factory(profile);
    try {
      if (typeof candidate.connect === 'function') {
        await candidate.connect();
      }
      const health = await candidate.healthCheck();
      if (!health.connected) {
        throw new Error(health.error || 'SQL Server health check failed');
      }
      if (!options?.skipMigrations) {
        await runPendingMigrations(candidate, { allowDestructive: false, appliedBy: 'startup' });
      }
      if (mssqlProviderInstance && mssqlProviderInstance !== candidate) {
        await mssqlProviderInstance.close().catch(() => {});
      }
      mssqlProviderInstance = candidate;
      activeProvider = candidate;
      providerStatus = 'READY';
      return activeProvider;
    } catch (err: any) {
      await candidate.close().catch(() => {});
      lastProviderInitError = `Microsoft SQL Server startup activation failed (${err?.message || 'connection error'}). Silent SQLite fallback is disabled; restore SQL Server or trigger an explicit Administrator rollback.`;
      if (allowEmergencyFallback) {
        const sqliteProv = getSqliteProvider(targetSqlitePath);
        activeProvider = sqliteProv;
        providerStatus = 'READY';
        return activeProvider;
      }
      activeProvider = null;
      providerStatus = 'MSSQL_UNAVAILABLE';
      return null;
    }
  } else {
    // SQLite is explicitly selected: lazily open SQLite and run versioned non-destructive migrations
    const sqliteProv = getSqliteProvider(targetSqlitePath);
    try {
      if (!options?.skipMigrations) {
        await runPendingMigrations(sqliteProv, { allowDestructive: false, appliedBy: 'startup' });
      }
      activeProvider = sqliteProv;
      providerStatus = 'READY';
      return activeProvider;
    } catch (err: any) {
      activeProvider = null;
      providerStatus = 'UNINITIALIZED';
      lastProviderInitError = `SQLite startup migration failed: ${err?.message || 'unknown error'}`;
      throw err;
    }
  }
}

/**
 * Controlled Cutover: validates live SQL Server connectivity, applies non-destructive schema ledger check,
 * switches the active runtime provider, and persists encrypted cutover state.
 */
export async function activateSqlServerProvider(params: {
  profile: MssqlConnectionConfig;
  documentStorageMode: DocumentStorageMode;
  targetDocumentsDir?: string;
  jobId: string;
  actorUserId?: number;
  actorUsername?: string;
  notes?: string;
  configPath?: string;
  mssqlProviderFactory?: MssqlProviderFactory;
}): Promise<void> {
  const factory: MssqlProviderFactory =
    params.mssqlProviderFactory ?? ((cfg) => new SqlServerDatabaseProvider(cfg));
  const nextProvider = factory(params.profile);
  try {
    if (typeof nextProvider.connect === 'function') {
      await nextProvider.connect();
    }
    const health = await nextProvider.healthCheck();
    if (!health.connected) {
      throw new Error(health.error || 'Cannot cut over: SQL Server health check failed.');
    }

    await runPendingMigrations(nextProvider, {
      allowDestructive: false,
      appliedBy: params.actorUsername || 'admin_cutover',
    });
  } catch (err) {
    await nextProvider.close().catch(() => {});
    throw err;
  }

  if (mssqlProviderInstance) {
    await mssqlProviderInstance.close().catch(() => {});
  }
  mssqlProviderInstance = nextProvider;
  activeProvider = nextProvider;
  configuredDialect = 'mssql';
  providerStatus = 'READY';
  lastProviderInitError = null;

  recordCutoverState({
    toProvider: 'mssql',
    databaseName: params.profile.database,
    documentStorageMode: params.documentStorageMode,
    targetDocumentsDir: params.targetDocumentsDir,
    jobId: params.jobId,
    actorUserId: params.actorUserId,
    actorUsername: params.actorUsername,
    notes: params.notes || 'Controlled cutover activated after reconciliation approval',
    configPath: params.configPath,
  });
}

/**
 * Controlled Cutover to a relocated or reverse-migrated SQLite database file:
 * closes previous connection pools cleanly, validates target SQLite health & migrations,
 * switches active provider, and persists runtime configuration.
 */
export async function activateSqliteProvider(params: {
  sqliteDbPath: string;
  documentStorageMode?: DocumentStorageMode;
  targetDocumentsDir?: string;
  jobId: string;
  actorUserId?: number;
  actorUsername?: string;
  notes?: string;
  configPath?: string;
}): Promise<void> {
  if (mssqlProviderInstance) {
    await mssqlProviderInstance.close().catch(() => {});
    mssqlProviderInstance = null;
  }
  // Close any prior SQLite connection before opening the destination file
  if (sqliteProviderInstance) {
    closeSqliteDatabaseSync();
    sqliteProviderInstance = null;
    sqliteProviderPath = null;
  }

  const nextProvider = getSqliteProvider(params.sqliteDbPath);
  const health = await nextProvider.healthCheck();
  if (!health.connected) {
    throw new Error(health.error || 'Cannot cut over: destination SQLite health check failed.');
  }
  await runPendingMigrations(nextProvider, {
    allowDestructive: false,
    appliedBy: params.actorUsername || 'admin_cutover',
  });

  activeProvider = nextProvider;
  configuredDialect = 'sqlite';
  providerStatus = 'READY';
  lastProviderInitError = null;

  recordCutoverState({
    toProvider: 'sqlite',
    databaseName: params.sqliteDbPath,
    sqlitePath: params.sqliteDbPath,
    isRollback: false,
    documentStorageMode: params.documentStorageMode || 'filesystem',
    targetDocumentsDir: params.targetDocumentsDir,
    jobId: params.jobId,
    actorUserId: params.actorUserId,
    actorUsername: params.actorUsername,
    notes: params.notes || 'Controlled cutover activated to migrated SQLite database',
    configPath: params.configPath,
  });
}

/**
 * Controlled Rollback: explicitly reverts the active database provider to SQLite.
 */
export async function rollbackToSqliteProvider(params: {
  actorUserId?: number;
  actorUsername?: string;
  notes?: string;
  configPath?: string;
  sqliteDbPath?: string;
  targetDocumentsDir?: string;
}): Promise<void> {
  if (mssqlProviderInstance) {
    await mssqlProviderInstance.close().catch(() => {});
    mssqlProviderInstance = null;
  }
  const targetSqlitePath = params.sqliteDbPath || DB_PATH;
  if (sqliteProviderInstance && sqliteProviderPath !== targetSqlitePath) {
    closeSqliteDatabaseSync();
    sqliteProviderInstance = null;
    sqliteProviderPath = null;
  }
  const sqliteProv = getSqliteProvider(targetSqlitePath);
  await runPendingMigrations(sqliteProv, {
    allowDestructive: false,
    appliedBy: params.actorUsername || 'admin_rollback',
  });
  activeProvider = sqliteProv;
  configuredDialect = 'sqlite';
  providerStatus = 'READY';
  lastProviderInitError = null;

  recordCutoverState({
    toProvider: 'sqlite',
    databaseName: targetSqlitePath,
    sqlitePath: targetSqlitePath,
    isRollback: true,
    documentStorageMode: 'filesystem',
    targetDocumentsDir: params.targetDocumentsDir,
    actorUserId: params.actorUserId,
    actorUsername: params.actorUsername,
    notes: params.notes || 'Administrator-initiated rollback to SQLite source database',
    configPath: params.configPath,
  });
}

/**
 * Gracefully shuts down active database connection pools and resets provider state.
 */
export async function shutdownDatabaseProviders(): Promise<void> {
  if (mssqlProviderInstance) {
    await mssqlProviderInstance.close().catch(() => {});
    mssqlProviderInstance = null;
  }
  if (sqliteProviderInstance) {
    sqliteProviderInstance = null;
    sqliteProviderPath = null;
  }
  closeSqliteDatabaseSync();
  activeProvider = null;
  providerStatus = 'UNINITIALIZED';
  lastProviderInitError = null;
}
