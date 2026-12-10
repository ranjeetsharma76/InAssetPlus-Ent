/**
 * Provider-Neutral SQL Dialect Helpers & Lexical Query Translator
 *
 * Design principles:
 *  - Prefer explicit provider-specific query helpers (pagination, upserts, string aggregation,
 *    concatenation, collations, date math, scalar min/max) over global regex SQL rewriting.
 *  - Where positional `?` parameters or trailing `LIMIT/OFFSET` must be translated for SQL Server,
 *    use a real lexical SQL tokenizer that respects quotes, comments, and parenthesis depth.
 */

import { DatabaseDialect, RawSqlParam, SqlParam, SqlParamTypeHint, TypedSqlParam } from './types.ts';

// ---------------------------------------------------------------------------
// 1. Typed SQL Parameter Constructors (Eliminates SQL Server Untyped NULL Bugs)
// ---------------------------------------------------------------------------

export function isTypedSqlParam(value: unknown): value is TypedSqlParam {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as TypedSqlParam).__typedSqlParam === true &&
      typeof (value as TypedSqlParam).type === 'string'
  );
}

function makeTypedParam(
  type: SqlParamTypeHint,
  value: RawSqlParam,
  extra?: { maxLength?: number; precision?: number; scale?: number }
): TypedSqlParam {
  return {
    __typedSqlParam: true,
    type,
    value,
    ...extra,
  };
}

export const sqlParam = {
  text: (value: string | null | undefined, maxLength?: number): TypedSqlParam =>
    makeTypedParam('text', value, maxLength !== undefined ? { maxLength } : undefined),
  int: (value: number | null | undefined): TypedSqlParam => makeTypedParam('int', value),
  bigint: (value: number | string | null | undefined): TypedSqlParam =>
    makeTypedParam('bigint', value),
  float: (value: number | null | undefined): TypedSqlParam => makeTypedParam('float', value),
  decimal: (
    value: number | string | null | undefined,
    precision = 18,
    scale = 4
  ): TypedSqlParam => makeTypedParam('decimal', value, { precision, scale }),
  bit: (value: boolean | number | null | undefined): TypedSqlParam =>
    makeTypedParam('bit', value),
  binary: (value: Buffer | Uint8Array | null | undefined): TypedSqlParam =>
    makeTypedParam('binary', value),
  datetime: (value: Date | string | null | undefined): TypedSqlParam =>
    makeTypedParam('datetime', value),
};

// ---------------------------------------------------------------------------
// 2. Identifier Safety & Quoting
// ---------------------------------------------------------------------------

const SAFE_SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function assertSafeIdentifier(name: string, label = 'identifier'): string {
  const trimmed = String(name || '').trim();
  if (!SAFE_SQL_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`Unsafe SQL ${label}: "${name}"`);
  }
  return trimmed;
}

export function quoteIdentifier(name: string, dialect: DatabaseDialect): string {
  if (dialect === 'mssql') {
    return `[${name.replace(/\]/g, ']]')}]`;
  }
  return `"${name.replace(/"/g, '""')}"`;
}

export function qualifyTable(tableName: string, dialect: DatabaseDialect): string {
  const quoted = quoteIdentifier(assertSafeIdentifier(tableName, 'table name'), dialect);
  return dialect === 'mssql' ? `[dbo].${quoted}` : quoted;
}

// ---------------------------------------------------------------------------
// 3. Lightweight Lexical SQL Tokenizer (Depth-, Quote-, and Comment-Aware)
// ---------------------------------------------------------------------------

export interface SqlToken {
  type: 'word' | 'number' | 'param' | 'symbol' | 'lparen' | 'rparen' | 'comma' | 'semicolon';
  value: string;
  upper: string;
  start: number;
  end: number;
  depth: number;
}

