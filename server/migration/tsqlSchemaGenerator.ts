/**
 * Dynamic Microsoft SQL Server T-SQL Schema Generator & Dependency Graph Planner
 * Translates ANY introspected SQLite schema (current or future InAsset releases)
 * into valid, idempotent SQL Server DDL with:
 *  - Key-length-safe NVARCHAR / BIGINT / INT / FLOAT / VARBINARY(MAX) mapping
 *  - SQLite CHECK scalar function rewriting (length -> LEN, upper -> UPPER, etc.)
 *  - SQL Server Error 1785 multiple-cascade-path detection and safe downgrade
 *  - Kahn's topological dependency sorting + two-phase FK constraint activation
 */

import { DocumentStorageMode } from '../database/types.ts';
import {
  IntrospectedColumn,
  IntrospectedForeignKey,
  IntrospectedTable,
  SqliteDatabaseIntrospection,
} from './sqliteIntrospector.ts';
import { isMoneyColumn, MONEY_TRIGGER_PREFIX, MSSQL_MONEY_TYPE } from '../database/moneyColumns.ts';

export type CompatibilitySeverity = 'COMPATIBLE' | 'AUTO_TRANSLATED' | 'WARNING' | 'BLOCKING';

export interface CompatibilityFinding {
  id: string;
  severity: CompatibilitySeverity;
  category:
    | 'SCHEMA'
    | 'DATA_TYPE'
    | 'CHECK_CONSTRAINT'
    | 'FOREIGN_KEY_CASCADE'
    | 'SELF_REFERENCE'
    | 'CYCLE'
    | 'INDEX'
    | 'VIEW_TRIGGER'
    | 'INTEGRITY'
    | 'DOCUMENTS';
  objectName: string;
  summary: string;
  detail: string;
  sourceExpression?: string;
  targetExpression?: string;
}

export interface TableMigrationPlan {
  tableName: string;
  loadOrder: number;
  rowCount: number;
  isSingleIntegerIdentity: boolean;
  primaryKeyColumns: string[];
  candidateKeyColumns: string[][];
  hasSelfReference: boolean;
  inDependencyCycle: boolean;
  createTableSql: string;
  /** Unique candidate key indexes that must be created BEFORE any foreign key constraints. */
  candidateKeySqls: string[];
  foreignKeySqls: string[];
  indexSqls: string[];
}

export interface TsqlMigrationBlueprint {
  generatedAt: string;
  minimumSqlServerVersion: string;
  documentStorageMode: DocumentStorageMode;
  topologicalOrder: string[];
  cyclicTables: string[];
  selfReferencingTables: string[];
  tablePlans: TableMigrationPlan[];
  findings: CompatibilityFinding[];
  createDatabaseSql: string;
  schemaMigrationsTableSql: string;
  schemaMigrationLocksTableSql: string;
  documentBlobsTableSql: string | null;
  fullDdlScript: string;
}

export const SAFE_MSSQL_DATABASE_NAME_RE = /^[A-Za-z0-9_$-]{1,128}$/;

export function assertSafeMssqlDatabaseName(name: string): string {
  const trimmed = String(name || '').trim();
  if (!SAFE_MSSQL_DATABASE_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid SQL Server database name "${name}". Only ASCII letters, digits, "_", "$", and "-" (1-128 chars) are allowed.`
    );
  }
  return trimmed;
}

function q(name: string): string {
  return `[${name.replace(/\]/g, ']]')}]`;
}

function escapeTsqlLiteral(val: string): string {
  return val.replace(/'/g, "''");
}

function sanitizeConstraintName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, '_');
  return cleaned.length <= 120 ? cleaned : `${cleaned.slice(0, 108)}_${cleaned.slice(-10)}`;
}

/**
 * Translates a SQLite partial index `WHERE ...` predicate into valid SQL Server
 * filtered-index syntax (converting `!=` to `<>`, string literals to `N'...'`,
 * and bracketing table column identifiers).
 */
function translatePartialIndexWhereForTsql(
  createSql: string | null,
  tableColumns: IntrospectedColumn[]
): string | null {
  if (!createSql) return null;
  const whereMatch = createSql.match(/\bWHERE\s+(.+?)\s*;?\s*$/is);
  if (!whereMatch) return null;
  let pred = whereMatch[1].trim();
  if (!pred) return null;

  // SQL Server filtered indexes do not allow `!=` in older parsers; normalize to `<>`
  pred = pred.replace(/!=/g, '<>');
  // Prefix single-quoted string literals with N'...' if not already N-prefixed
  pred = pred.replace(/(?<![Nn])('(?:''|[^'])*')/g, 'N$1');

  // Bracket-quote bare column names belonging to this table (avoiding string literals)
  const colNames = [...tableColumns]
    .map((c) => c.name)
    .sort((a, b) => b.length - a.length);
  const parts = pred.split(/(N'(?:''|[^'])*')/g);
  for (let i = 0; i < parts.length; i += 2) {
    let seg = parts[i];
    for (const col of colNames) {
      const escaped = col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<!\\[)\\b${escaped}\\b(?!\\])`, 'gi');
      seg = seg.replace(re, q(col));
    }
    parts[i] = seg;
  }
  return parts.join('');
}

