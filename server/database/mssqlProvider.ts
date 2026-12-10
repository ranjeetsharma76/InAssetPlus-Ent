/**
 * Microsoft SQL Server Asynchronous Database Provider (mssql / Tedious)
 *
 * Supports SQL Server Express, Standard, Enterprise, Developer, and Azure SQL:
 *  - Connection pooling with concurrent connect deduplication & graceful lifecycle management
 *  - Typed parameter binding (TypedSqlParam) and safe untyped-NULL handling (no Error 257/8114)
 *  - Native transactions with nested SAVE TRANSACTION savepoint support
 *  - Safe IDENTITY retrieval via SCOPE_IDENTITY() / OUTPUT INSERTED, plus guarded IDENTITY_INSERT
 *  - Connection testing, edition detection, and schema/index introspection
 */

import sql from 'mssql';
import {
  assertSafeIdentifier,
  isTypedSqlParam,
  translateQueryForMssql,
} from './dialectSql.ts';
import {
  DatabaseHealthInfo,
  ExecuteResult,
  IDatabaseProvider,
  ITransactionContext,
  MssqlConnectionConfig,
  SqlParam,
  TypedSqlParam,
} from './types.ts';

export interface MssqlConnectionTestResult {
  success: boolean;
  latencyMs: number;
  serverVersion?: string;
  edition?: string;
  currentLogin?: string;
  databaseExists: boolean;
  canCreateDatabase: boolean;
  canCreateTables: boolean;
  error?: string;
  errorCode?: string;
}

export function buildMssqlPoolConfig(
  cfg: MssqlConnectionConfig,
  overrideDatabase?: string
): sql.config {
  const baseOptions: sql.IOptions = {
    encrypt: cfg.encrypt,
    trustServerCertificate: cfg.trustServerCertificate,
    enableArithAbort: true,
    instanceName: cfg.instanceName || undefined,
  };

  const poolConfig: sql.config = {
    server: cfg.server,
    port: cfg.instanceName ? undefined : Number(cfg.port || 1433),
    database: overrideDatabase ?? cfg.database,
    connectionTimeout: Number(cfg.connectionTimeoutMs || 15000),
    requestTimeout: Number(cfg.requestTimeoutMs || 60000),
    pool: {
      max: cfg.poolMax ?? 10,
      min: 0,
      idleTimeoutMillis: 30000,
    },
    options: baseOptions,
  };

  if (cfg.authMode === 'windows' && cfg.domain) {
    poolConfig.authentication = {
      type: 'ntlm',
      options: {
        domain: cfg.domain,
        userName: cfg.username || '',
        password: cfg.password || '',
      },
    };
  } else if (cfg.authMode === 'azure_ad_token') {
    poolConfig.authentication = {
      type: 'azure-active-directory-access-token',
      options: {
        token: cfg.password || '',
      },
    };
  } else {
    poolConfig.user = cfg.username || '';
    poolConfig.password = cfg.password || '';
  }

  return poolConfig;
}

function bindTypedParam(request: sql.Request, name: string, param: TypedSqlParam): void {
  const val = param.value === undefined ? null : param.value;

  switch (param.type) {
    case 'int':
      request.input(name, sql.Int, val === null ? null : Number(val));
      return;
    case 'bigint':
      request.input(name, sql.BigInt, val === null ? null : String(val));
      return;
    case 'float':
      request.input(name, sql.Float, val === null ? null : Number(val));
      return;
    case 'decimal':
      request.input(
        name,
        sql.Decimal(param.precision ?? 18, param.scale ?? 4),
        val === null ? null : Number(val)
      );
      return;
    case 'bit':
      request.input(name, sql.Bit, val === null ? null : val ? 1 : 0);
      return;
    case 'binary':
      request.input(
        name,
        sql.VarBinary(sql.MAX),
        val === null ? null : Buffer.from(val as Uint8Array)
      );
      return;
    case 'datetime':
      request.input(
        name,
        sql.DateTime2,
        val === null ? null : val instanceof Date ? val : new Date(String(val))
      );
      return;
    case 'text':
    default: {
      const sqlType =
        param.maxLength && param.maxLength > 0 && param.maxLength <= 4000
          ? sql.NVarChar(param.maxLength)
          : sql.NVarChar(sql.MAX);
      request.input(name, sqlType, val === null ? null : String(val));
      return;
    }
  }
}

