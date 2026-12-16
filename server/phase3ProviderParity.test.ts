import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { initializeDatabaseProviderRegistry, getActiveDb } from './database/providerRegistry.ts';
import { DatabaseProviderUnavailableError } from './database/types.ts';
import {
  buildUpsertSql,
  caseInsensitiveEquals,
  dateDiffDays,
  greatestExpr,
  paginateQuery,
  tokenizeSql,
  utcTodayIso,
} from './database/dialectSql.ts';
import { handleRouteError } from './authHelpers.ts';
import { loadValuationContextForAssetsAsync } from './valuationService.ts';
import { evaluateAssetImportRows } from './assetImportService.ts';
import {
  buildAuditEvidencePack,
  buildStatutoryVerificationCertificate,
} from './services/reportGovernanceService.ts';
import {
  evaluateAndSyncAlerts,
  getAlertSchedulerStatus,
} from './services/alertEngine.ts';
import { createIsolatedLegacyFinancialFixture } from './testFixtures/legacyFinancialFixture.ts';

const MIGRATED_PHASE3_FILES = [
  // Phase 2 already migrated
  'server/routes/documentRoutes.ts',
  'server/routes/dbMigrationRoutes.ts',
  // Phase 3 Wave 1
  'server/middleware/authMiddleware.ts',
  'server/routes/authRoutes.ts',
  'server/routes/catalogRoutes.ts',
  'server/routes/reportRoutes.ts',
  'server/routes/financialRoutes.ts',
  // Phase 3 Wave 2
  'server/budgetRoutes.ts',
  'server/services/reportGovernanceService.ts',
  'server/routes/reportGovernanceRoutes.ts',
  'server/services/alertEngine.ts',
  'server/routes/alertRoutes.ts',
  'server/routes/yearCloseRoutes.ts',
  // Phase 3 Wave 3
  'server/eamRoutes.ts',
  'server/itamRoutes.ts',
  'server/platformRoutes.ts',
  // Phase 3 Wave 4 (Batch 4A)
  'server/assetImportService.ts',
  'server/routes/disposalBuybackRoutes.ts',
  'server/verificationRoutes.ts',
  // Phase 3 Wave 4 (Batch 4B)
  'server/routes/assetRoutes.ts',
  'server/routes/adminBackupRoutes.ts',
  // Phase 3 Wave 4 (Batch 4C)
  'server/routes/masterDataRoutes.ts',
];