/**
 * Maps a SQLite column definition to an optimal Microsoft SQL Server column type,
 * ensuring PK / FK / UNIQUE / indexed string columns never exceed SQL Server's 900-byte key cap.
 */
export function mapSqliteColumnToTsqlType(
  col: IntrospectedColumn,
  table: IntrospectedTable,
  indexedOrKeyCols: Set<string>,
  fkCols: Set<string>
): { tsqlType: string; translatedNote?: string } {
  const decl = (col.declaredType || 'TEXT').toUpperCase();
  const colLower = col.name.toLowerCase();
  const isKeyOrIndexed =
    col.pkPosition > 0 ||
    col.isInlineUnique ||
    indexedOrKeyCols.has(colLower) ||
    fkCols.has(colLower);

  if (decl.includes('BLOB')) {
    return { tsqlType: 'VARBINARY(MAX)' };
  }

  if (decl.includes('INT')) {
    // Minor-unit financial integers and byte sizes use BIGINT to avoid 32-bit overflow
    if (/(minor|bytes|size_bytes|total_.*_cost|amount_minor)/i.test(col.name) && col.pkPosition === 0 && !fkCols.has(colLower)) {
      return {
        tsqlType: 'BIGINT',
        translatedNote: `Mapped INTEGER column ${table.name}.${col.name} to BIGINT for large minor-unit / byte precision.`,
      };
    }
    return { tsqlType: 'INT' };
  }

  if (decl.includes('REAL') || decl.includes('FLOA') || decl.includes('DOUB')) {
    if (isMoneyColumn(table.name, col.name)) {
      return {
        tsqlType: MSSQL_MONEY_TYPE,
        translatedNote: `Mapped currency column ${table.name}.${col.name} to ${MSSQL_MONEY_TYPE} for exact amounts (audit A-10).`,
      };
    }
    return { tsqlType: 'FLOAT' };
  }

  if (decl.includes('NUM') || decl.includes('DEC')) {
    return { tsqlType: 'DECIMAL(18, 4)' };
  }

  // TEXT / VARCHAR / default affinity
  if (isKeyOrIndexed) {
    // SQL Server index key max is 900 bytes (450 NVARCHAR chars); 255 fits all standard keys cleanly
    const maxLen = /code|currency|status|type|tag|key|email|username|token|hash|number/i.test(colLower)
      ? 255
      : 400;
    return {
      tsqlType: `NVARCHAR(${maxLen})`,
      translatedNote: `Bounded TEXT key/indexed column ${table.name}.${col.name} to NVARCHAR(${maxLen}) for SQL Server index compatibility.`,
    };
  }

  if (/(date|_at|_on|code|status|currency|method|mode|role)$/i.test(colLower)) {
    return { tsqlType: 'NVARCHAR(128)' };
  }

  return { tsqlType: 'NVARCHAR(MAX)' };
}

/**
 * Translates SQLite CHECK constraint expressions into valid T-SQL CHECK expressions.
 * Flags any unsupported expression transparently instead of silently dropping it.
 */
