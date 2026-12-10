/**
 * Provider-Agnostic Asynchronous Database Abstraction Layer
 * Supports SQLite (node:sqlite) and Microsoft SQL Server (mssql / Tedious)
 * Zero ORM — lightweight raw-SQL contract with explicit transaction scopes,
 * typed parameter binding, and provider-independent schema migration contracts.
 */

export type DatabaseDialect = 'sqlite' | 'mssql';

export type SqlParamTypeHint =
  | 'text'
  | 'int'
  | 'bigint'
  | 'float'
  | 'decimal'
  | 'bit'
  | 'binary'
  | 'datetime';

export type RawSqlParam =
  | string
  | number
  | boolean
  | Buffer
  | Uint8Array
  | Date
  | null
  | undefined;

export interface TypedSqlParam {
  readonly __typedSqlParam: true;
  readonly type: SqlParamTypeHint;
  readonly value: RawSqlParam;
  readonly maxLength?: number;
  readonly precision?: number;
  readonly scale?: number;
}

export type SqlParam = RawSqlParam | TypedSqlParam;

export interface ExecuteResult {
  rowsAffected: number;
  lastInsertId?: number | string | null;
}

export interface ITransactionContext {
  readonly dialect: DatabaseDialect;
  queryAll<T = Record<string, any>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  queryOne<T = Record<string, any>>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
  execute(sql: string, params?: SqlParam[]): Promise<ExecuteResult>;
  executeInsert(sql: string, params?: SqlParam[]): Promise<number | null>;
  execBatch(sql: string): Promise<void>;
  withTransaction<T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T>;
}

export interface DatabaseHealthInfo {
  dialect: DatabaseDialect;
  connected: boolean;
  version: string;
  edition?: string;
  databaseName: string;
  latencyMs: number;
  tableCount: number;
  poolStats?: {
    size?: number;
    available?: number;
    pending?: number;
    borrowed?: number;
  };
  error?: string;
}

export interface IDatabaseProvider extends ITransactionContext {
  readonly name: string;
  tableExists(tableName: string): Promise<boolean>;
  columnExists(tableName: string, columnName: string): Promise<boolean>;
  indexExists(tableName: string, indexName: string): Promise<boolean>;
  listTables(): Promise<string[]>;
  healthCheck(): Promise<DatabaseHealthInfo>;
  close(): Promise<void>;
}

export type ProviderLifecycleState = 'UNINITIALIZED' | 'READY' | 'MSSQL_UNAVAILABLE';

export class DatabaseProviderUnavailableError extends Error {
  public readonly code = 'DATABASE_PROVIDER_UNAVAILABLE';
  public readonly configuredDialect: DatabaseDialect;

  constructor(message: string, configuredDialect: DatabaseDialect = 'mssql') {
    super(message);
    this.name = 'DatabaseProviderUnavailableError';
    this.configuredDialect = configuredDialect;
  }
}

export class MigrationChecksumMismatchError extends Error {
  public readonly code = 'MIGRATION_CHECKSUM_MISMATCH';
  public readonly version: string;
  public readonly expectedChecksum: string;
  public readonly storedChecksum: string;

  constructor(version: string, expectedChecksum: string, storedChecksum: string) {
    super(
      `Schema migration checksum mismatch for version "${version}": stored checksum "${storedChecksum}" does not match current definition "${expectedChecksum}". Refusing to continue to protect database integrity.`
    );
    this.name = 'MigrationChecksumMismatchError';
    this.version = version;
    this.expectedChecksum = expectedChecksum;
    this.storedChecksum = storedChecksum;
  }
}

export class MigrationLockError extends Error {
  public readonly code = 'MIGRATION_LOCK_TIMEOUT';

  constructor(message: string) {
    super(message);
    this.name = 'MigrationLockError';
  }
}

export type MssqlAuthMode = 'sql' | 'windows' | 'azure_ad_token';

export interface MssqlConnectionConfig {
  server: string;
  port: number;
  database: string;
  instanceName?: string;
  authMode: MssqlAuthMode;
  username?: string;
  password?: string;
  domain?: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
  poolMax?: number;
}

export interface SanitizedMssqlProfile {
  server: string;
  port: number;
  database: string;
  instanceName?: string;
  authMode: MssqlAuthMode;
  username?: string;
  hasPassword: boolean;
  domain?: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  connectionTimeoutMs: number;
  requestTimeoutMs: number;
  savedAt?: string;
  lastTestedAt?: string;
  lastTestSuccess?: boolean;
  lastServerVersion?: string;
}

export type DocumentStorageMode = 'filesystem' | 'mssql_blob';

export interface CutoverAuditEntry {
  id: string;
  action: 'CUTOVER_TO_MSSQL' | 'CUTOVER_TO_SQLITE' | 'ROLLBACK_TO_SQLITE';
  fromProvider: DatabaseDialect;
  toProvider: DatabaseDialect;
  databaseName: string;
  jobId?: string;
  actorUserId?: number;
  actorUsername?: string;
  timestamp: string;
  notes?: string;
}

export interface EncryptedRuntimeConfig {
  version: number;
  activeProvider: DatabaseDialect;
  activeSqlitePath?: string;
  documentStorageMode: DocumentStorageMode;
  targetDocumentsDir?: string;
  encryptedMssqlProfile?: {
    iv: string;
    authTag: string;
    ciphertext: string;
  };
  profileMeta?: Omit<SanitizedMssqlProfile, 'hasPassword'> & { hasPassword: boolean };
  lastSuccessfulJobId?: string;
  lastCutoverAt?: string;
  lastRollbackAt?: string;
  cutoverHistory: CutoverAuditEntry[];
}

export interface SchemaMigrationDefinition {
  version: string;
  name: string;
  description?: string;
  provider: DatabaseDialect;
  destructive?: boolean;
  upSql: string[];
  /**
   * Optional list of known historical checksums permitted for seamless non-destructive
   * checksum reconciliation (e.g., upgrading the legacy Phase-0 no-op baseline entry
   * to the genuine baseline migration without breaking existing deployments).
   */
  acceptedLegacyChecksums?: string[];
  /**
   * For SQLite table-rebuild migrations where child tables reference the rebuilt table,
   * follows SQLite's documented procedure: disable foreign_keys outside the transaction,
   * rebuild & verify PRAGMA foreign_key_check === 0 inside the transaction, then re-enable
   * foreign_keys in finally.
   */
  requiresForeignKeyOffRebuild?: boolean;
}

export interface AppliedMigrationRecord {
  version: string;
  provider: DatabaseDialect;
  name: string;
  checksum_sha256: string;
  applied_at: string;
  execution_ms: number;
  applied_by: string;
}