test('Phase 3 static audit: migrated modules have zero direct SQLite db imports', () => {
  const directDbImportPattern = /import\s+\{[^}]*\bdb\b[^}]*\}\s+from\s+['"]\.\.?\/db(?:\.ts)?['"]/;
  const nodeSqliteImportPattern = /from\s+['"]node:sqlite['"]/;

  // Route files split into a folder of the same name (audit A-14) are checked file by file too
  const expanded = MIGRATED_PHASE3_FILES.flatMap((relPath) => {
    const splitDir = path.resolve(process.cwd(), relPath.replace(/\.ts$/, ''));
    if (!fs.existsSync(splitDir)) return [relPath];
    return [
      relPath,
      ...fs
        .readdirSync(splitDir)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => path.join(relPath.replace(/\.ts$/, ''), f)),
    ];
  });
  for (const relPath of expanded) {
    const absPath = path.resolve(process.cwd(), relPath);
    const content = fs.readFileSync(absPath, 'utf8');
    assert.equal(
      directDbImportPattern.test(content),
      false,
      `${relPath} must not import synchronous db directly from db.ts`
    );
    assert.equal(
      nodeSqliteImportPattern.test(content),
      false,
      `${relPath} must not import node:sqlite directly`
    );
    assert.equal(
      /\bdb\.prepare\s*\(/.test(content),
      false,
      `${relPath} must not call synchronous db.prepare(...) directly`
    );
    assert.equal(
      /\bdb\.exec\s*\(/.test(content),
      false,
      `${relPath} must not call synchronous db.exec(...) directly`
    );
  }
});

/**
 * Extracts string and template literals from TypeScript source while skipping comments
 * and replacing `${...}` template interpolations with `__EXPR__` (while recursively
 * collecting any nested string literals inside `${...}` such as conditional SQL fragments).
 */
function extractStringLiterals(tsSource: string): string[] {
  const literals: string[] = [];
  const len = tsSource.length;

  const parseRange = (startIdx: number, stopAtBrace: boolean): number => {
    let pos = startIdx;
    let braceDepth = 0;

    while (pos < len) {
      const ch = tsSource[pos];
      const next = tsSource[pos + 1];

      // Line comment
      if (ch === '/' && next === '/') {
        pos += 2;
        while (pos < len && tsSource[pos] !== '\n') pos++;
        continue;
      }

      // Block comment
      if (ch === '/' && next === '*') {
        pos += 2;
        while (pos < len && !(tsSource[pos] === '*' && tsSource[pos + 1] === '/')) pos++;
        pos += 2;
        continue;
      }

      if (stopAtBrace) {
        if (ch === '{') {
          braceDepth++;
          pos++;
          continue;
        }
        if (ch === '}') {
          if (braceDepth === 0) return pos + 1;
          braceDepth--;
          pos++;
          continue;
        }
      }

      // Single- or double-quoted string literal
      if (ch === "'" || ch === '"') {
        const quote = ch;
        pos++;
        let val = '';
        while (pos < len) {
          if (tsSource[pos] === '\\' && pos + 1 < len) {
            val += tsSource[pos + 1];
            pos += 2;
            continue;
          }
          if (tsSource[pos] === quote) {
            pos++;
            break;
          }
          val += tsSource[pos];
          pos++;
        }
        literals.push(val);
        continue;
      }

      // Backtick template literal
      if (ch === '`') {
        pos++;
        let val = '';
        while (pos < len) {
          if (tsSource[pos] === '\\' && pos + 1 < len) {
            val += tsSource[pos + 1];
            pos += 2;
            continue;
          }
          if (tsSource[pos] === '$' && tsSource[pos + 1] === '{') {
            val += ' __EXPR__ ';
            pos = parseRange(pos + 2, true);
            continue;
          }
          if (tsSource[pos] === '`') {
            pos++;
            break;
          }
          val += tsSource[pos];
          pos++;
        }
        literals.push(val);
        continue;
      }

      pos++;
    }

    return pos;
  };

  parseRange(0, false);
  return literals;
}

const SQL_LITERAL_RE =
  /\b(SELECT|INSERT|UPDATE|DELETE|WITH|MERGE|BEGIN\s+IMMEDIATE|COLLATE|GROUP_CONCAT|ON\s+CONFLICT|WHERE|ORDER\s+BY|GROUP\s+BY|SET)\b|\bdate\s*\(\s*'now'\s*\)/i;

function extractSqlLiterals(tsSource: string): string[] {
  return extractStringLiterals(tsSource).filter((lit) => SQL_LITERAL_RE.test(lit));
}

/**
 * Uses the depth-aware SQL tokenizer to detect SQLite-only multi-argument scalar
 * `MAX(a, b, ...)` or `MIN(a, b, ...)` calls (invalid in Microsoft SQL Server, where
 * MAX/MIN are strictly 1-argument aggregate functions).
 */
function findMultiArgSqlMinMax(sql: string): string | null {
  const tokens = tokenizeSql(sql);
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (t.type === 'word' && (t.upper === 'MAX' || t.upper === 'MIN') && next.type === 'lparen') {
      const openDepth = next.depth;
      const argDepth = openDepth + 1;
      for (let j = i + 2; j < tokens.length; j++) {
        const cur = tokens[j];
        if (cur.type === 'rparen' && cur.depth === openDepth) {
          break;
        }
        if (cur.type === 'comma' && cur.depth === argDepth) {
          return `${t.upper}(...)`;
        }
      }
    }
  }
  return null;
}