/**
 * Binds query parameters to a Tedious `sql.Request`.
 *
 * Exported for unit verification of typed and untyped NULL parameter binding.
 * Parameters whose 0-based index appears in `inlineNullIndices` were already emitted
 * as literal SQL `NULL` tokens by `translateQueryForMssql()` and are skipped so SQL Server
 * applies native untyped-NULL semantics across all column types (including VARBINARY(MAX)).
 */
export function bindParamsToMssqlRequest(
  request: sql.Request,
  params?: SqlParam[],
  inlineNullIndices?: number[]
): void {
  if (!params || params.length === 0) return;
  const skipNullSet = inlineNullIndices && inlineNullIndices.length > 0 ? new Set(inlineNullIndices) : null;

  for (let i = 0; i < params.length; i++) {
    if (skipNullSet?.has(i)) {
      continue;
    }
    const val = params[i];
    const name = `p${i + 1}`;

    if (isTypedSqlParam(val)) {
      bindTypedParam(request, name, val);
    } else if (val === undefined || val === null) {
      // Fallback when caller uses explicit named `@pN` instead of positional `?`
      request.input(name, sql.NVarChar(sql.MAX), null);
    } else if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
      request.input(name, sql.VarBinary(sql.MAX), Buffer.from(val));
    } else if (val instanceof Date) {
      // Application timestamp columns store ISO-8601 UTC strings
      request.input(name, sql.NVarChar(64), val.toISOString());
    } else if (typeof val === 'boolean') {
      request.input(name, sql.Bit, val ? 1 : 0);
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new Error(`Invalid non-finite numeric SQL parameter at index ${i}`);
      }
      if (Number.isInteger(val)) {
        if (val >= -2147483648 && val <= 2147483647) {
          request.input(name, sql.Int, val);
        } else {
          request.input(name, sql.BigInt, String(val));
        }
      } else {
        request.input(name, sql.Float, val);
      }
    } else {
      request.input(name, sql.NVarChar(sql.MAX), String(val));
    }
  }
}

function buildInsertIdentitySql(translatedSql: string): string {
  const clean = translatedSql.trim().replace(/;+$/, '');
  // If caller already uses `OUTPUT INSERTED.`, preserve their explicit identity projection
  if (/\bOUTPUT\s+INSERTED\./i.test(clean)) {
    return `${clean};`;
  }
  return `${clean}; SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS id;`;
}