/**
 * Tokenizes SQL while properly skipping single-quoted strings, double-quoted identifiers,
 * bracketed identifiers `[...]`, `--` line comments, and `/* ... *\/` block comments,
 * and recording exact parenthesis nesting depth at each token.
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let depth = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Single-quoted string literal (including N'...')
    if ((ch === 'N' || ch === 'n') && next === "'") {
      i += 2;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
        } else if (sql[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    // Bracketed identifier [name]
    if (ch === '[') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ']' && sql[i + 1] === ']') {
          i += 2;
        } else if (sql[i] === ']') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(', upper: '(', start: i, end: i + 1, depth });
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      tokens.push({ type: 'rparen', value: ')', upper: ')', start: i, end: i + 1, depth });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ',', upper: ',', start: i, end: i + 1, depth });
      i++;
      continue;
    }
    if (ch === ';') {
      tokens.push({ type: 'semicolon', value: ';', upper: ';', start: i, end: i + 1, depth });
      i++;
      continue;
    }

    // Named SQL Server parameter (@p1, @name)
    if (ch === '@' && next && /[A-Za-z_0-9]/.test(next)) {
      const start = i;
      i++;
      while (i < sql.length && /[A-Za-z_0-9]/.test(sql[i])) i++;
      const val = sql.slice(start, i);
      tokens.push({ type: 'param', value: val, upper: val.toUpperCase(), start, end: i, depth });
      continue;
    }

    // Positional parameter (?)
    if (ch === '?') {
      tokens.push({ type: 'param', value: '?', upper: '?', start: i, end: i + 1, depth });
      i++;
      continue;
    }

    // Integer / numeric literal
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[0-9.]/.test(sql[i])) i++;
      const val = sql.slice(start, i);
      tokens.push({ type: 'number', value: val, upper: val, start, end: i, depth });
      continue;
    }

    // Word / keyword / unquoted identifier
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      const val = sql.slice(start, i);
      tokens.push({ type: 'word', value: val, upper: val.toUpperCase(), start, end: i, depth });
      continue;
    }

    tokens.push({ type: 'symbol', value: ch, upper: ch, start: i, end: i + 1, depth });
    i++;
  }

  return tokens;
}

/**
 * Accurately determines whether a SQL statement contains a TOP-LEVEL (depth 0)
 * `ORDER BY` clause on the outermost query (ignoring subqueries, CTEs,
 * `OVER (ORDER BY ...)`, `WITHIN GROUP (ORDER BY ...)`, comments, and string literals).
 */
export function hasTopLevelOrderBy(sql: string): boolean {
  const tokens = tokenizeSql(sql);
  // Check after the last top-level set operator (UNION / INTERSECT / EXCEPT) if present
  let searchStart = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (
      t.depth === 0 &&
      t.type === 'word' &&
      (t.upper === 'UNION' || t.upper === 'INTERSECT' || t.upper === 'EXCEPT')
    ) {
      searchStart = i + 1;
    }
  }

  for (let i = searchStart; i < tokens.length - 1; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (t.depth === 0 && next.depth === 0 && t.type === 'word' && next.type === 'word') {
      if (t.upper === 'ORDER' && next.upper === 'BY') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detects whether the outermost top-level SELECT clause includes `SELECT DISTINCT`.
 */
function findOutermostSelectDistinct(
  sql: string
): { selectEndIndex: number; distinctEndIndex: number | null; isSetQuery: boolean } | null {
  const tokens = tokenizeSql(sql);
  let selectIdx = -1;
  let isSetQuery = false;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.depth !== 0 || t.type !== 'word') continue;
    if (t.upper === 'UNION' || t.upper === 'INTERSECT' || t.upper === 'EXCEPT') {
      isSetQuery = true;
    }
    if (t.upper === 'SELECT' && selectIdx === -1) {
      selectIdx = i;
    }
  }

  if (selectIdx === -1) return null;
  const selectTok = tokens[selectIdx];
  const nextTok = tokens[selectIdx + 1];
  const isDistinct =
    Boolean(nextTok && nextTok.depth === 0 && nextTok.type === 'word' && nextTok.upper === 'DISTINCT');

  return {
    selectEndIndex: selectTok.end,
    distinctEndIndex: isDistinct ? nextTok.end : null,
    isSetQuery,
  };
}

// ---------------------------------------------------------------------------
// 4. Positional Parameter & LIMIT/OFFSET Translation for SQL Server
// ---------------------------------------------------------------------------