test('Phase 3 static audit: SQL dialect scanner distinguishes JS Math.max() from SQLite-only SQL MAX(a, b)', () => {
  const safeJsSample = `
    const ageDays = Math.max(0, Math.floor(10));
    const minVal = Math.min(1, 2);
    const sql = \`SELECT MAX(id) FROM assets WHERE id > \${Math.max(0, minVal)}\`;
  `;
  const safeSqlLiterals = extractSqlLiterals(safeJsSample);
  assert.equal(safeSqlLiterals.length, 1);
  assert.equal(findMultiArgSqlMinMax(safeSqlLiterals[0]), null);

  const unsafeSqlSample = `
    const q1 = 'UPDATE itam_software_licenses SET allocated_seats = MAX(0, allocated_seats - 1) WHERE id = ?';
    const q2 = \`SELECT MIN(a, b) FROM sample_table\`;
    const q3 = cond ? 'UPDATE t SET x = max(y, 0)' : '';
  `;
  const unsafeSqlLiterals = extractSqlLiterals(unsafeSqlSample);
  assert.equal(unsafeSqlLiterals.length, 3);
  assert.equal(findMultiArgSqlMinMax(unsafeSqlLiterals[0]), 'MAX(...)');
  assert.equal(findMultiArgSqlMinMax(unsafeSqlLiterals[1]), 'MIN(...)');
  assert.equal(findMultiArgSqlMinMax(unsafeSqlLiterals[2]), 'MAX(...)');
});

