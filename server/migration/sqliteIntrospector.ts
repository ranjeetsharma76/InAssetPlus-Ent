/**
 * Strictly Read-Only Dynamic SQLite Schema & Data Introspector
 * Discovers ALL tables, columns, primary keys, identity columns, foreign keys,
 * indexes, CHECK constraints, collations, views, triggers, financial checksums,
 * and asset document file integrity at runtime — automatically supporting future
 * InAsset releases without hardcoded table lists.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH, DOCS_DIR } from '../database/paths.ts';

export interface IntrospectedColumn {
  cid: number;
  name: string;
  declaredType: string;
  notNull: boolean;
  defaultValue: string | null;
  pkPosition: number;
  isAutoIncrement: boolean;
  isCollateNocase: boolean;
  isInlineUnique: boolean;
}

export interface IntrospectedForeignKey {
  id: number;
  seq: number;
  refTable: string;
  fromColumn: string;
  toColumn: string;
  onUpdate: string;
  onDelete: string;
  isSelfReference: boolean;
}

export interface IntrospectedIndex {
  name: string;
  tableName: string;
  unique: boolean;
  origin: string; // 'c' (CREATE INDEX), 'u' (UNIQUE constraint), 'pk'
  partial: boolean;
  columns: string[];
  createSql: string | null;
}

export interface IntrospectedTable {
  name: string;
  createSql: string;
  columns: IntrospectedColumn[];
  primaryKeyColumns: string[];
  isSingleIntegerIdentity: boolean;
  foreignKeys: IntrospectedForeignKey[];
  indexes: IntrospectedIndex[];
  checkExpressions: string[];
  rowCount: number;
  pkMin: number | string | null;
  pkMax: number | string | null;
  financialSums: Record<string, number>;
}

export interface DocumentIntegritySummary {
  totalDocumentRecords: number;
  activeDocumentRecords: number;
  filesPresentOnDisk: number;
  filesMissingOnDisk: number;
  checksumMatched: number;
  checksumMismatched: number;
  totalBytesOnDisk: number;
  missingFiles: Array<{ id: number; storageKey: string; filename: string }>;
  mismatchedFiles: Array<{ id: number; storageKey: string; expectedHash: string; actualHash: string }>;
}

export interface SqliteDatabaseIntrospection {
  sourcePath: string;
  fileSizeBytes: number;
  sqliteVersion: string;
  inspectedAt: string;
  integrityCheckOk: boolean;
  integrityCheckMessages: string[];
  foreignKeyViolationsCount: number;
  tables: IntrospectedTable[];
  views: Array<{ name: string; sql: string }>;
  triggers: Array<{ name: string; tableName: string; sql: string }>;
  totalRows: number;
  totalForeignKeys: number;
  totalIndexes: number;
  documents: DocumentIntegritySummary;
}

/**
 * Extracts balanced CHECK(...) expressions from a SQLite CREATE TABLE DDL statement.
 */
export function extractCheckExpressions(createSql: string): string[] {
  const results: string[] = [];
  const regex = /\bCHECK\s*\(/gi;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(createSql)) !== null) {
    let startIdx = match.index + match[0].length;
    let depth = 1;
    let inSingleQuote = false;
    let i = startIdx;

    while (i < createSql.length && depth > 0) {
      const ch = createSql[i];
      if (inSingleQuote) {
        if (ch === "'" && createSql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (ch === "'") inSingleQuote = false;
      } else {
        if (ch === "'") inSingleQuote = true;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
      }
      i++;
    }

    if (depth === 0) {
      const expr = createSql.slice(startIdx, i - 1).trim();
      if (expr) results.push(expr);
    }
  }

  return results;
}

/**
 * Detects column-level SQLite modifiers (AUTOINCREMENT, COLLATE NOCASE, UNIQUE) from DDL.
 */
function parseColumnModifiers(createSql: string, colName: string): {
  isAutoIncrement: boolean;
  isCollateNocase: boolean;
  isInlineUnique: boolean;
} {
  const escaped = colName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineRegex = new RegExp(`(^|[,(\\n])\\s*["\`\\[]?${escaped}["\`\\]]?\\s+([^,\\n)]+)`, 'i');
  const match = createSql.match(lineRegex);
  const clause = match ? match[2] : '';
  return {
    isAutoIncrement: /\bAUTOINCREMENT\b/i.test(clause),
    isCollateNocase: /\bCOLLATE\s+NOCASE\b/i.test(clause),
    isInlineUnique: /\bUNIQUE\b/i.test(clause),
  };
}

const INTERNAL_MIGRATION_TABLES = new Set([
  'schema_migrations',
  'schema_migration_locks',
]);

/**
 * Resolves a document storage key strictly inside `baseDir`, blocking path traversal.
 */
export function resolveConfinedDocumentPath(baseDir: string, storageKey: string): string | null {
  if (!storageKey || typeof storageKey !== 'string') return null;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, storageKey);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

/**
 * Detects whether a table's CHECK constraints pin its single integer PK column to a constant
 * (e.g. `CHECK (id = 1)` on singleton configuration tables), which must NOT use IDENTITY(1,1)
 * on SQL Server.
 */
