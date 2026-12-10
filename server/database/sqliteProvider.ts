/**
 * SQLite Asynchronous Database Provider (node:sqlite)
 * Wraps Node 22 native DatabaseSync behind the provider-agnostic async IDatabaseProvider contract.
 *
 * Concurrency & Transaction Hardening:
 *  - Uses an asynchronous FIFO mutex paired with `AsyncLocalStorage` re-entrancy tracking so
 *    concurrent `withTransaction()` calls NEVER interleave or throw
 *    "cannot start a transaction within a transaction".
 *  - Supports nested transactions via SQLite `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
 *  - Prevents non-transactional queries from outside the active transaction context from leaking
 *    into an uncommitted transaction's rollback boundary.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { isTypedSqlParam } from './dialectSql.ts';
import {
  DatabaseHealthInfo,
  ExecuteResult,
  IDatabaseProvider,
  ITransactionContext,
  SqlParam,
} from './types.ts';

interface ActiveTxContext {
  ownerId: symbol;
  savepointDepth: number;
}

function normalizeSqliteParams(params?: SqlParam[]): any[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => {
    const raw = isTypedSqlParam(p) ? p.value : p;
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'boolean') return raw ? 1 : 0;
    if (raw instanceof Date) return raw.toISOString();
    return raw;
  });
}

class SqliteTransactionContext implements ITransactionContext {
  public readonly dialect = 'sqlite' as const;
  private readonly provider: SqliteDatabaseProvider;
  private readonly ownerId: symbol;

  constructor(provider: SqliteDatabaseProvider, ownerId: symbol) {
    this.provider = provider;
    this.ownerId = ownerId;
  }

  public async queryAll<T = Record<string, any>>(
    sql: string,
    params?: SqlParam[]
  ): Promise<T[]> {
    this.provider.assertActiveTransactionOwner(this.ownerId);
    return this.provider.runDirectQueryAll<T>(sql, params);
  }

  public async queryOne<T = Record<string, any>>(
    sql: string,
    params?: SqlParam[]
  ): Promise<T | undefined> {
    this.provider.assertActiveTransactionOwner(this.ownerId);
    return this.provider.runDirectQueryOne<T>(sql, params);
  }

  public async execute(sql: string, params?: SqlParam[]): Promise<ExecuteResult> {
    this.provider.assertActiveTransactionOwner(this.ownerId);
    return this.provider.runDirectExecute(sql, params);
  }

  public async executeInsert(sql: string, params?: SqlParam[]): Promise<number | null> {
    this.provider.assertActiveTransactionOwner(this.ownerId);
    const res = this.provider.runDirectExecute(sql, params);
    return res.lastInsertId !== undefined && res.lastInsertId !== null
      ? Number(res.lastInsertId)
      : null;
  }

  public async execBatch(sql: string): Promise<void> {
    this.provider.assertActiveTransactionOwner(this.ownerId);
    this.provider.runDirectExecBatch(sql);
  }

  public async withTransaction<T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T> {
    this.provider.assertActiveTransactionOwner(this.ownerId);
    return this.provider.runNestedSavepoint(this.ownerId, fn);
  }
}

export class SqliteDatabaseProvider implements IDatabaseProvider {
  public readonly dialect = 'sqlite' as const;
  public readonly name = 'SQLite (node:sqlite)';
  private readonly rawDb: DatabaseSync;
  private readonly databasePath: string;
  private readonly ownsConnection: boolean;

  // FIFO async mutex for serializing transactions & protecting non-tx calls from leaking into active tx
  private activeTxOwner: symbol | null = null;
  private mutexTail: Promise<void> = Promise.resolve();
  private readonly txStorage = new AsyncLocalStorage<ActiveTxContext>();
  private savepointSeq = 0;

  constructor(dbInstance: DatabaseSync, databasePath: string, ownsConnection = false) {
    this.rawDb = dbInstance;
    this.databasePath = databasePath;
    this.ownsConnection = ownsConnection;
  }

  public getRawConnection(): DatabaseSync {
    return this.rawDb;
  }

  /**
   * Acquires the exclusive async serialization lock when not already running inside
   * the current transaction's async context.
   */
  private async acquireMutex(): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.mutexTail;
    this.mutexTail = prev.then(() => gate);
    await prev;
    return release;
  }

  private isInsideCurrentActiveTransaction(): boolean {
    const ctx = this.txStorage.getStore();
    return Boolean(ctx && this.activeTxOwner && ctx.ownerId === this.activeTxOwner);
  }

  /** @internal */
  public assertActiveTransactionOwner(ownerId: symbol): void {
    if (this.activeTxOwner !== ownerId) {
      throw new Error('Attempted to use a SQLite transaction context after the transaction completed or rolled back.');
    }
  }

  /** @internal */
  public runDirectQueryAll<T = Record<string, any>>(sql: string, params?: SqlParam[]): T[] {
    const stmt = this.rawDb.prepare(sql);
    const rows = stmt.all(...normalizeSqliteParams(params));
    return rows as unknown as T[];
  }

  /** @internal */
  public runDirectQueryOne<T = Record<string, any>>(sql: string, params?: SqlParam[]): T | undefined {
    const stmt = this.rawDb.prepare(sql);
    const row = stmt.get(...normalizeSqliteParams(params));
    return row as unknown as T | undefined;
  }

  /** @internal */
  public runDirectExecute(sql: string, params?: SqlParam[]): ExecuteResult {
    const stmt = this.rawDb.prepare(sql);
    const result = stmt.run(...normalizeSqliteParams(params));
    return {
      rowsAffected: Number(result.changes ?? 0),
      lastInsertId:
        result.lastInsertRowid !== undefined && result.lastInsertRowid !== null
          ? Number(result.lastInsertRowid)
          : null,
    };
  }

  /** @internal */
  public runDirectExecBatch(sql: string): void {
    this.rawDb.exec(sql);
  }

  /** @internal */
  public async runNestedSavepoint<T>(
    ownerId: symbol,
    fn: (tx: ITransactionContext) => Promise<T>
  ): Promise<T> {
    this.assertActiveTransactionOwner(ownerId);
    const spName = `sp_inasset_${++this.savepointSeq}`;
    const nestedTx = new SqliteTransactionContext(this, ownerId);
    const currentCtx = this.txStorage.getStore();
    const nextCtx: ActiveTxContext = {
      ownerId,
      savepointDepth: (currentCtx?.savepointDepth ?? 0) + 1,
    };

    this.rawDb.exec(`SAVEPOINT ${spName}`);
    try {
      const result = await this.txStorage.run(nextCtx, () => fn(nestedTx));
      this.rawDb.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.rawDb.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.rawDb.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // Ignore if outer transaction was aborted
      }
      throw err;
    }
  }

  /**
   * Executes a single non-transactional operation cleanly serialized around any active
   * external transaction so queries never accidentally run inside another caller's transaction.
   */
  private async runWithBarrier<T>(op: () => T): Promise<T> {
    if (this.isInsideCurrentActiveTransaction()) {
      return op();
    }
    const release = await this.acquireMutex();
    try {
      return op();
    } finally {
      release();
    }
  }

  public async queryAll<T = Record<string, any>>(
    sql: string,
    params?: SqlParam[]
  ): Promise<T[]> {
    return this.runWithBarrier(() => this.runDirectQueryAll<T>(sql, params));
  }

  public async queryOne<T = Record<string, any>>(
    sql: string,
    params?: SqlParam[]
  ): Promise<T | undefined> {
    return this.runWithBarrier(() => this.runDirectQueryOne<T>(sql, params));
  }

  public async execute(sql: string, params?: SqlParam[]): Promise<ExecuteResult> {
    return this.runWithBarrier(() => this.runDirectExecute(sql, params));
  }

  public async executeInsert(sql: string, params?: SqlParam[]): Promise<number | null> {
    const res = await this.execute(sql, params);
    return res.lastInsertId !== undefined && res.lastInsertId !== null
      ? Number(res.lastInsertId)
      : null;
  }

  public async execBatch(sql: string): Promise<void> {
    await this.runWithBarrier(() => this.runDirectExecBatch(sql));
  }

  public async withTransaction<T>(fn: (tx: ITransactionContext) => Promise<T>): Promise<T> {
    // Re-entrant call from inside an active transaction -> use a SAVEPOINT (no deadlock)
    const currentCtx = this.txStorage.getStore();
    if (currentCtx && this.activeTxOwner === currentCtx.ownerId) {
      return this.runNestedSavepoint(currentCtx.ownerId, fn);
    }

    const release = await this.acquireMutex();
    const ownerId = Symbol('sqlite-tx');
    const txContext = new SqliteTransactionContext(this, ownerId);

    this.activeTxOwner = ownerId;
    let begun = false;
    try {
      this.rawDb.exec('BEGIN IMMEDIATE');
      begun = true;
      const result = await this.txStorage.run({ ownerId, savepointDepth: 0 }, () => fn(txContext));
      this.rawDb.exec('COMMIT');
      begun = false;
      return result;
    } catch (err) {
      if (begun) {
        try {
          this.rawDb.exec('ROLLBACK');
        } catch {
          // Already rolled back
        }
      }
      throw err;
    } finally {
      this.activeTxOwner = null;
      release();
    }
  }

  public async tableExists(tableName: string): Promise<boolean> {
    const row = await this.queryOne<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      [tableName]
    );
    return Boolean(row);
  }

  public async columnExists(tableName: string, columnName: string): Promise<boolean> {
    const safeName = tableName.replace(/"/g, '""');
    const cols = await this.queryAll<{ name: string }>(`PRAGMA table_info("${safeName}")`);
    return cols.some((c) => c.name.toLowerCase() === columnName.toLowerCase());
  }

  public async indexExists(tableName: string, indexName: string): Promise<boolean> {
    const row = await this.queryOne<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name = ?",
      [tableName, indexName]
    );
    return Boolean(row);
  }

  public async listTables(): Promise<string[]> {
    const rows = await this.queryAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
    );
    return rows.map((r) => r.name);
  }

  public async healthCheck(): Promise<DatabaseHealthInfo> {
    const started = Date.now();
    try {
      const ver = await this.queryOne<{ v: string }>('SELECT sqlite_version() AS v');
      const tables = await this.listTables();
      return {
        dialect: 'sqlite',
        connected: true,
        version: `SQLite ${ver?.v || '3.x'}`,
        edition: 'Embedded WAL',
        databaseName: this.databasePath,
        latencyMs: Date.now() - started,
        tableCount: tables.length,
      };
    } catch (err: any) {
      return {
        dialect: 'sqlite',
        connected: false,
        version: 'Unknown',
        databaseName: this.databasePath,
        latencyMs: Date.now() - started,
        tableCount: 0,
        error: err?.message || 'SQLite health check failed',
      };
    }
  }

  public async close(): Promise<void> {
    if (this.ownsConnection) {
      const release = await this.acquireMutex();
      try {
        this.rawDb.close();
      } finally {
        release();
      }
    }
  }
}