test('Phase 3 static audit: migrated Wave 1–4 files avoid SQLite-only dialect constructs in SQL', () => {
  const auditedFiles = MIGRATED_PHASE3_FILES.filter(
    (p) => !p.endsWith('dbMigrationRoutes.ts')
  );

  for (const relPath of auditedFiles) {
    const absPath = path.resolve(process.cwd(), relPath);
    const rawContent = fs.readFileSync(absPath, 'utf8');
    const sqlLiterals = extractSqlLiterals(rawContent);

    for (const sql of sqlLiterals) {
      assert.equal(
        /COLLATE\s+NOCASE/i.test(sql),
        false,
        `${relPath} should use caseInsensitiveEquals() instead of raw COLLATE NOCASE`
      );
      assert.equal(
        /GROUP_CONCAT\s*\(/i.test(sql),
        false,
        `${relPath} should avoid SQLite-only GROUP_CONCAT()`
      );
      assert.equal(
        /ON\s+CONFLICT\s*\(/i.test(sql),
        false,
        `${relPath} should use buildUpsertSql() instead of raw ON CONFLICT(...)`
      );
      assert.equal(
        /\bINSERT\s+OR\s+(IGNORE|REPLACE)\b/i.test(sql),
        false,
        `${relPath} should use buildUpsertSql() instead of SQLite-only INSERT OR IGNORE/REPLACE`
      );
      assert.equal(
        /\bBEGIN\s+IMMEDIATE\b/i.test(sql),
        false,
        `${relPath} should use activeDb.withTransaction() instead of raw BEGIN IMMEDIATE`
      );
      assert.equal(
        /\bdate\s*\(\s*'now'\s*\)/i.test(sql),
        false,
        `${relPath} should use utcTodayIso(dialect) instead of SQLite-only date('now')`
      );
      assert.equal(
        /\bjulianday\s*\(/i.test(sql),
        false,
        `${relPath} should use dateDiffDays(dialect, ...) instead of SQLite-only julianday()`
      );
      assert.equal(
        /\bjson_object\s*\(/i.test(sql),
        false,
        `${relPath} should avoid SQLite-only json_object()`
      );
      assert.equal(
        /\bNULLS\s+(FIRST|LAST)\b/i.test(sql),
        false,
        `${relPath} should use CASE WHEN ... IS NULL ordering instead of NULLS FIRST/LAST`
      );
      const multiArgMinMax = findMultiArgSqlMinMax(sql);
      assert.equal(
        multiArgMinMax,
        null,
        `${relPath} should use greatestExpr/leastExpr(dialect, ...) instead of SQLite-only 2-arg SQL ${multiArgMinMax}`
      );
    }
  }
});

test('Phase 3 fail-closed guard: handleRouteError maps DatabaseProviderUnavailableError to HTTP 503', () => {
  let capturedStatus = 0;
  let capturedPayload: any = null;

  const mockRes = {
    status(code: number) {
      capturedStatus = code;
      return this;
    },
    json(body: any) {
      capturedPayload = body;
      return this;
    },
  } as any;

  const err = new DatabaseProviderUnavailableError(
    'Configured SQL Server database is unreachable',
    'mssql'
  );
  handleRouteError(mockRes, err, 'Fallback');

  assert.equal(capturedStatus, 503);
  assert.equal(capturedPayload?.code, 'DB_PROVIDER_UNAVAILABLE');
  assert.match(String(capturedPayload?.error || ''), /unreachable/i);
});

test('Phase 3 dialect parity: alert snooze upsert, pagination, and case-insensitive equality', () => {
  const sqliteUpsert = buildUpsertSql('sqlite', {
    table: 'alert_snoozes',
    columns: ['asset_id', 'alert_type', 'snoozed_until', 'reason', 'snoozed_by_user_id', 'updated_at'],
    conflictColumns: ['asset_id', 'alert_type'],
  });
  const mssqlUpsert = buildUpsertSql('mssql', {
    table: 'alert_snoozes',
    columns: ['asset_id', 'alert_type', 'snoozed_until', 'reason', 'snoozed_by_user_id', 'updated_at'],
    conflictColumns: ['asset_id', 'alert_type'],
  });

  assert.deepEqual(sqliteUpsert.parameterColumns, mssqlUpsert.parameterColumns);
  assert.match(sqliteUpsert.sql, /ON CONFLICT\("asset_id", "alert_type"\) DO UPDATE SET/);
  assert.match(mssqlUpsert.sql, /^MERGE \[dbo\]\.\[alert_snoozes\] WITH \(HOLDLOCK\)/);
  assert.ok(mssqlUpsert.sql.endsWith(';'), 'SQL Server MERGE must end with semicolon');

  const pagedMssql = paginateQuery('mssql', 'SELECT id FROM lifecycle_alerts WHERE status = ?', {
    orderBy: 'id DESC',
    limit: 25,
    offset: 50,
    existingParams: ['OPEN'],
  });
  assert.match(pagedMssql.sql, /ORDER BY id DESC OFFSET \? ROWS FETCH NEXT \? ROWS ONLY$/);
  assert.equal(pagedMssql.params.length, 3);

  assert.equal(
    caseInsensitiveEquals('mssql', 'u.username'),
    '(u.username COLLATE SQL_Latin1_General_CP1_CI_AS = ?)'
  );
  assert.equal(
    caseInsensitiveEquals('sqlite', 'u.username'),
    '(u.username = ? COLLATE NOCASE)'
  );
});

test('Phase 3 runtime parity: valuation context works with both IDatabaseProvider and ITransactionContext', async () => {
  const fixture = await createIsolatedLegacyFinancialFixture('phase3-val-');
  try {
    const activeDb = getActiveDb();

    const sampleAssets = await activeDb.queryAll<{ id: number }>(
      'SELECT id FROM assets ORDER BY id ASC LIMIT 5'
    );
    assert.ok(sampleAssets.length > 0, 'Expected seeded assets in isolated database');
    const ids = sampleAssets.map((a) => a.id);

    const ctxDirect = await loadValuationContextForAssetsAsync(ids);
    const ctxTx = await activeDb.withTransaction(async (tx) => {
      return loadValuationContextForAssetsAsync(ids, tx);
    });

    assert.equal(ctxDirect.profilesByAssetId.size, ctxTx.profilesByAssetId.size);
    assert.equal(ctxDirect.disposalsByAssetId.size, ctxTx.disposalsByAssetId.size);
    assert.equal(ctxDirect.adjustmentsByAssetId.size, ctxTx.adjustmentsByAssetId.size);
  } finally {
    await fixture.cleanup();
  }
});

test('Phase 3 runtime parity: ANSI ROW_NUMBER() and DECIMAL(18, 4) casts execute cleanly via IDatabaseProvider', async () => {
  const fixture = await createIsolatedLegacyFinancialFixture('phase3-ansi-');
  try {
    const activeDb = getActiveDb();

    const latestProfiles = await activeDb.queryAll<{ asset_id: number; id: number }>(
      `SELECT asset_id, id
       FROM (
         SELECT p.asset_id, p.id,
                ROW_NUMBER() OVER (PARTITION BY p.asset_id ORDER BY p.effective_from DESC, p.id DESC) AS rn
         FROM asset_financial_profiles p
       ) ranked
       WHERE rn = 1`
    );
    assert.ok(latestProfiles.length > 0, 'ROW_NUMBER() latest profile query should return rows');

    const uniqueAssetIds = new Set(latestProfiles.map((r) => r.asset_id));
    assert.equal(uniqueAssetIds.size, latestProfiles.length, 'ROW_NUMBER() rn=1 must yield 1 row per asset');

    const decCheck = await activeDb.queryOne<{ total: number }>(
      `SELECT COALESCE(SUM(CAST(val AS DECIMAL(18, 4))), 0) AS total
       FROM (SELECT '123456.7891' AS val UNION ALL SELECT '0.2109' AS val) t`
    );
    assert.ok(Math.abs(Number(decCheck?.total ?? 0) - 123457) < 0.0001);
  } finally {
    await fixture.cleanup();
  }
});

test('Phase 3 runtime parity: reportGovernanceService & alertEngine execute cleanly via IDatabaseProvider', async () => {
  const fixture = await createIsolatedLegacyFinancialFixture('phase3-gov-');
  try {
    const cert = await buildStatutoryVerificationCertificate(1, '2026-03-31', 'ALL');
    assert.ok(typeof cert.certificateRef === 'string' && cert.certificateRef.length > 0);
    assert.ok(cert.summary.totalAssets > 0);
    assert.ok(Array.isArray(cert.sites));

    const pack = await buildAuditEvidencePack(1, '2026-03-31', 'ALL', 'Parity Test');
    assert.ok(pack.manifest.packId.startsWith('AUD-'));
    assert.ok(pack.schedules.length >= 6);
    assert.ok(typeof pack.manifest.packSha256 === 'string' && pack.manifest.packSha256.length === 64);

    const evalSummary = await evaluateAndSyncAlerts({
      companyId: 1,
      asOfDate: '2026-03-31',
      triggerType: 'MANUAL',
      triggeredByUserId: null,
    });
    assert.equal(typeof evalSummary.totalDetected, 'number');
    assert.ok(evalSummary.durationMs >= 0);

    const status = await getAlertSchedulerStatus(1);
    assert.ok(typeof status.intervalMinutes === 'number' && status.intervalMinutes > 0);
    assert.ok(Array.isArray(status.recentRuns));
  } finally {
    await fixture.cleanup();
  }
});

test('Phase 3 Wave 3 dialect & runtime parity: greatestExpr, utcTodayIso, sequence upsert, and EAM/ITAM/Platform queries', async () => {
  await initializeDatabaseProviderRegistry();
  const activeDb = getActiveDb();

  // Verify T-SQL and SQLite outputs for Wave 3 dialect helpers
  assert.equal(
    greatestExpr('mssql', '0', 'allocated_seats - 1'),
    '(CASE WHEN (0) >= (allocated_seats - 1) THEN (0) ELSE (allocated_seats - 1) END)'
  );
  assert.equal(greatestExpr('sqlite', '0', 'allocated_seats - 1'), 'MAX(0, allocated_seats - 1)');
  assert.equal(utcTodayIso('mssql'), 'CONVERT(NVARCHAR(10), SYSUTCDATETIME(), 23)');
  assert.equal(utcTodayIso('sqlite'), "date('now')");

  const seqMssql = buildUpsertSql('mssql', {
    table: 'asset_number_sequences',
    columns: ['company_id', 'sequence_name', 'last_value', 'updated_at'],
    conflictColumns: ['company_id', 'sequence_name'],
  });
  assert.match(seqMssql.sql, /^MERGE \[dbo\]\.\[asset_number_sequences\] WITH \(HOLDLOCK\)/);
  assert.ok(seqMssql.sql.endsWith(';'));

  // Execute Wave 3 SQL queries via IDatabaseProvider on SQLite
  const eamAssets = await activeDb.queryAll<any>(
    `SELECT a.id, CAST(a.acquisition_cost AS DECIMAL(18, 4)) as acquisition_cost
     FROM assets a
     WHERE a.asset_domain = 'EAM'
     ORDER BY CASE WHEN a.parent_asset_id IS NOT NULL THEN 1 ELSE 0 END, a.id ASC`
  );
  assert.ok(Array.isArray(eamAssets));

  const spareParts = await activeDb.queryAll<any>(
    `SELECT sp.id FROM eam_spare_parts sp
     ORDER BY CASE WHEN sp.quantity_on_hand <= sp.reorder_point THEN 1 ELSE 0 END DESC, sp.name ASC`
  );
  assert.ok(Array.isArray(spareParts));

  const todayExpr = utcTodayIso(activeDb.dialect);
  const pmStats = await activeDb.queryOne<{ pm_overdue: number }>(
    `SELECT SUM(CASE WHEN ep.next_pm_due_date IS NOT NULL AND ep.next_pm_due_date <= ${todayExpr} THEN 1 ELSE 0 END) as pm_overdue
     FROM eam_asset_profiles ep`
  );
  assert.ok(pmStats !== undefined);
});

test('Phase 3 Wave 4 dialect & runtime parity: dateDiffDays, user_preferences upsert, async import evaluation, and ANSI verification/asset queries', async () => {
  await initializeDatabaseProviderRegistry();
  const activeDb = getActiveDb();

  // Verify T-SQL and SQLite outputs for Wave 4 dialect helpers
  assert.equal(
    dateDiffDays('mssql', 'LEFT(la.last_verified_at, 10)', '?'),
    'DATEDIFF(DAY, TRY_CONVERT(DATE, LEFT(la.last_verified_at, 10)), TRY_CONVERT(DATE, ?))'
  );
  assert.equal(
    dateDiffDays('sqlite', 'substr(la.last_verified_at, 1, 10)', '?'),
    'CAST(julianday(?) - julianday(substr(la.last_verified_at, 1, 10)) AS INTEGER)'
  );

  const prefUpsertMssql = buildUpsertSql('mssql', {
    table: 'user_preferences',
    columns: ['user_id', 'preference_key', 'preference_value', 'updated_at'],
    conflictColumns: ['user_id', 'preference_key'],
  });
  assert.match(prefUpsertMssql.sql, /^MERGE \[dbo\]\.\[user_preferences\] WITH \(HOLDLOCK\)/);
  assert.ok(prefUpsertMssql.sql.endsWith(';'));

  const auditPagedMssql = paginateQuery('mssql', 'SELECT a.id FROM audit_logs a WHERE 1=1', {
    orderBy: 'a.id DESC',
    limit: 150,
    offset: 0,
  });
  assert.match(auditPagedMssql.sql, /ORDER BY a\.id DESC OFFSET \? ROWS FETCH NEXT \? ROWS ONLY$/);

  // Verify async assetImportService row evaluation via IDatabaseProvider on SQLite
  const evalResult = await evaluateAssetImportRows(1, [
    {
      name: 'Parity Test Laptop',
      category_code: 'LAPTOP',
      site_code: 'BLR-HQ',
      acquisition_cost: '75000',
      acquisition_date: '2026-01-15',
    },
  ]);
  assert.equal(evalResult.summary.totalRows, 1);
  assert.equal(evalResult.previewRows.length, 1);

  // Verify Wave 4 ANSI ROW_NUMBER() latest verification join executes cleanly on SQLite
  const latestAssetVerifications = await activeDb.queryAll<any>(
    `SELECT a.id, latest_pv.verified_at as last_verified_at, latest_pv.condition_verified as last_verified_condition
     FROM assets a
     LEFT JOIN (
       SELECT asset_id, verified_at, condition_verified,
              ROW_NUMBER() OVER (PARTITION BY asset_id ORDER BY verified_at DESC, id DESC) AS rn
       FROM physical_verifications
       WHERE verification_type != 'EMPLOYEE_SELF_DECLARATION'
     ) latest_pv ON latest_pv.asset_id = a.id AND latest_pv.rn = 1
     ORDER BY CASE WHEN latest_pv.verified_at IS NULL THEN 0 ELSE 1 END ASC, a.id ASC
     LIMIT 5`
  );
  assert.ok(Array.isArray(latestAssetVerifications));
});