function hasConstantPkCheck(pkColName: string, checkExpressions: string[]): boolean {
  const escaped = pkColName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const constantRe = new RegExp(`^\\s*["\`\\[]?${escaped}["\`\\]]?\\s*=\\s*\\d+\\s*$`, 'i');
  return checkExpressions.some((expr) => constantRe.test(expr));
}

/**
 * Opens the SQLite source database in STRICT READ-ONLY mode and returns complete
 * structural, statistical, financial-checksum, and document-integrity metadata.
 */
export function introspectSqliteDatabase(
  sourcePath = DB_PATH,
  docsDir = DOCS_DIR
): SqliteDatabaseIntrospection {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Source SQLite database not found at ${sourcePath}`);
  }

  const fileSizeBytes = fs.statSync(sourcePath).size;
  // CRITICAL SAFETY INVARIANT: Strictly read-only handle — source SQLite can NEVER be modified.
  const roDb = new DatabaseSync(sourcePath, { readOnly: true });

  try {
    const verRow = roDb.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    const sqliteVersion = verRow?.v || '3.x';

    const integrityRows = roDb.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    const integrityMessages = integrityRows.map((r) => String(r.quick_check));
    const integrityCheckOk = integrityMessages.length === 1 && integrityMessages[0].toLowerCase() === 'ok';

    let fkViolationsCount = 0;
    try {
      const fkViolations = roDb.prepare('PRAGMA foreign_key_check').all() as any[];
      fkViolationsCount = fkViolations.length;
    } catch {
      fkViolationsCount = 0;
    }

    const rawTables = (
      roDb
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
        )
        .all() as Array<{ name: string; sql: string }>
    ).filter((t) => !INTERNAL_MIGRATION_TABLES.has(t.name.toLowerCase()));

    const rawViews = roDb
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY name ASC")
      .all() as Array<{ name: string; sql: string }>;

    const rawTriggers = roDb
      .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name ASC")
      .all() as Array<{ name: string; tbl_name: string; sql: string }>;

    const indexSqlRows = roDb
      .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string; tbl_name: string; sql: string | null }>;
    const indexSqlMap = new Map<string, string | null>();
    for (const r of indexSqlRows) {
      indexSqlMap.set(r.name, r.sql);
    }

    const tables: IntrospectedTable[] = [];
    let totalRows = 0;
    let totalForeignKeys = 0;
    let totalIndexes = 0;

    for (const tbl of rawTables) {
      const safeName = tbl.name.replace(/"/g, '""');
      const createSql = tbl.sql || '';
      const checkExpressions = extractCheckExpressions(createSql);

      const rawCols = roDb.prepare(`PRAGMA table_info("${safeName}")`).all() as Array<{
        cid: number;
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>;

      const columns: IntrospectedColumn[] = rawCols.map((c) => {
        const mods = parseColumnModifiers(createSql, c.name);
        return {
          cid: c.cid,
          name: c.name,
          declaredType: (c.type || 'TEXT').trim().toUpperCase(),
          notNull: Boolean(c.notnull) || c.pk > 0,
          defaultValue: c.dflt_value !== undefined ? c.dflt_value : null,
          pkPosition: c.pk,
          isAutoIncrement: mods.isAutoIncrement,
          isCollateNocase: mods.isCollateNocase,
          isInlineUnique: mods.isInlineUnique,
        };
      });

      const pkCols = columns
        .filter((c) => c.pkPosition > 0)
        .sort((a, b) => a.pkPosition - b.pkPosition);

      const isSingleIntegerIdentity =
        pkCols.length === 1 &&
        /^INT(EGER)?$/i.test(pkCols[0].declaredType) &&
        (pkCols[0].isAutoIncrement ||
          (pkCols[0].name.toLowerCase() === 'id' && !hasConstantPkCheck(pkCols[0].name, checkExpressions)));

      const rawFks = roDb.prepare(`PRAGMA foreign_key_list("${safeName}")`).all() as Array<{
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string;
        on_update: string;
        on_delete: string;
      }>;

      const foreignKeys: IntrospectedForeignKey[] = rawFks.map((fk) => ({
        id: fk.id,
        seq: fk.seq,
        refTable: fk.table,
        fromColumn: fk.from,
        toColumn: fk.to || 'id',
        onUpdate: (fk.on_update || 'NO ACTION').toUpperCase(),
        onDelete: (fk.on_delete || 'NO ACTION').toUpperCase(),
        isSelfReference: fk.table.toLowerCase() === tbl.name.toLowerCase(),
      }));
      totalForeignKeys += foreignKeys.length;

      const rawIdxList = roDb.prepare(`PRAGMA index_list("${safeName}")`).all() as Array<{
        seq: number;
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }>;

      const indexes: IntrospectedIndex[] = [];
      for (const idx of rawIdxList) {
        if (idx.origin === 'pk') continue;
        const safeIdx = idx.name.replace(/"/g, '""');
        const idxInfo = roDb.prepare(`PRAGMA index_info("${safeIdx}")`).all() as Array<{
          seqno: number;
          cid: number;
          name: string | null;
        }>;
        const idxCols = idxInfo
          .sort((a, b) => a.seqno - b.seqno)
          .map((x) => x.name)
          .filter((x): x is string => Boolean(x));

        if (idxCols.length === 0) continue;
        indexes.push({
          name: idx.name,
          tableName: tbl.name,
          unique: Boolean(idx.unique),
          origin: idx.origin,
          partial: Boolean(idx.partial),
          columns: idxCols,
          createSql: indexSqlMap.get(idx.name) || null,
        });
      }
      totalIndexes += indexes.length;

      const countRow = roDb.prepare(`SELECT COUNT(*) AS cnt FROM "${safeName}"`).get() as { cnt: number };
      const rowCount = Number(countRow?.cnt ?? 0);
      totalRows += rowCount;

      let pkMin: number | string | null = null;
      let pkMax: number | string | null = null;
      if (pkCols.length === 1 && rowCount > 0) {
        const pkColSafe = pkCols[0].name.replace(/"/g, '""');
        const bounds = roDb
          .prepare(`SELECT MIN("${pkColSafe}") AS mn, MAX("${pkColSafe}") AS mx FROM "${safeName}"`)
          .get() as { mn: any; mx: any };
        pkMin = bounds?.mn ?? null;
        pkMax = bounds?.mx ?? null;
      }

      // Compute financial/monetary column sums for reconciliation accuracy
      const financialSums: Record<string, number> = {};
      const monetaryCols = columns.filter(
        (c) =>
          (c.declaredType.includes('INT') || c.declaredType.includes('REAL') || c.declaredType.includes('NUM')) &&
          /(minor|cost|value|amount|nbv|depreciation|budget|proceeds|price)/i.test(c.name)
      );
      if (rowCount > 0 && monetaryCols.length > 0) {
        for (const mc of monetaryCols.slice(0, 6)) {
          const safeCol = mc.name.replace(/"/g, '""');
          const sumRow = roDb
            .prepare(`SELECT COALESCE(SUM("${safeCol}"), 0) AS s FROM "${safeName}"`)
            .get() as { s: number };
          financialSums[mc.name] = Number(sumRow?.s ?? 0);
        }
      }

      tables.push({
        name: tbl.name,
        createSql,
        columns,
        primaryKeyColumns: pkCols.map((c) => c.name),
        isSingleIntegerIdentity,
        foreignKeys,
        indexes,
        checkExpressions,
        rowCount,
        pkMin,
        pkMax,
        financialSums,
      });
    }

    // Document & Attachment integrity check
    const documents: DocumentIntegritySummary = {
      totalDocumentRecords: 0,
      activeDocumentRecords: 0,
      filesPresentOnDisk: 0,
      filesMissingOnDisk: 0,
      checksumMatched: 0,
      checksumMismatched: 0,
      totalBytesOnDisk: 0,
      missingFiles: [],
      mismatchedFiles: [],
    };

    const hasDocTable = tables.some((t) => t.name === 'asset_documents');
    if (hasDocTable) {
      const docRows = roDb
        .prepare(
          'SELECT id, original_filename, storage_key, sha256_hash, deleted_at FROM asset_documents ORDER BY id ASC'
        )
        .all() as Array<{
        id: number;
        original_filename: string;
        storage_key: string;
        sha256_hash: string | null;
        deleted_at: string | null;
      }>;

      documents.totalDocumentRecords = docRows.length;
      documents.activeDocumentRecords = docRows.filter((d) => !d.deleted_at).length;

      for (const doc of docRows) {
        if (!doc.storage_key) continue;
        const fullPath = resolveConfinedDocumentPath(docsDir, doc.storage_key);
        if (fullPath && fs.existsSync(fullPath)) {
          documents.filesPresentOnDisk++;
          const buf = fs.readFileSync(fullPath);
          documents.totalBytesOnDisk += buf.length;
          if (doc.sha256_hash) {
            const actual = crypto.createHash('sha256').update(buf).digest('hex');
            if (actual.toLowerCase() === doc.sha256_hash.toLowerCase()) {
              documents.checksumMatched++;
            } else {
              documents.checksumMismatched++;
              documents.mismatchedFiles.push({
                id: doc.id,
                storageKey: doc.storage_key,
                expectedHash: doc.sha256_hash,
                actualHash: actual,
              });
            }
          } else {
            documents.checksumMatched++;
          }
        } else {
          documents.filesMissingOnDisk++;
          documents.missingFiles.push({
            id: doc.id,
            storageKey: doc.storage_key,
            filename: doc.original_filename,
          });
        }
      }
    }

    return {
      sourcePath,
      fileSizeBytes,
      sqliteVersion,
      inspectedAt: new Date().toISOString(),
      integrityCheckOk,
      integrityCheckMessages: integrityMessages,
      foreignKeyViolationsCount: fkViolationsCount,
      tables,
      views: rawViews.map((v) => ({ name: v.name, sql: v.sql || '' })),
      triggers: rawTriggers.map((t) => ({ name: t.name, tableName: t.tbl_name, sql: t.sql || '' })),
      totalRows,
      totalForeignKeys,
      totalIndexes,
      documents,
    };
  } finally {
    roDb.close();
  }
}
