/**
 * Lazy SQLite DatabaseSync Connection Manager
 *
 * Importing this module NEVER opens or creates a SQLite database file.
 * The native `node:sqlite` DatabaseSync handle is opened strictly on demand when
 * SQLite is selected as the active provider or when an explicitly authorized
 * SQLite-specific utility requires it.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH, ensureDataDirectories } from './paths.ts';

let cachedDb: DatabaseSync | null = null;
let cachedPath: string | null = null;

export function isSqliteConnectionOpen(): boolean {
  return cachedDb !== null;
}

export function getOpenedSqlitePath(): string | null {
  return cachedPath;
}

/**
 * Lazily opens (or returns the cached) SQLite DatabaseSync connection for `targetPath`
 * (defaults to `DB_PATH`), configuring foreign keys, WAL mode, and concurrency pragmas.
 */
export function getSqliteDatabaseSync(targetPath: string = DB_PATH): DatabaseSync {
  const resolved = path.resolve(targetPath);
  if (cachedDb && cachedPath === resolved) {
    return cachedDb;
  }

  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // Ignore close errors during path switch
    }
    cachedDb = null;
    cachedPath = null;
  }

  if (resolved === path.resolve(DB_PATH)) {
    ensureDataDirectories();
  } else {
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const handle = new DatabaseSync(resolved);
  handle.exec('PRAGMA foreign_keys = ON;');
  handle.exec('PRAGMA journal_mode = WAL;');
  handle.exec('PRAGMA busy_timeout = 5000;');
  handle.exec('PRAGMA synchronous = NORMAL;');
  handle.exec('PRAGMA temp_store = MEMORY;');
  handle.exec('PRAGMA cache_size = -16000;');
  handle.exec('PRAGMA wal_autocheckpoint = 1000;');

  cachedDb = handle;
  cachedPath = resolved;
  return handle;
}

/**
 * Cleanly closes the cached SQLite DatabaseSync connection (if open).
 */
export function closeSqliteDatabaseSync(): void {
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // Ignore close errors on shutdown
    }
    cachedDb = null;
    cachedPath = null;
  }
}