export interface MssqlParamBindingPlan {
  sql: string;
  paramCount: number;
  /**
   * 0-based indices into the caller's `params` array that were substituted with
   * literal SQL `NULL` (untyped JS `null`/`undefined`) and therefore must NOT be
   * bound as `@pN` parameters on the Tedious request.
   */
  inlineNullIndices: number[];
}

/**
 * Safely rewrites SQLite-style `?` parameter placeholders to SQL Server `@p1, @p2, ...`
 * while skipping single-quoted string literals, double-quoted identifiers, bracketed
 * identifiers, and SQL comments.
 *
 * When `params` is supplied, untyped `null`/`undefined` values (i.e. NOT wrapped in
 * `sqlParam.*`) are emitted as the literal SQL keyword `NULL` rather than forcing
 * `@pN NVARCHAR = NULL`, preventing SQL Server Error 257 (nvarchar -> varbinary(max))
 * and Error 8114 implicit-conversion failures across all column data types.
 */
export function rewritePositionalParamsForMssql(
  sql: string,
  params?: SqlParam[]
): MssqlParamBindingPlan {
  let out = '';
  let paramIndex = 0;
  const inlineNullIndices: number[] = [];
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBracketIdent = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += "'";
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (inDoubleQuote) {
      out += ch;
      if (ch === '"' && next === '"') {
        out += '"';
        i++;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }
    if (inBracketIdent) {
      out += ch;
      if (ch === ']' && next === ']') {
        out += ']';
        i++;
      } else if (ch === ']') {
        inBracketIdent = false;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += '--';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i++;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      out += ch;
      continue;
    }
    if (ch === '[') {
      inBracketIdent = true;
      out += ch;
      continue;
    }

    if (ch === '?') {
      const zeroIdx = paramIndex;
      paramIndex++;
      if (params && zeroIdx < params.length) {
        const val = params[zeroIdx];
        if (!isTypedSqlParam(val) && (val === null || val === undefined)) {
          inlineNullIndices.push(zeroIdx);
          out += 'NULL';
          continue;
        }
      }
      out += `@p${paramIndex}`;
    } else {
      out += ch;
    }
  }

  return { sql: out, paramCount: paramIndex, inlineNullIndices };
}

/**
 * Token-aware translation of a top-level trailing SQLite `LIMIT ... [OFFSET ...]`
 * (or comma form `LIMIT offset, count`) into valid Microsoft SQL Server syntax.
 *
 * Fixes all known SQL Server edge cases:
 *  - Uses `hasTopLevelOrderBy()` (depth-0 tokens only) instead of naive `/ORDER BY/` regex.
 *  - Translates `LIMIT 0` to `TOP (0)` because SQL Server rejects `FETCH NEXT 0 ROWS ONLY` (Error 10744).
 *  - Handles `SELECT DISTINCT ... LIMIT N` without invalid `ORDER BY (SELECT NULL)` (Error 145).
 *  - Ignores `LIMIT` inside comments, string literals, or subqueries unless top-level.
 */
export function rewriteLimitOffsetForMssql(sql: string): string {
  const tokens = tokenizeSql(sql);
  if (tokens.length === 0) return sql;

  // Strip trailing top-level semicolons from token scan window
  let endTokenIdx = tokens.length - 1;
  while (endTokenIdx >= 0 && tokens[endTokenIdx].type === 'semicolon' && tokens[endTokenIdx].depth === 0) {
    endTokenIdx--;
  }
  if (endTokenIdx < 1) return sql;

  // Locate the last top-level `LIMIT` token near the tail of the query
  let limitIdx = -1;
  for (let i = endTokenIdx; i >= 0; i--) {
    const t = tokens[i];
    if (t.depth === 0 && t.type === 'word' && t.upper === 'LIMIT') {
      limitIdx = i;
      break;
    }
    // Stop scanning backwards once we hit major top-level clause boundaries
    if (
      t.depth === 0 &&
      t.type === 'word' &&
      (t.upper === 'SELECT' || t.upper === 'FROM' || t.upper === 'WHERE' || t.upper === 'GROUP')
    ) {
      break;
    }
  }

  if (limitIdx === -1) return sql;

  const tail = tokens.slice(limitIdx, endTokenIdx + 1);
  let limitToken: string | null = null;
  let offsetToken: string | null = null;

  const isLimitArg = (tok: SqlToken | undefined): boolean =>
    Boolean(tok && tok.depth === 0 && (tok.type === 'number' || tok.type === 'param'));

  // Form A: LIMIT <lim> OFFSET <off>
  if (
    tail.length === 4 &&
    isLimitArg(tail[1]) &&
    tail[2].depth === 0 &&
    tail[2].type === 'word' &&
    tail[2].upper === 'OFFSET' &&
    isLimitArg(tail[3])
  ) {
    limitToken = tail[1].value;
    offsetToken = tail[3].value;
  }
  // Form B: LIMIT <off>, <lim> (SQLite / MySQL comma syntax)
  else if (
    tail.length === 4 &&
    isLimitArg(tail[1]) &&
    tail[2].depth === 0 &&
    tail[2].type === 'comma' &&
    isLimitArg(tail[3])
  ) {
    offsetToken = tail[1].value;
    limitToken = tail[3].value;
  }
  // Form C: LIMIT <lim>
  else if (tail.length === 2 && isLimitArg(tail[1])) {
    limitToken = tail[1].value;
    offsetToken = null;
  } else {
    // Non-standard trailing expression — do not corrupt query
    return sql;
  }

  const body = sql.slice(0, tokens[limitIdx].start).trim();
  const hasOrderBy = hasTopLevelOrderBy(body);
  const selectInfo = findOutermostSelectDistinct(body);
  const isZeroLimit = limitToken === '0';
  const isZeroOrNoOffset = offsetToken === null || offsetToken === '0';

  // Case 1: LIMIT 0 — SQL Server forbids `FETCH NEXT 0 ROWS ONLY` (Error 10744).
  // Use `TOP (0)` on simple SELECT queries, or `TOP (0)` wrapper for set queries.
  if (isZeroLimit) {
    if (selectInfo && !selectInfo.isSetQuery) {
      const insertPos = selectInfo.distinctEndIndex ?? selectInfo.selectEndIndex;
      return `${body.slice(0, insertPos)} TOP (0)${body.slice(insertPos)}`;
    }
    return `SELECT TOP (0) * FROM (${body}) AS [_inasset_empty_page]`;
  }

  // Case 2: SELECT DISTINCT without top-level ORDER BY and offset = 0.
  // SQL Server rejects `SELECT DISTINCT ... ORDER BY (SELECT NULL)` (Error 145).
  // `SELECT DISTINCT TOP (<limit>) ...` is valid across all SQL Server editions.
  if (selectInfo && selectInfo.distinctEndIndex !== null && !hasOrderBy && !selectInfo.isSetQuery) {
    if (isZeroOrNoOffset) {
      const insertPos = selectInfo.distinctEndIndex;
      return `${body.slice(0, insertPos)} TOP (${limitToken})${body.slice(insertPos)}`;
    }
    throw new Error(
      'SQL Server requires an explicit top-level ORDER BY clause when paginating a SELECT DISTINCT query with a non-zero OFFSET.'
    );
  }

  const effectiveOffset = offsetToken ?? '0';
  const orderClause = hasOrderBy ? '' : ' ORDER BY (SELECT NULL)';
  return `${body}${orderClause} OFFSET ${effectiveOffset} ROWS FETCH NEXT ${limitToken} ROWS ONLY`;
}

/**
 * Full query translation pipeline for SQL Server execution.
 */
export function translateQueryForMssql(
  sql: string,
  params?: SqlParam[]
): MssqlParamBindingPlan {
  const plan = rewritePositionalParamsForMssql(sql, params);
  const withPaging = rewriteLimitOffsetForMssql(plan.sql);
  return {
    sql: withPaging,
    paramCount: plan.paramCount,
    inlineNullIndices: plan.inlineNullIndices,
  };
}

// ---------------------------------------------------------------------------
// 5. Explicit Provider-Native SQL Helpers (No Fragile Global Regex Rewriting)
// ---------------------------------------------------------------------------

/**
 * Builds a dialect-native pagination suffix.
 * Callers MUST include a top-level ORDER BY clause before calling this helper.
 */
export function buildPaginationClause(
  dialect: DatabaseDialect,
  limitPlaceholder: string,
  offsetPlaceholder?: string
): string {
  if (dialect === 'mssql') {
    const off = offsetPlaceholder ?? '0';
    return `OFFSET ${off} ROWS FETCH NEXT ${limitPlaceholder} ROWS ONLY`;
  }
  return offsetPlaceholder
    ? `LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`
    : `LIMIT ${limitPlaceholder}`;
}

/**
 * Explicit pagination helper returning both the dialect-correct SQL and exact
 * parameter array in the right order for the target provider.
 */
export function paginateQuery(
  dialect: DatabaseDialect,
  baseSelectSql: string,
  options: {
    orderBy: string;
    limit: number;
    offset?: number;
    existingParams?: SqlParam[];
  }
): { sql: string; params: SqlParam[] } {
  const limit = Math.max(0, Math.floor(options.limit));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const baseParams = [...(options.existingParams || [])];
  const cleanSql = baseSelectSql.trim().replace(/;+$/, '');
  const orderBy = options.orderBy.trim();

  if (!orderBy) {
    throw new Error('paginateQuery requires an explicit orderBy expression for deterministic SQL Server pagination.');
  }

  if (dialect === 'mssql') {
    if (limit === 0) {
      return {
        sql: `SELECT TOP (0) * FROM (${cleanSql}) AS [_paged_empty]`,
        params: baseParams,
      };
    }
    return {
      sql: `${cleanSql} ORDER BY ${orderBy} OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      params: [...baseParams, sqlParam.int(offset), sqlParam.int(limit)],
    };
  }

  return {
    sql: `${cleanSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    params: [...baseParams, limit, offset],
  };
}

export interface UpsertSpec {
  table: string;
  columns: string[];
  conflictColumns: string[];
  /**
   * Columns to update when a conflict matches. Defaults to all non-conflict columns.
   * Ignored when `ignoreOnConflict: true`.
   */
  updateColumns?: string[];
  /**
   * When true, acts like `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING` on SQLite
   * and `MERGE ... WHEN NOT MATCHED THEN INSERT` on SQL Server.
   */
  ignoreOnConflict?: boolean;
}

/**
 * Generates an explicit, concurrency-safe, fully parameterized UPSERT statement for
 * either SQLite (`INSERT ... ON CONFLICT DO UPDATE/NOTHING`) or Microsoft SQL Server
 * (`MERGE [dbo].[table] WITH (HOLDLOCK) ...;`).
 *
 * Parameter ordering matches `spec.columns` 1:1 on BOTH dialects.
 */
export function buildUpsertSql(
  dialect: DatabaseDialect,
  spec: UpsertSpec
): {
  sql: string;
  parameterColumns: string[];
  buildParams: (row: Record<string, SqlParam>) => SqlParam[];
} {
  const tableName = assertSafeIdentifier(spec.table, 'table name');
  if (!spec.columns.length) {
    throw new Error(`buildUpsertSql(${tableName}): columns must not be empty.`);
  }
  if (!spec.conflictColumns.length) {
    throw new Error(`buildUpsertSql(${tableName}): conflictColumns must not be empty.`);
  }

  const cols = spec.columns.map((c) => assertSafeIdentifier(c, 'column name'));
  const conflictCols = spec.conflictColumns.map((c) => assertSafeIdentifier(c, 'conflict column'));
  const conflictSet = new Set(conflictCols.map((c) => c.toLowerCase()));
  const colSet = new Set(cols.map((c) => c.toLowerCase()));

  for (const cc of conflictCols) {
    if (!colSet.has(cc.toLowerCase())) {
      throw new Error(`buildUpsertSql(${tableName}): conflict column "${cc}" must be included in columns.`);
    }
  }

  const updateCols = (
    spec.updateColumns ?? cols.filter((c) => !conflictSet.has(c.toLowerCase()))
  ).map((c) => assertSafeIdentifier(c, 'update column'));

  const buildParams = (row: Record<string, SqlParam>): SqlParam[] =>
    cols.map((c) => (Object.prototype.hasOwnProperty.call(row, c) ? row[c] : null));

  if (dialect === 'sqlite') {
    const qTable = quoteIdentifier(tableName, 'sqlite');
    const colList = cols.map((c) => quoteIdentifier(c, 'sqlite')).join(', ');
    const placeholders = cols.map(() => '?').join(', ');
    const conflictList = conflictCols.map((c) => quoteIdentifier(c, 'sqlite')).join(', ');

    if (spec.ignoreOnConflict || updateCols.length === 0) {
      return {
        sql: `INSERT INTO ${qTable} (${colList}) VALUES (${placeholders}) ON CONFLICT(${conflictList}) DO NOTHING`,
        parameterColumns: [...cols],
        buildParams,
      };
    }

    const setList = updateCols
      .map((c) => {
        const qc = quoteIdentifier(c, 'sqlite');
        return `${qc} = excluded.${qc}`;
      })
      .join(', ');

    return {
      sql: `INSERT INTO ${qTable} (${colList}) VALUES (${placeholders}) ON CONFLICT(${conflictList}) DO UPDATE SET ${setList}`,
      parameterColumns: [...cols],
      buildParams,
    };
  }

  // Microsoft SQL Server: atomic MERGE WITH (HOLDLOCK) with mandatory trailing semicolon
  const qTable = qualifyTable(tableName, 'mssql');
  const sourceSelect = cols.map((c) => `? AS ${quoteIdentifier(c, 'mssql')}`).join(', ');
  const onClause = conflictCols
    .map((c) => {
      const qc = quoteIdentifier(c, 'mssql');
      return `[target].${qc} = [source].${qc}`;
    })
    .join(' AND ');
  const insertCols = cols.map((c) => quoteIdentifier(c, 'mssql')).join(', ');
  const insertVals = cols.map((c) => `[source].${quoteIdentifier(c, 'mssql')}`).join(', ');

  const matchedClause =
    !spec.ignoreOnConflict && updateCols.length > 0
      ? ` WHEN MATCHED THEN UPDATE SET ${updateCols
          .map((c) => {
            const qc = quoteIdentifier(c, 'mssql');
            return `[target].${qc} = [source].${qc}`;
          })
          .join(', ')}`
      : '';

  const sql =
    `MERGE ${qTable} WITH (HOLDLOCK) AS [target]` +
    ` USING (SELECT ${sourceSelect}) AS [source]` +
    ` ON (${onClause})` +
    matchedClause +
    ` WHEN NOT MATCHED THEN INSERT (${insertCols}) VALUES (${insertVals});`;

  return {
    sql,
    parameterColumns: [...cols],
    buildParams,
  };
}

/**
 * Explicit case-insensitive collation clause for DDL or queries.
 */
export function caseInsensitiveCollation(dialect: DatabaseDialect): string {
  return dialect === 'mssql' ? 'COLLATE SQL_Latin1_General_CP1_CI_AS' : 'COLLATE NOCASE';
}

/**
 * Provider-neutral case-insensitive equality predicate.
 */
export function caseInsensitiveEquals(
  dialect: DatabaseDialect,
  columnExpr: string,
  placeholder = '?'
): string {
  return dialect === 'mssql'
    ? `(${columnExpr} ${caseInsensitiveCollation('mssql')} = ${placeholder})`
    : `(${columnExpr} = ${placeholder} COLLATE NOCASE)`;
}

/**
 * Provider-neutral case-insensitive LIKE predicate.
 */
export function caseInsensitiveLike(
  dialect: DatabaseDialect,
  columnExpr: string,
  placeholder = '?'
): string {
  return dialect === 'mssql'
    ? `(LOWER(${columnExpr}) LIKE LOWER(${placeholder}))`
    : `(LOWER(${columnExpr}) LIKE LOWER(${placeholder}))`;
}

/**
 * Provider-neutral grouped string aggregation (`GROUP_CONCAT` on SQLite, `STRING_AGG` on SQL Server 2017+).
 */
export function stringAgg(
  dialect: DatabaseDialect,
  expr: string,
  separator = ',',
  orderByExpr?: string
): string {
  const escapedSep = separator.replace(/'/g, "''");
  if (dialect === 'mssql') {
    const base = `STRING_AGG(CAST(${expr} AS NVARCHAR(MAX)), N'${escapedSep}')`;
    return orderByExpr ? `${base} WITHIN GROUP (ORDER BY ${orderByExpr})` : base;
  }
  return orderByExpr
    ? `GROUP_CONCAT(${expr}, '${escapedSep}' ORDER BY ${orderByExpr})`
    : `GROUP_CONCAT(${expr}, '${escapedSep}')`;
}

/**
 * Provider-neutral NULL-safe string concatenation (`||` on SQLite, `CONCAT()` on SQL Server).
 */
export function concatStrings(dialect: DatabaseDialect, ...expressions: string[]): string {
  if (expressions.length === 0) return dialect === 'mssql' ? "N''" : "''";
  if (expressions.length === 1) return expressions[0];
  if (dialect === 'mssql') {
    return `CONCAT(${expressions.join(', ')})`;
  }
  return `(${expressions.map((e) => `COALESCE(CAST(${e} AS TEXT), '')`).join(' || ')})`;
}

/**
 * Provider-neutral UTC timestamp ISO-8601 expression.
 */
export function utcNowIso(dialect: DatabaseDialect): string {
  return dialect === 'mssql'
    ? "CONVERT(NVARCHAR(30), SYSUTCDATETIME(), 127) + N'Z'"
    : "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
}

/**
 * Provider-neutral UTC date (`YYYY-MM-DD`) expression.
 */
export function utcTodayIso(dialect: DatabaseDialect): string {
  return dialect === 'mssql'
    ? 'CONVERT(NVARCHAR(10), SYSUTCDATETIME(), 23)'
    : "date('now')";
}

/**
 * Provider-neutral date addition in days returning ISO `YYYY-MM-DD`.
 */
export function dateAddDays(
  dialect: DatabaseDialect,
  dateExpr: string,
  daysExpr: string | number
): string {
  if (dialect === 'mssql') {
    return `CONVERT(NVARCHAR(10), DATEADD(DAY, ${daysExpr}, TRY_CONVERT(DATE, ${dateExpr})), 23)`;
  }
  const modifier =
    typeof daysExpr === 'number'
      ? `'${daysExpr >= 0 ? '+' : ''}${daysExpr} days'`
      : `(${daysExpr} || ' days')`;
  return `date(${dateExpr}, ${modifier})`;
}

/**
 * Provider-neutral integer day difference (`endExpr - startExpr`).
 */
export function dateDiffDays(
  dialect: DatabaseDialect,
  startExpr: string,
  endExpr: string
): string {
  if (dialect === 'mssql') {
    return `DATEDIFF(DAY, TRY_CONVERT(DATE, ${startExpr}), TRY_CONVERT(DATE, ${endExpr}))`;
  }
  return `CAST(julianday(${endExpr}) - julianday(${startExpr}) AS INTEGER)`;
}

/**
 * Provider-neutral `YYYY-MM` bucket extraction from an ISO-8601 date/timestamp string.
 */
export function yearMonthBucket(dialect: DatabaseDialect, dateExpr: string): string {
  return dialect === 'mssql' ? `LEFT(${dateExpr}, 7)` : `substr(${dateExpr}, 1, 7)`;
}

/**
 * Provider-neutral 2-argument scalar maximum (SQLite `MAX(a, b)` fails on SQL Server).
 */
export function greatestExpr(dialect: DatabaseDialect, a: string, b: string): string {
  if (dialect === 'sqlite') {
    return `MAX(${a}, ${b})`;
  }
  return `(CASE WHEN (${a}) >= (${b}) THEN (${a}) ELSE (${b}) END)`;
}

/**
 * Provider-neutral 2-argument scalar minimum (SQLite `MIN(a, b)` fails on SQL Server).
 */
export function leastExpr(dialect: DatabaseDialect, a: string, b: string): string {
  if (dialect === 'sqlite') {
    return `MIN(${a}, ${b})`;
  }
  return `(CASE WHEN (${a}) <= (${b}) THEN (${a}) ELSE (${b}) END)`;
}