export function translateCheckExpressionForTsql(expr: string): {
  translated: string;
  wasModified: boolean;
  unsupportedReason?: string;
} {
  let out = expr.trim();
  let wasModified = false;

  const replacements: Array<[RegExp, string]> = [
    [/\blength\s*\(/gi, 'LEN('],
    [/\bupper\s*\(/gi, 'UPPER('],
    [/\blower\s*\(/gi, 'LOWER('],
    [/\bsubstr\s*\(/gi, 'SUBSTRING('],
    [/\btrim\s*\(/gi, 'LTRIM(RTRIM('],
  ];

  // Note: simple balanced replacements for length/upper/lower/substr
  for (const [pattern, target] of replacements.slice(0, 4)) {
    if (pattern.test(out)) {
      out = out.replace(pattern, target);
      wasModified = true;
    }
  }

  // SQLite allows `!=` (also valid in T-SQL), `IN (...)`, `IS NULL`, `AND`/`OR`, `>=`, `<=`
  if (/\b(GLOB|REGEXP|STRFTIME|DATETIME|JSON_EXTRACT|TYPEOF)\b/i.test(out)) {
    return {
      translated: out,
      wasModified,
      unsupportedReason: `Contains SQLite-specific function not natively supported in SQL Server CHECK constraints: ${expr}`,
    };
  }

  return { translated: out, wasModified };
}

/**
 * Formats a SQLite column default value for SQL Server DDL.
 */
function formatTsqlDefault(defaultValue: string | null, tsqlType: string): string | null {
  if (defaultValue === null || defaultValue === undefined) return null;
  const trimmed = defaultValue.trim();
  if (!trimmed) return null;
  if (/^CURRENT_TIMESTAMP$/i.test(trimmed)) {
    return tsqlType.startsWith('NVARCHAR')
      ? "CONVERT(NVARCHAR(30), SYSUTCDATETIME(), 127) + 'Z'"
      : 'SYSUTCDATETIME()';
  }
  if (/^NULL$/i.test(trimmed)) return 'NULL';
  if (/^'.*'$/.test(trimmed)) {
    return `N${trimmed}`;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed;
}

/**
 * Computes Kahn's topological load order across all introspected tables.
 */
export function computeTopologicalOrder(tables: IntrospectedTable[]): {
  ordered: string[];
  cyclicTables: string[];
  selfReferencingTables: string[];
} {
  const tableSet = new Set(tables.map((t) => t.name));
  const parentsMap = new Map<string, Set<string>>();
  const childrenMap = new Map<string, Set<string>>();
  const selfReferencingTables: string[] = [];

  for (const t of tables) {
    parentsMap.set(t.name, new Set());
    childrenMap.set(t.name, new Set());
  }

  for (const t of tables) {
    let hasSelf = false;
    for (const fk of t.foreignKeys) {
      if (fk.refTable === t.name) {
        hasSelf = true;
        continue;
      }
      if (tableSet.has(fk.refTable)) {
        parentsMap.get(t.name)!.add(fk.refTable);
        childrenMap.get(fk.refTable)!.add(t.name);
      }
    }
    if (hasSelf) {
      selfReferencingTables.push(t.name);
    }
  }

  const inDegree = new Map<string, number>();
  for (const [tName, parents] of parentsMap.entries()) {
    inDegree.set(tName, parents.size);
  }

  const queue: string[] = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([name]) => name)
    .sort();

  const ordered: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    ordered.push(cur);
    const children = [...(childrenMap.get(cur) || [])].sort();
    for (const child of children) {
      const nextDeg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }

  const cyclicTables = [...inDegree.entries()]
    .filter(([, deg]) => deg > 0)
    .map(([name]) => name)
    .sort();

  // Append any cyclic tables deterministically so every table is included in the execution plan
  for (const c of cyclicTables) {
    ordered.push(c);
  }

  return { ordered, cyclicTables, selfReferencingTables };
}

/**
 * Detects SQL Server multiple-cascade-path conflicts (Error 1785).
 * Returns a Set of FK keys (`table|fromCol|refTable`) that must be downgraded to NO ACTION.
 */
export function detectMultipleCascadePaths(tables: IntrospectedTable[]): Set<string> {
  const downgraded = new Set<string>();

  // Build directed graph of ON DELETE CASCADE edges: parent -> child
  const cascadeEdges: Array<{ parent: string; child: string; fk: IntrospectedForeignKey; key: string }> = [];
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      if (fk.onDelete === 'CASCADE') {
        const key = `${t.name}|${fk.fromColumn}|${fk.refTable}`;
        if (fk.isSelfReference) {
          // SQL Server forbids ON DELETE CASCADE on self-referencing FKs
          downgraded.add(key);
        } else {
          cascadeEdges.push({ parent: fk.refTable, child: t.name, fk, key });
        }
      }
    }
  }

  // Check reachability from each parent; if a child is reachable via >1 distinct cascade paths, downgrade secondary edge
  const adjacency = new Map<string, Array<{ child: string; key: string }>>();
  for (const edge of cascadeEdges) {
    if (!adjacency.has(edge.parent)) adjacency.set(edge.parent, []);
    adjacency.get(edge.parent)!.push({ child: edge.child, key: edge.key });
  }

  for (const startNode of adjacency.keys()) {
    const visitedCount = new Map<string, number>();
    const dfs = (node: string) => {
      const outs = adjacency.get(node) || [];
      for (const out of outs) {
        if (downgraded.has(out.key)) continue;
        const nextCount = (visitedCount.get(out.child) || 0) + 1;
        visitedCount.set(out.child, nextCount);
        if (nextCount > 1) {
          downgraded.add(out.key);
        } else {
          dfs(out.child);
        }
      }
    };
    dfs(startNode);
  }

  return downgraded;
}

/**
 * Generates a complete, future-proof Microsoft SQL Server T-SQL migration blueprint
 * directly from live SQLite introspection metadata.
 */
export function generateTsqlMigrationBlueprint(
  introspection: SqliteDatabaseIntrospection,
  options: {
    targetDatabaseName: string;
    documentStorageMode: DocumentStorageMode;
  }
): TsqlMigrationBlueprint {
  const findings: CompatibilityFinding[] = [];
  let findingSeq = 1;
  const addFinding = (f: Omit<CompatibilityFinding, 'id'>) => {
    findings.push({ id: `F-${String(findingSeq++).padStart(3, '0')}`, ...f });
  };

  if (!introspection.integrityCheckOk) {
    addFinding({
      severity: 'BLOCKING',
      category: 'INTEGRITY',
      objectName: introspection.sourcePath,
      summary: 'Source SQLite integrity check failed',
      detail: introspection.integrityCheckMessages.join('; '),
    });
  }

  if (introspection.foreignKeyViolationsCount > 0) {
    addFinding({
      severity: 'WARNING',
      category: 'INTEGRITY',
      objectName: introspection.sourcePath,
      summary: `${introspection.foreignKeyViolationsCount} source foreign key violation(s) detected`,
      detail:
        'SQL Server WITH CHECK constraint validation may fail on orphaned child rows unless resolved prior to constraint activation.',
    });
  }

  const { ordered, cyclicTables, selfReferencingTables } = computeTopologicalOrder(introspection.tables);
  const cyclicSet = new Set(cyclicTables);
  const downgradedCascades = detectMultipleCascadePaths(introspection.tables);

  if (cyclicTables.length > 0) {
    addFinding({
      severity: 'AUTO_TRANSLATED',
      category: 'CYCLE',
      objectName: cyclicTables.join(', '),
      summary: `Circular table dependency handled via two-phase FK activation`,
      detail: `Tables [${cyclicTables.join(', ')}] participate in a cycle; data will load first and FKs will be verified post-load using WITH CHECK CHECK CONSTRAINT.`,
    });
  }

  for (const selfTbl of selfReferencingTables) {
    addFinding({
      severity: 'AUTO_TRANSLATED',
      category: 'SELF_REFERENCE',
      objectName: selfTbl,
      summary: 'Self-referencing hierarchy detected',
      detail: `Table ${selfTbl} references itself; foreign key constraint is applied post-load with WITH CHECK validation so parent/child rows transfer cleanly in any batch order.`,
    });
  }

  for (const v of introspection.views) {
    addFinding({
      severity: 'WARNING',
      category: 'VIEW_TRIGGER',
      objectName: v.name,
      summary: `SQLite view "${v.name}" requires manual SQL Server review`,
      detail: 'Views are flagged transparently and are never silently skipped.',
      sourceExpression: v.sql,
    });
  }

  for (const tr of introspection.triggers) {
    // Money rounding triggers are replaced by DECIMAL(19,4) columns on SQL Server (audit A-10)
    if (tr.name.startsWith(MONEY_TRIGGER_PREFIX)) continue;
    addFinding({
      severity: 'WARNING',
      category: 'VIEW_TRIGGER',
      objectName: `${tr.tableName}.${tr.name}`,
      summary: `SQLite trigger "${tr.name}" requires T-SQL conversion review`,
      detail: 'Triggers are flagged transparently so business rules are preserved.',
      sourceExpression: tr.sql,
    });
  }

  // Document verification findings
  if (introspection.documents.filesMissingOnDisk > 0) {
    addFinding({
      severity: 'WARNING',
      category: 'DOCUMENTS',
      objectName: 'asset_documents',
      summary: `${introspection.documents.filesMissingOnDisk} document record(s) have no physical file on disk`,
      detail:
        'Metadata rows will still migrate faithfully; physical files present on disk will be transferred with SHA-256 verification.',
    });
  }
  if (introspection.documents.checksumMismatched > 0) {
    addFinding({
      severity: 'WARNING',
      category: 'DOCUMENTS',
      objectName: 'asset_documents',
      summary: `${introspection.documents.checksumMismatched} document file(s) failed source SHA-256 verification`,
      detail: 'Inspect mismatched files before finalizing production cutover.',
    });
  }

  const validatedTargetDb = assertSafeMssqlDatabaseName(options.targetDatabaseName);
  const tableMap = new Map(introspection.tables.map((t) => [t.name, t]));

  // Pre-scan ALL foreign keys (including composite FKs) so we know every referenced
  // (refTable -> referenced column tuple) across the entire schema. SQL Server (Error 1776)
  // requires every FK target column tuple to match a PRIMARY KEY or non-filtered UNIQUE
  // candidate key on the referenced table BEFORE the FK constraint is added.
  const referencedKeyTuplesByTable = new Map<string, Set<string>>();
  for (const tbl of introspection.tables) {
    const groups = new Map<number, IntrospectedForeignKey[]>();
    for (const fk of tbl.foreignKeys) {
      if (!groups.has(fk.id)) groups.set(fk.id, []);
      groups.get(fk.id)!.push(fk);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.seq - b.seq);
      const refTblLower = group[0].refTable.toLowerCase();
      const tupleKey = group.map((g) => g.toColumn.toLowerCase()).join(',');
      if (!referencedKeyTuplesByTable.has(refTblLower)) {
        referencedKeyTuplesByTable.set(refTblLower, new Set());
      }
      referencedKeyTuplesByTable.get(refTblLower)!.add(tupleKey);
    }
  }

  const tablePlans: TableMigrationPlan[] = [];

  for (let orderIdx = 0; orderIdx < ordered.length; orderIdx++) {
    const tblName = ordered[orderIdx];
    const table = tableMap.get(tblName)!;
    const colByLower = new Map(table.columns.map((c) => [c.name.toLowerCase(), c]));
    const pkTupleKey = table.primaryKeyColumns.map((c) => c.toLowerCase()).join(',');
    const referencedTuples = referencedKeyTuplesByTable.get(table.name.toLowerCase()) ?? new Set<string>();

    const indexedOrKeyCols = new Set<string>();
    for (const idx of table.indexes) {
      for (const c of idx.columns) indexedOrKeyCols.add(c.toLowerCase());
    }
    const fkCols = new Set<string>(table.foreignKeys.map((fk) => fk.fromColumn.toLowerCase()));
    // Also include columns referenced by OTHER tables' FKs so referenced columns are bounded NVARCHAR
    for (const other of introspection.tables) {
      for (const fk of other.foreignKeys) {
        if (fk.refTable.toLowerCase() === table.name.toLowerCase()) {
          indexedOrKeyCols.add(fk.toColumn.toLowerCase());
        }
      }
    }

    const colLines: string[] = [];
    let boundedTextCount = 0;

    for (const col of table.columns) {
      const mapped = mapSqliteColumnToTsqlType(col, table, indexedOrKeyCols, fkCols);
      if (mapped.translatedNote && mapped.tsqlType.startsWith('NVARCHAR(') && mapped.tsqlType !== 'NVARCHAR(MAX)') {
        boundedTextCount++;
      }

      const parts: string[] = [q(col.name), mapped.tsqlType];
      if (col.isCollateNocase && mapped.tsqlType.startsWith('NVARCHAR')) {
        parts.push('COLLATE SQL_Latin1_General_CP1_CI_AS');
      }
      if (table.isSingleIntegerIdentity && col.pkPosition === 1) {
        parts.push('IDENTITY(1,1)');
      }
      parts.push(col.notNull ? 'NOT NULL' : 'NULL');

      const formattedDef = formatTsqlDefault(col.defaultValue, mapped.tsqlType);
      if (formattedDef !== null && !(table.isSingleIntegerIdentity && col.pkPosition === 1)) {
        const defName = sanitizeConstraintName(`DF_${table.name}_${col.name}`);
        parts.push(`CONSTRAINT ${q(defName)} DEFAULT (${formattedDef})`);
      }

      colLines.push(`  ${parts.join(' ')}`);
    }

    if (boundedTextCount > 0) {
      addFinding({
        severity: 'AUTO_TRANSLATED',
        category: 'DATA_TYPE',
        objectName: table.name,
        summary: `Bounded ${boundedTextCount} indexed/key TEXT column(s) to NVARCHAR(255/400)`,
        detail: 'SQL Server forbids indexing NVARCHAR(MAX); key and indexed text columns are automatically bounded.',
      });
    }

    // Primary Key Constraint
    if (table.primaryKeyColumns.length > 0) {
      const pkName = sanitizeConstraintName(`PK_${table.name}`);
      colLines.push(
        `  CONSTRAINT ${q(pkName)} PRIMARY KEY CLUSTERED (${table.primaryKeyColumns.map(q).join(', ')})`
      );
    }

    // Inline Non-Nullable UNIQUE Candidate Key Constraints (created inside CREATE TABLE
    // BEFORE any foreign keys so SQL Server Error 1776 can never occur on composite FKs)
    const inlinedUniqueIndexNames = new Set<string>();
    const emittedCandidateTupleKeys = new Set<string>();
    const candidateKeyColumns: string[][] = [];
    const seenConstraintNames = new Set<string>();
    if (pkTupleKey) emittedCandidateTupleKeys.add(pkTupleKey);

    for (const idx of table.indexes) {
      if (!idx.unique || idx.partial) continue;
      const tupleKey = idx.columns.map((c) => c.toLowerCase()).join(',');
      const allColsNotNull = idx.columns.every((c) => Boolean(colByLower.get(c.toLowerCase())?.notNull));
      const isReferencedByFk = referencedTuples.has(tupleKey);
      const isTableUniqueConstraint = idx.origin === 'u';

      if (allColsNotNull && (isTableUniqueConstraint || isReferencedByFk)) {
        if (emittedCandidateTupleKeys.has(tupleKey)) {
          inlinedUniqueIndexNames.add(idx.name);
          continue;
        }
        let uqName = sanitizeConstraintName(`UQ_${table.name}_${idx.columns.join('_')}`);
        if (seenConstraintNames.has(uqName.toLowerCase())) {
          uqName = sanitizeConstraintName(`${uqName}_${candidateKeyColumns.length + 1}`);
        }
        seenConstraintNames.add(uqName.toLowerCase());
        colLines.push(`  CONSTRAINT ${q(uqName)} UNIQUE (${idx.columns.map(q).join(', ')})`);
        emittedCandidateTupleKeys.add(tupleKey);
        candidateKeyColumns.push([...idx.columns]);
        inlinedUniqueIndexNames.add(idx.name);
      }
    }

    // Translated CHECK Constraints
    table.checkExpressions.forEach((expr, idx) => {
      const { translated, wasModified, unsupportedReason } = translateCheckExpressionForTsql(expr);
      if (unsupportedReason) {
        addFinding({
          severity: 'WARNING',
          category: 'CHECK_CONSTRAINT',
          objectName: `${table.name}.CK_${idx + 1}`,
          summary: 'Unsupported SQLite CHECK expression flagged for review',
          detail: unsupportedReason,
          sourceExpression: expr,
        });
      } else {
        const ckName = sanitizeConstraintName(`CK_${table.name}_${idx + 1}`);
        colLines.push(`  CONSTRAINT ${q(ckName)} CHECK (${translated})`);
        if (wasModified) {
          addFinding({
            severity: 'AUTO_TRANSLATED',
            category: 'CHECK_CONSTRAINT',
            objectName: `${table.name}.${ckName}`,
            summary: 'Translated SQLite scalar function in CHECK constraint to T-SQL',
            detail: 'Converted SQLite function syntax to native Microsoft SQL Server syntax.',
            sourceExpression: expr,
            targetExpression: translated,
          });
        }
      }
    });

    const createTableSql = [
      `IF OBJECT_ID(N'[dbo].${q(table.name)}', N'U') IS NULL`,
      `BEGIN`,
      `CREATE TABLE [dbo].${q(table.name)} (`,
      colLines.join(',\n'),
      `);`,
      `END;`,
    ].join('\n');

    // Group composite foreign keys by fk.id
    const fkGroups = new Map<number, IntrospectedForeignKey[]>();
    for (const fk of table.foreignKeys) {
      if (!fkGroups.has(fk.id)) fkGroups.set(fk.id, []);
      fkGroups.get(fk.id)!.push(fk);
    }

    const foreignKeySqls: string[] = [];
    for (const [fkId, group] of fkGroups.entries()) {
      group.sort((a, b) => a.seq - b.seq);
      const refTable = group[0].refTable;
      const fromCols = group.map((g) => g.fromColumn);
      const toCols = group.map((g) => g.toColumn);
      let onDelete = group[0].onDelete;

      const cascadeKey = `${table.name}|${fromCols[0]}|${refTable}`;
      if (onDelete === 'CASCADE' && downgradedCascades.has(cascadeKey)) {
        onDelete = 'NO ACTION';
        addFinding({
          severity: 'AUTO_TRANSLATED',
          category: 'FOREIGN_KEY_CASCADE',
          objectName: `${table.name}.${fromCols.join('_')} -> ${refTable}`,
          summary: 'Downgraded ON DELETE CASCADE to NO ACTION (SQL Server Error 1785 prevention)',
          detail:
            'SQL Server rejects multiple or self-referencing cascade delete paths. Referential integrity remains enforced via FK constraint; cascade cleanup is handled at the application layer.',
          sourceExpression: 'ON DELETE CASCADE',
          targetExpression: 'ON DELETE NO ACTION',
        });
      }

      const fkName = sanitizeConstraintName(`FK_${table.name}_${fromCols.join('_')}_${refTable}_${fkId}`);
      const deleteClause =
        onDelete === 'CASCADE' || onDelete === 'SET NULL' || onDelete === 'SET DEFAULT'
          ? ` ON DELETE ${onDelete}`
          : '';

      const fkSql = [
        `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'${escapeTsqlLiteral(fkName)}')`,
        `BEGIN`,
        `  ALTER TABLE [dbo].${q(table.name)} WITH CHECK ADD CONSTRAINT ${q(fkName)}`,
        `  FOREIGN KEY (${fromCols.map(q).join(', ')}) REFERENCES [dbo].${q(refTable)} (${toCols.map(q).join(', ')})${deleteClause};`,
        `  ALTER TABLE [dbo].${q(table.name)} CHECK CONSTRAINT ${q(fkName)};`,
        `END;`,
      ].join('\n');
      foreignKeySqls.push(fkSql);
    }

    // Remaining Candidate Keys (e.g. non-inlined unique indexes referenced by FKs) vs Secondary & Filtered Indexes
    const candidateKeySqls: string[] = [];
    const indexSqls: string[] = [];
    const seenIdxNames = new Set<string>();
    table.indexes.forEach((idx, idxPos) => {
      // Skip indexes already emitted as inline UNIQUE candidate key constraints in CREATE TABLE
      if (inlinedUniqueIndexNames.has(idx.name)) {
        return;
      }

      let idxName = sanitizeConstraintName(
        idx.name.startsWith('sqlite_autoindex_')
          ? `UQ_${table.name}_${idx.columns.join('_')}_${idxPos + 1}`
          : idx.name
      );
      if (seenIdxNames.has(idxName.toLowerCase())) {
        idxName = sanitizeConstraintName(`${idxName}_${idxPos + 1}`);
      }
      seenIdxNames.add(idxName.toLowerCase());

      const tupleKey = idx.columns.map((c) => c.toLowerCase()).join(',');
      const isReferencedByFk = idx.unique && referencedTuples.has(tupleKey);

      // Build translated filter predicate for partial indexes and/or nullable UNIQUE columns
      const translatedPartialWhere = idx.partial
        ? translatePartialIndexWhereForTsql(idx.createSql, table.columns)
        : null;

      // SQLite UNIQUE indexes allow multiple NULLs; SQL Server UNIQUE indexes treat two NULLs as duplicates
      // unless filtered with WHERE col IS NOT NULL when nullable (except non-filtered FK candidate keys).
      const nullableUniqueCols =
        idx.unique && !isReferencedByFk
          ? idx.columns.filter((cn) => {
              const cObj = colByLower.get(cn.toLowerCase());
              return cObj && !cObj.notNull;
            })
          : [];

      const whereParts: string[] = [];
      if (translatedPartialWhere) {
        whereParts.push(translatedPartialWhere);
      }
      for (const cn of nullableUniqueCols) {
        const notNullClause = `${q(cn)} IS NOT NULL`;
        const alreadyCovered = translatedPartialWhere
          ? new RegExp(`\\[${cn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s+IS\\s+NOT\\s+NULL`, 'i').test(
              translatedPartialWhere
            )
          : false;
        if (!alreadyCovered) {
          whereParts.push(notNullClause);
        }
      }

      const whereClause = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';

      if (whereParts.length > 0) {
        addFinding({
          severity: 'AUTO_TRANSLATED',
          category: 'INDEX',
          objectName: `${table.name}.${idxName}`,
          summary: idx.partial
            ? 'Translated SQLite partial index to SQL Server filtered index'
            : 'Converted nullable UNIQUE index to SQL Server filtered unique index',
          detail:
            'Preserves SQLite partial/NULL uniqueness semantics in SQL Server via a filtered nonclustered index.',
          sourceExpression: idx.createSql || undefined,
          targetExpression: whereClause.trim(),
        });
      }

      const idxSql = [
        `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'${escapeTsqlLiteral(idxName)}' AND object_id = OBJECT_ID(N'[dbo].${q(table.name)}'))`,
        `BEGIN`,
        `  CREATE ${idx.unique ? 'UNIQUE ' : ''}NONCLUSTERED INDEX ${q(idxName)} ON [dbo].${q(table.name)} (${idx.columns.map(q).join(', ')})${whereClause};`,
        `END;`,
      ].join('\n');

      if (isReferencedByFk) {
        candidateKeySqls.push(idxSql);
        emittedCandidateTupleKeys.add(tupleKey);
        candidateKeyColumns.push([...idx.columns]);
      } else {
        indexSqls.push(idxSql);
      }
    });

    // Guard: verify every FK target column tuple referencing THIS table has a valid PK or UNIQUE candidate key
    for (const reqTuple of referencedTuples) {
      if (!emittedCandidateTupleKeys.has(reqTuple)) {
        addFinding({
          severity: 'BLOCKING',
          category: 'SCHEMA',
          objectName: `${table.name}(${reqTuple})`,
          summary: 'Referenced foreign-key target lacks a PRIMARY KEY or UNIQUE candidate key',
          detail: `SQL Server (Error 1776) requires a PRIMARY KEY or non-filtered UNIQUE constraint/index on [dbo].[${table.name}](${reqTuple}) before dependent foreign keys can be created.`,
        });
      }
    }

    tablePlans.push({
      tableName: table.name,
      loadOrder: orderIdx + 1,
      rowCount: table.rowCount,
      isSingleIntegerIdentity: table.isSingleIntegerIdentity,
      primaryKeyColumns: table.primaryKeyColumns,
      candidateKeyColumns,
      hasSelfReference: selfReferencingTables.includes(table.name),
      inDependencyCycle: cyclicSet.has(table.name),
      createTableSql,
      candidateKeySqls,
      foreignKeySqls,
      indexSqls,
    });
  }

  const safeTargetDbBracket = validatedTargetDb.replace(/\]/g, ']]');
  const safeTargetDbLiteral = escapeTsqlLiteral(validatedTargetDb);
  const createDatabaseSql = [
    `IF DB_ID(N'${safeTargetDbLiteral}') IS NULL`,
    `BEGIN`,
    `  CREATE DATABASE [${safeTargetDbBracket}];`,
    `END;`,
  ].join('\n');

  const schemaMigrationsTableSql = [
    `IF OBJECT_ID(N'[dbo].[schema_migrations]', N'U') IS NULL`,
    `BEGIN`,
    `  CREATE TABLE [dbo].[schema_migrations] (`,
    `    [version] NVARCHAR(64) NOT NULL PRIMARY KEY,`,
    `    [provider] NVARCHAR(32) NOT NULL,`,
    `    [name] NVARCHAR(255) NOT NULL,`,
    `    [checksum_sha256] NVARCHAR(64) NOT NULL,`,
    `    [applied_at] NVARCHAR(64) NOT NULL,`,
    `    [execution_ms] INT NOT NULL DEFAULT 0,`,
    `    [applied_by] NVARCHAR(128) NOT NULL DEFAULT N'system'`,
    `  );`,
    `END;`,
  ].join('\n');

  const schemaMigrationLocksTableSql = [
    `IF OBJECT_ID(N'[dbo].[schema_migration_locks]', N'U') IS NULL`,
    `BEGIN`,
    `  CREATE TABLE [dbo].[schema_migration_locks] (`,
    `    [lock_name] NVARCHAR(128) NOT NULL PRIMARY KEY,`,
    `    [holder_id] NVARCHAR(128) NOT NULL,`,
    `    [acquired_at] NVARCHAR(64) NOT NULL,`,
    `    [expires_at] NVARCHAR(64) NOT NULL`,
    `  );`,
    `END;`,
  ].join('\n');

  const hasBlobsTableInPlans = tablePlans.some((p) => p.tableName.toLowerCase() === 'asset_document_blobs');
  const documentBlobsTableSql =
    options.documentStorageMode === 'mssql_blob'
      ? [
          `IF OBJECT_ID(N'[dbo].[asset_document_blobs]', N'U') IS NULL`,
          `BEGIN`,
          `  CREATE TABLE [dbo].[asset_document_blobs] (`,
          `    [document_id] INT NOT NULL PRIMARY KEY,`,
          `    [storage_key] NVARCHAR(255) NOT NULL,`,
          `    [content_type] NVARCHAR(255) NOT NULL,`,
          `    [file_size_bytes] BIGINT NOT NULL,`,
          `    [sha256_hash] NVARCHAR(128) NOT NULL,`,
          `    [blob_content] VARBINARY(MAX) NOT NULL,`,
          `    [migrated_at] NVARCHAR(64) NOT NULL,`,
          `    CONSTRAINT [UQ_asset_document_blobs_storage_key] UNIQUE ([storage_key])`,
          `  );`,
          `END;`,
        ].join('\n')
      : null;

  const fullScriptParts: string[] = [
    `-- =============================================================================`,
    `-- InAsset Automated SQL Server T-SQL Migration DDL`,
    `-- Minimum Supported SQL Server Version: SQL Server 2017 (14.x) Express / Standard / Enterprise / Azure SQL`,
    `-- Generated Dynamically From Live SQLite Metadata: ${new Date().toISOString()}`,
    `-- Tables: ${tablePlans.length} | Foreign Keys: ${introspection.totalForeignKeys} | Indexes: ${introspection.totalIndexes}`,
    `-- Document Storage Mode: ${options.documentStorageMode}`,
    `-- =============================================================================`,
    ``,
    `-- 1. Database Provisioning`,
    createDatabaseSql,
    `GO`,
    `USE [${safeTargetDbBracket}];`,
    `GO`,
    ``,
    `-- 2. Versioned Schema Migration Ledger & Lock Control Tables`,
    schemaMigrationsTableSql,
    `GO`,
    schemaMigrationLocksTableSql,
    `GO`,
    ``,
    `-- 3. Tables With Primary Keys & Inline Non-Nullable UNIQUE Candidate Keys (Topological Order)`,
  ];

  for (const plan of tablePlans) {
    fullScriptParts.push(``, `-- [${plan.loadOrder}/${tablePlans.length}] ${plan.tableName}`, plan.createTableSql, `GO`);
  }

  if (documentBlobsTableSql && !hasBlobsTableInPlans) {
    fullScriptParts.push(``, `-- 4. SQL Server VARBINARY(MAX) Document Blob Store`, documentBlobsTableSql, `GO`);
  }

  const allCandidateKeySqls = tablePlans.flatMap((p) => p.candidateKeySqls);
  if (allCandidateKeySqls.length > 0) {
    fullScriptParts.push(``, `-- 5a. Additional Unique Candidate Key Indexes (Required Prior To Foreign Keys)`);
    for (const ckSql of allCandidateKeySqls) {
      fullScriptParts.push(ckSql, `GO`);
    }
  }

  fullScriptParts.push(``, `-- 5. Foreign Key Constraints (Topological Order, Post-Load Verified Activation)`);
  for (const plan of tablePlans) {
    for (const fkSql of plan.foreignKeySqls) {
      fullScriptParts.push(fkSql, `GO`);
    }
  }

  fullScriptParts.push(``, `-- 6. Secondary & Filtered Indexes`);
  for (const plan of tablePlans) {
    for (const idxSql of plan.indexSqls) {
      fullScriptParts.push(idxSql, `GO`);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    minimumSqlServerVersion: 'Microsoft SQL Server 2017 (14.x) — Express, Standard, Enterprise, Developer & Azure SQL',
    documentStorageMode: options.documentStorageMode,
    topologicalOrder: ordered,
    cyclicTables,
    selfReferencingTables,
    tablePlans,
    findings,
    createDatabaseSql,
    schemaMigrationsTableSql,
    schemaMigrationLocksTableSql,
    documentBlobsTableSql,
    fullDdlScript: fullScriptParts.join('\n'),
  };
}