function extractInsertId(recordset?: sql.IRecordSet<any>): number | null {
  if (!recordset || recordset.length === 0) return null;
  const first = recordset[0];
  if (!first || typeof first !== 'object') return null;
  const raw = first.id ?? first.ID ?? Object.values(first)[0];
  if (raw === undefined || raw === null) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function prepareMssqlQuery(
  querySql: string,
  params?: SqlParam[]
): { sql: string; inlineNullIndices: number[] } {
  const translated = translateQueryForMssql(querySql, params);
  if (params && translated.paramCount > 0 && params.length < translated.paramCount) {
    throw new Error(
      `SQL parameter count mismatch: query has ${translated.paramCount} positional placeholder(s), but only ${params.length} parameter(s) were provided.`
    );
  }
  return {
    sql: translated.sql,
    inlineNullIndices: translated.inlineNullIndices,
  };
}

export function splitGoBatches(script: string): string[] {
  return script
    .split(/^\s*GO\s*$/gim)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

class MssqlTransactionContext implements ITransactionContext {
  public readonly dialect = 'mssql' as const;
  private readonly tx: sql.Transaction;
  private savepointSeq = 0;

  constructor(tx: sql.Transaction) {
    this.tx = tx;
  }

  public async queryAll<T = Record<string, any>>(
    querySql: string,
    params?: SqlParam[]
  ): Promise<T[]> {
    const prepared = prepareMssqlQuery(querySql, params);
    const req = new sql.Request(this.tx);
    bindParamsToMssqlRequest(req, params, prepared.inlineNullIndices);
    const res = await req.query(prepared.sql);
    return (res.recordset || []) as T[];
  }

  public async queryOne<T = Record<string, any>>(
    querySql: string,
    params?: SqlParam[]
  ): Promise<T | undefined> {
    const rows = await this.queryAll<T>(querySql, params);
    return rows[0];
  }

  public async execute(querySql: string, params?: SqlParam[]): Promise<ExecuteResult> {
    const prepared = prepareMssqlQuery(querySql, params);
    const req = new sql.Request(this.tx);
    bindParamsToMssqlRequest(req, params, prepared.inlineNullIndices);
    const res = await req.query(prepared.sql);
    const rowsAffected = Array.isArray(res.rowsAffected)
      ? res.rowsAffected.reduce((a, b) => a + b, 0)
      : 0;
    return {
      rowsAffected,
      lastInsertId: extractInsertId(res.recordset),
    };
  }

  public async executeInsert(querySql: string, params?: SqlParam[]): Promise<number | null> {
    const prepared = prepareMssqlQuery(querySql, params);
    const req = new sql.Request(this.tx);
    bindParamsToMssqlRequest(req, params, prepared.inlineNullIndices);
    const res = await req.query(buildInsertIdentitySql(prepared.sql));
    return extractInsertId(res.recordset);
  }

  public async execBatch(batchSql: string): Promise<void> {
    const batches = splitGoBatches(batchSql);
    for (const batch of batches) {
      const req = new sql.Request(this.tx);
      await req.batch(batch);
    }
  }

  public async withTransaction<T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T> {
    const spName = `sp_inasset_${++this.savepointSeq}`;
    await new sql.Request(this.tx).batch(`SAVE TRANSACTION [${spName}];`);
    try {
      return await fn(this);
    } catch (err) {
      try {
        await new sql.Request(this.tx).batch(`ROLLBACK TRANSACTION [${spName}];`);
      } catch {
        // Ignore if outer transaction already aborted
      }
      throw err;
    }
  }

  /**
   * Executes a callback with `SET IDENTITY_INSERT [dbo].[table] ON` on this transaction
   * session and guarantees `SET IDENTITY_INSERT [dbo].[table] OFF` in `finally`.
   */
  public async withIdentityInsert<T>(tableName: string, fn: (tx: ITransactionContext) => Promise<T>): Promise<T> {
    const safeTable = assertSafeIdentifier(tableName, 'table name');
    await new sql.Request(this.tx).batch(`SET IDENTITY_INSERT [dbo].[${safeTable}] ON;`);
    try {
      return await fn(this);
    } finally {
      await new sql.Request(this.tx).batch(`SET IDENTITY_INSERT [dbo].[${safeTable}] OFF;`).catch(() => {});
    }
  }
}

export class SqlServerDatabaseProvider implements IDatabaseProvider {
  public readonly dialect = 'mssql' as const;
  public readonly name = 'Microsoft SQL Server (mssql)';
  private readonly config: MssqlConnectionConfig;
  private pool: sql.ConnectionPool | null = null;
  private connectingPromise: Promise<sql.ConnectionPool> | null = null;

  constructor(config: MssqlConnectionConfig) {
    this.config = config;
  }

  public getConfig(): MssqlConnectionConfig {
    return this.config;
  }

  public async connect(): Promise<sql.ConnectionPool> {
    if (this.pool && this.pool.connected) {
      return this.pool;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      // Dispose any disconnected stale pool before opening a fresh pool
      if (this.pool) {
        const stale = this.pool;
        this.pool = null;
        await stale.close().catch(() => {});
      }

      const pool = new sql.ConnectionPool(buildMssqlPoolConfig(this.config));
      pool.on('error', (err) => {
        console.error('[SqlServerDatabaseProvider] Connection pool error:', err?.message || 'Unknown pool error');
        if (!pool.connected && this.pool === pool) {
          this.pool = null;
        }
      });
      try {
        await pool.connect();
        this.pool = pool;
        return pool;
      } catch (err) {
        await pool.close().catch(() => {});
        throw err;
      }
    })();

    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  public async queryAll<T = Record<string, any>>(
    querySql: string,
    params?: SqlParam[]
  ): Promise<T[]> {
    const pool = await this.connect();
    const prepared = prepareMssqlQuery(querySql, params);
    const req = pool.request();
    bindParamsToMssqlRequest(req, params, prepared.inlineNullIndices);
    const res = await req.query(prepared.sql);
    return (res.recordset || []) as T[];
  }

  public async queryOne<T = Record<string, any>>(
    querySql: string,
    params?: SqlParam[]
  ): Promise<T | undefined> {
    const rows = await this.queryAll<T>(querySql, params);
    return rows[0];
  }

  public async execute(querySql: string, params?: SqlParam[]): Promise<ExecuteResult> {
    const pool = await this.connect();
    const prepared = prepareMssqlQuery(querySql, params);
    const req = pool.request();
    bindParamsToMssqlRequest(req, params, prepared.inlineNullIndices);
    const res = await req.query(prepared.sql);
    const rowsAffected = Array.isArray(res.rowsAffected)
      ? res.rowsAffected.reduce((a, b) => a + b, 0)
      : 0;
    return {
      rowsAffected,
      lastInsertId: extractInsertId(res.recordset),
    };
  }

  public async executeInsert(querySql: string, params?: SqlParam[]): Promise<number | null> {
    const pool = await this.connect();
    const prepared = prepareMssqlQuery(querySql, params);
    const req = pool.request();
    bindParamsToMssqlRequest(req, params, prepared.inlineNullIndices);
    const res = await req.query(buildInsertIdentitySql(prepared.sql));
    return extractInsertId(res.recordset);
  }

  public async execBatch(batchSql: string): Promise<void> {
    const pool = await this.connect();
    const batches = splitGoBatches(batchSql);
    for (const batch of batches) {
      await pool.request().batch(batch);
    }
  }

  public async withTransaction<T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T> {
    const pool = await this.connect();
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    const ctx = new MssqlTransactionContext(transaction);
    try {
      const result = await fn(ctx);
      await transaction.commit();
      return result;
    } catch (err) {
      try {
        await transaction.rollback();
      } catch {
        // Ignore double-rollback errors
      }
      throw err;
    }
  }

  /**
   * Executes explicit identity-preserving inserts inside a dedicated transaction and
   * automatically resets IDENTITY_INSERT OFF + reseeds the identity counter.
   */
  public async withIdentityInsert<T>(
    tableName: string,
    fn: (tx: ITransactionContext) => Promise<T>,
    reseedAfter = true
  ): Promise<T> {
    const safeTable = assertSafeIdentifier(tableName, 'table name');
    return this.withTransaction(async (tx) => {
      const mssqlTx = tx as MssqlTransactionContext;
      const result = await mssqlTx.withIdentityInsert(safeTable, fn);
      if (reseedAfter) {
        await mssqlTx.execBatch(
          `DECLARE @maxId BIGINT = ISNULL((SELECT MAX([id]) FROM [dbo].[${safeTable}]), 0);
           IF @maxId > 0 DBCC CHECKIDENT (N'[dbo].[${safeTable}]', RESEED, @maxId) WITH NO_INFOMSGS;`
        );
      }
      return result;
    });
  }

  public async reseedIdentity(tableName: string, seedValue?: number): Promise<void> {
    const safeTable = assertSafeIdentifier(tableName, 'table name');
    if (seedValue !== undefined) {
      const intSeed = Math.max(0, Math.floor(seedValue));
      await this.execBatch(
        `DBCC CHECKIDENT (N'[dbo].[${safeTable}]', RESEED, ${intSeed}) WITH NO_INFOMSGS;`
      );
      return;
    }
    await this.execBatch(
      `DECLARE @maxId BIGINT = ISNULL((SELECT MAX([id]) FROM [dbo].[${safeTable}]), 0);
       DBCC CHECKIDENT (N'[dbo].[${safeTable}]', RESEED, @maxId) WITH NO_INFOMSGS;`
    );
  }

  public async tableExists(tableName: string): Promise<boolean> {
    const row = await this.queryOne<{ cnt: number }>(
      "SELECT COUNT(1) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = ?",
      [tableName]
    );
    return Number(row?.cnt ?? 0) > 0;
  }

  public async columnExists(tableName: string, columnName: string): Promise<boolean> {
    const row = await this.queryOne<{ cnt: number }>(
      "SELECT COUNT(1) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = ? AND COLUMN_NAME = ?",
      [tableName, columnName]
    );
    return Number(row?.cnt ?? 0) > 0;
  }

  public async indexExists(tableName: string, indexName: string): Promise<boolean> {
    const row = await this.queryOne<{ cnt: number }>(
      `SELECT COUNT(1) AS cnt
       FROM sys.indexes i
       INNER JOIN sys.tables t ON i.object_id = t.object_id
       INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
       WHERE s.name = 'dbo' AND t.name = ? AND i.name = ?`,
      [tableName, indexName]
    );
    return Number(row?.cnt ?? 0) > 0;
  }

  public async listTables(): Promise<string[]> {
    const rows = await this.queryAll<{ TABLE_NAME: string }>(
      "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'dbo' AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME ASC"
    );
    return rows.map((r) => r.TABLE_NAME);
  }

  public async healthCheck(): Promise<DatabaseHealthInfo> {
    const started = Date.now();
    try {
      const info = await this.queryOne<{ ver: string; edition: string; db: string }>(
        "SELECT @@VERSION AS ver, CAST(SERVERPROPERTY('Edition') AS NVARCHAR(256)) AS edition, DB_NAME() AS db"
      );
      const tables = await this.listTables();
      const rawPool = (this.pool as any)?.pool;
      return {
        dialect: 'mssql',
        connected: true,
        version: (info?.ver || 'Microsoft SQL Server').split('\n')[0].trim(),
        edition: info?.edition || undefined,
        databaseName: info?.db || this.config.database,
        latencyMs: Date.now() - started,
        tableCount: tables.length,
        poolStats: rawPool
          ? {
              size: rawPool.size,
              available: rawPool.available,
              pending: rawPool.pending,
              borrowed: rawPool.borrowed,
            }
          : undefined,
      };
    } catch (err: any) {
      return {
        dialect: 'mssql',
        connected: false,
        version: 'Unknown',
        databaseName: this.config.database,
        latencyMs: Date.now() - started,
        tableCount: 0,
        error: err?.message || 'SQL Server health check failed',
      };
    }
  }

  public async close(): Promise<void> {
    if (this.pool) {
      try {
        await this.pool.close();
      } finally {
        this.pool = null;
      }
    }
  }
}

/**
 * Tests connectivity against a real SQL Server instance (connecting to master first so
 * we can inspect whether the target database already exists and whether the login can create it).
 */
export async function testMssqlConnection(
  cfg: MssqlConnectionConfig
): Promise<MssqlConnectionTestResult> {
  const started = Date.now();
  let masterPool: sql.ConnectionPool | null = null;
  let targetPool: sql.ConnectionPool | null = null;

  try {
    masterPool = new sql.ConnectionPool(buildMssqlPoolConfig(cfg, 'master'));
    await masterPool.connect();

    const serverInfo = await masterPool.request().query(`
      SELECT
        @@VERSION AS serverVersion,
        CAST(SERVERPROPERTY('Edition') AS NVARCHAR(256)) AS edition,
        ORIGINAL_LOGIN() AS currentLogin,
        CAST(HAS_PERMS_BY_NAME(NULL, NULL, 'CREATE ANY DATABASE') AS INT) AS canCreateDb,
        CAST(IS_SRVROLEMEMBER('sysadmin') AS INT) AS isSysadmin
    `);

    const row = serverInfo.recordset?.[0] || {};
    const dbCheck = await masterPool
      .request()
      .input('dbName', sql.NVarChar(128), cfg.database)
      .query('SELECT database_id FROM sys.databases WHERE name = @dbName');

    const databaseExists = (dbCheck.recordset?.length ?? 0) > 0;
    const canCreateDatabase = Boolean(row.canCreateDb || row.isSysadmin);
    let canCreateTables = canCreateDatabase;

    if (databaseExists) {
      targetPool = new sql.ConnectionPool(buildMssqlPoolConfig(cfg, cfg.database));
      await targetPool.connect();
      const permRes = await targetPool.request().query(`
        SELECT
          CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE') AS INT) AS canCreateTbl,
          CAST(IS_MEMBER('db_owner') AS INT) AS isDbOwner
      `);
      const pRow = permRes.recordset?.[0] || {};
      canCreateTables = Boolean(pRow.canCreateTbl || pRow.isDbOwner || row.isSysadmin);
    }

    return {
      success: true,
      latencyMs: Date.now() - started,
      serverVersion: String(row.serverVersion || 'Microsoft SQL Server').split('\n')[0].trim(),
      edition: row.edition ? String(row.edition) : undefined,
      currentLogin: row.currentLogin ? String(row.currentLogin) : undefined,
      databaseExists,
      canCreateDatabase,
      canCreateTables,
    };
  } catch (err: any) {
    // Some Azure SQL / restricted logins cannot access master; fall back to testing target DB directly
    try {
      targetPool = new sql.ConnectionPool(buildMssqlPoolConfig(cfg, cfg.database));
      await targetPool.connect();
      const directInfo = await targetPool.request().query(`
        SELECT
          @@VERSION AS serverVersion,
          CAST(SERVERPROPERTY('Edition') AS NVARCHAR(256)) AS edition,
          ORIGINAL_LOGIN() AS currentLogin,
          CAST(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE') AS INT) AS canCreateTbl,
          CAST(IS_MEMBER('db_owner') AS INT) AS isDbOwner
      `);
      const row = directInfo.recordset?.[0] || {};
      return {
        success: true,
        latencyMs: Date.now() - started,
        serverVersion: String(row.serverVersion || 'Microsoft SQL Server').split('\n')[0].trim(),
        edition: row.edition ? String(row.edition) : undefined,
        currentLogin: row.currentLogin ? String(row.currentLogin) : undefined,
        databaseExists: true,
        canCreateDatabase: false,
        canCreateTables: Boolean(row.canCreateTbl || row.isDbOwner),
      };
    } catch (directErr: any) {
      return {
        success: false,
        latencyMs: Date.now() - started,
        databaseExists: false,
        canCreateDatabase: false,
        canCreateTables: false,
        error: directErr?.message || err?.message || 'Unable to connect to SQL Server',
        errorCode: directErr?.code || err?.code,
      };
    }
  } finally {
    if (targetPool) {
      await targetPool.close().catch(() => {});
    }
    if (masterPool) {
      await masterPool.close().catch(() => {});
    }
  }
}

/**
 * Ensures the target SQL Server database exists when auto-create is enabled.
 */
export async function ensureMssqlDatabaseExists(cfg: MssqlConnectionConfig): Promise<{ created: boolean }> {
  const dbName = String(cfg.database || '').trim();
  if (!/^[A-Za-z0-9_$-]{1,128}$/.test(dbName)) {
    throw new Error(`Invalid SQL Server database name: "${cfg.database}"`);
  }
  const safeDb = dbName.replace(/\]/g, ']]');
  const masterPool = new sql.ConnectionPool(buildMssqlPoolConfig(cfg, 'master'));
  try {
    await masterPool.connect();
    const check = await masterPool
      .request()
      .input('dbName', sql.NVarChar(128), dbName)
      .query('SELECT database_id FROM sys.databases WHERE name = @dbName');
    if ((check.recordset?.length ?? 0) > 0) {
      return { created: false };
    }
    await masterPool.request().batch(`CREATE DATABASE [${safeDb}];`);
    return { created: true };
  } finally {
    await masterPool.close().catch(() => {});
  }
}
