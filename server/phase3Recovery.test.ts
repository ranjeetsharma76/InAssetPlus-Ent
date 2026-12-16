import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SQLITE_BASELINE_UP_SQL } from './database/baselineSchema.ts';
import { SqliteDatabaseProvider } from './database/sqliteProvider.ts';
import { DatabaseProviderUnavailableError, IDatabaseProvider, ITransactionContext, SqlParam } from './database/types.ts';
import { loadValuationContextForAssetsAsync, resolveAssetValuationAsOf } from './valuationService.ts';
import { evaluateAssetImportRows, executeValidatedAssetImport } from './assetImportService.ts';
import { AuthenticatedUser, HttpError } from './authHelpers.ts';

function createIsolatedBaselineDb(): { dbPath: string; tmpDir: string; rawDb: DatabaseSync; provider: SqliteDatabaseProvider } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-p3-recovery-'));
  const dbPath = path.join(tmpDir, 'isolated.db');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');
  for (const stmt of SQLITE_BASELINE_UP_SQL) {
    rawDb.exec(stmt);
  }
  const now = '2026-01-01T00:00:00.000Z';

  // Seed minimal reference data for two isolated companies
  rawDb.prepare(`INSERT INTO currency_codes (code, name, minor_unit, is_active) VALUES ('INR', 'Indian Rupee', 2, 1)`).run();
  rawDb.prepare(`INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at) VALUES (1, 'CMP1', 'Company One', 'Company One Pvt Ltd', 'INR', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO companies (id, code, name, legal_name, base_currency_code, is_active, created_at, updated_at) VALUES (2, 'CMP2', 'Company Two', 'Company Two Pvt Ltd', 'INR', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO financial_books (id, company_id, book_code, book_name, book_type, currency_code, financial_year_start_month, is_active, created_at, updated_at) VALUES (1, 1, 'STAT-BOOK', 'Statutory Book', 'STATUTORY', 'INR', 4, 1, ?, ?)`).run(now, now);

  rawDb.prepare(`INSERT INTO users (id, company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at) VALUES (1, NULL, 'admin_test', 'Test Admin', 'hash', 'Administrator', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO users (id, company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at) VALUES (2, 1, 'finance_c1', 'Finance C1', 'hash', 'Finance', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO users (id, company_id, username, display_name, password_hash, role_code, is_active, created_at, updated_at) VALUES (3, 1, 'viewer_c1', 'Viewer C1', 'hash', 'Viewer', 1, ?, ?)`).run(now, now);

  rawDb.prepare(`INSERT INTO sites (id, company_id, code, name, is_active, created_at, updated_at) VALUES (1, 1, 'BLR-HQ', 'Bangalore HQ', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO sites (id, company_id, code, name, is_active, created_at, updated_at) VALUES (2, 2, 'MUM-HQ', 'Mumbai HQ', 1, ?, ?)`).run(now, now);

  rawDb.prepare(`INSERT INTO departments (id, company_id, code, name, is_active, created_at, updated_at) VALUES (1, 1, 'ENG', 'Engineering', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO employees (id, company_id, employee_number, first_name, last_name, display_name, email, department_id, site_id, employment_status, created_at, updated_at) VALUES (1, 1, 'EMP001', 'Asha', 'Rao', 'Asha Rao', 'asha@cmp1.example', 1, 1, 'ACTIVE', ?, ?)`).run(now, now);

  rawDb.prepare(`INSERT INTO asset_categories (id, code, name, is_active, created_at, updated_at) VALUES (1, 'LAPTOP', 'Laptops', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO asset_classes (id, scope_company_id, code, name, default_useful_life_months, default_residual_percent, default_book_method, is_active, created_at, updated_at) VALUES (1, NULL, 'IT-COMP', 'Computers', 36, '5', 'SLM', 1, ?, ?)`).run(now, now);
  rawDb.prepare(`INSERT INTO category_accounting_class_mappings (category_id, asset_class_id, is_default) VALUES (1, 1, 1)`).run();
  rawDb.prepare(`INSERT INTO vendors (id, scope_company_id, vendor_code, name, legal_name, is_active, created_at, updated_at) VALUES (1, NULL, 'VND-DELL', 'Dell India', 'Dell International Services India', 1, ?, ?)`).run(now, now);

  const provider = new SqliteDatabaseProvider(rawDb, dbPath);
  return { dbPath, tmpDir, rawDb, provider };
}

function makeMockMssqlProvider(handlers: {
  queryAll?: (sql: string, params?: SqlParam[]) => Promise<any[]>;
  queryOne?: (sql: string, params?: SqlParam[]) => Promise<any>;
  execute?: (sql: string, params?: SqlParam[]) => Promise<any>;
  executeInsert?: (sql: string, params?: SqlParam[]) => Promise<number | null>;
}): IDatabaseProvider {
  const txCtx: ITransactionContext = {
    dialect: 'mssql',
    queryAll: async (sql, params) => (handlers.queryAll ? handlers.queryAll(sql, params) : []),
    queryOne: async (sql, params) => (handlers.queryOne ? handlers.queryOne(sql, params) : undefined),
    execute: async (sql, params) =>
      handlers.execute ? handlers.execute(sql, params) : { rowsAffected: 0 },
    executeInsert: async (sql, params) => (handlers.executeInsert ? handlers.executeInsert(sql, params) : 1),
    execBatch: async () => {},
    withTransaction: async (fn) => fn(txCtx),
  };

  return {
    name: 'mock-mssql',
    dialect: 'mssql',
    close: async () => {},
    tableExists: async () => true,
    columnExists: async () => true,
    indexExists: async () => true,
    listTables: async () => [],
    healthCheck: async () => ({
      dialect: 'mssql',
      connected: true,
      version: 'SQL Server 2022 (Mock)',
      databaseName: 'AssetPlus_Mock',
      latencyMs: 1,
      tableCount: 66,
    }),
    queryAll: txCtx.queryAll,
    queryOne: txCtx.queryOne,
    execute: txCtx.execute,
    executeInsert: txCtx.executeInsert,
    execBatch: txCtx.execBatch,
    withTransaction: txCtx.withTransaction,
  };
}

const ADMIN_USER: AuthenticatedUser = {
  id: 1,
  username: 'admin_test',
  display_name: 'Test Admin',
  role_code: 'Administrator',
  company_id: null,
  employee_id: null,
  authz: {
    userId: 1,
    authzVersion: 1,
    isGlobalAdmin: true,
    globalPermissions: new Set(['assets.import', 'assets.create', 'assets.read']),
    companyPermissions: new Map(),
    sitePermissions: new Map(),
    companySiteMap: new Map(),
    authorizedCompanyIds: new Set([1, 2]),
    companyWideCompanyIds: new Set([1, 2]),
    assignments: [],
    workflowDelegations: [],
    allEffectivePermissions: new Set(['assets.import', 'assets.create', 'assets.read']),
    directEffectivePermissions: new Set(['assets.import', 'assets.create', 'assets.read']),
    maxGlobalRank: 100,
    maxDelegationRank: 100,
    maxCompanyRank: new Map(),
    maxSiteRank: new Map(),
  },
};

const FINANCE_C1_USER: AuthenticatedUser = {
  id: 2,
  username: 'finance_c1',
  display_name: 'Finance C1',
  role_code: 'Finance',
  company_id: 1,
  employee_id: null,
  authz: {
    userId: 2,
    authzVersion: 1,
    isGlobalAdmin: false,
    globalPermissions: new Set(),
    companyPermissions: new Map([[1, new Set(['assets.import', 'assets.create', 'assets.read'])]]),
    sitePermissions: new Map(),
    companySiteMap: new Map(),
    authorizedCompanyIds: new Set([1]),
    companyWideCompanyIds: new Set([1]),
    assignments: [],
    workflowDelegations: [],
    allEffectivePermissions: new Set(['assets.import', 'assets.create', 'assets.read']),
    directEffectivePermissions: new Set(['assets.import', 'assets.create', 'assets.read']),
    maxGlobalRank: 0,
    maxDelegationRank: 0,
    maxCompanyRank: new Map([[1, 50]]),
    maxSiteRank: new Map(),
  },
};

const VIEWER_C1_USER: AuthenticatedUser = {
  id: 3,
  username: 'viewer_c1',
  display_name: 'Viewer C1',
  role_code: 'Viewer',
  company_id: 1,
  employee_id: null,
  authz: {
    userId: 3,
    authzVersion: 1,
    isGlobalAdmin: false,
    globalPermissions: new Set(),
    companyPermissions: new Map([[1, new Set(['assets.read'])]]),
    sitePermissions: new Map(),
    companySiteMap: new Map(),
    authorizedCompanyIds: new Set([1]),
    companyWideCompanyIds: new Set([1]),
    assignments: [],
    workflowDelegations: [],
    allEffectivePermissions: new Set(['assets.read']),
    directEffectivePermissions: new Set(['assets.read']),
    maxGlobalRank: 0,
    maxDelegationRank: 0,
    maxCompanyRank: new Map([[1, 10]]),
    maxSiteRank: new Map(),
  },
};

test('Step 2 static audit: all disposalBuybackRoutes.ts valuation calls supply explicit profiles, disposal, and adjustments', () => {
  // The routes were split into server/routes/disposalBuybackRoutes/ (audit A-14): audit every file
  const splitDir = path.resolve(process.cwd(), 'server/routes/disposalBuybackRoutes');
  const src = [path.resolve(process.cwd(), 'server/routes/disposalBuybackRoutes.ts')]
    .concat(fs.existsSync(splitDir) ? fs.readdirSync(splitDir).sort().map((f) => path.join(splitDir, f)) : [])
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
  const calls = [...src.matchAll(/resolveAssetValuationAsOf\([\s\S]*?\}\);/g)];
  assert.equal(calls.length, 8, 'Expected 8 resolveAssetValuationAsOf call sites in disposalBuybackRoutes.ts (6 core + 2 multi-book)');
  for (const [idx, match] of calls.entries()) {
    const block = match[0];
    assert.match(block, /\bprofiles\b/, `Call site #${idx + 1} must pass profiles explicitly`);
    assert.match(block, /\bdisposal\s*:/, `Call site #${idx + 1} must pass disposal explicitly`);
    assert.match(block, /\badjustments\s*:/, `Call site #${idx + 1} must pass adjustments explicitly`);
  }
});

test('Step 2 valuation provider isolation: works via mocked MSSQL provider with disposal & adjustments, and when absent', async () => {
  const queriedTables: string[] = [];

  const mssqlProvider = makeMockMssqlProvider({
    queryAll: async (sql) => {
      if (sql.includes('FROM asset_financial_profiles')) {
        queriedTables.push('asset_financial_profiles');
        return [
          {
            id: 101,
            company_id: 1,
            asset_id: 90001,
            financial_book_id: 1,
            profile_revision: 1,
            capitalization_date: '2025-04-01',
            in_service_date: '2025-04-01',
            capitalization_basis: 'CAPITALIZED',
            depreciable_cost: '120000.00',
            currency_code: 'INR',
            residual_value: '0.00',
            useful_life_months: 36,
            book_method: 'SLM',
            depreciation_start_convention: 'FULL_MONTH',
            depreciation_rounding: 'PER_PERIOD',
            effective_from: '2025-04-01',
          },
          {
            id: 102,
            company_id: 1,
            asset_id: 90002,
            financial_book_id: 1,
            profile_revision: 1,
            capitalization_date: '2025-04-01',
            in_service_date: '2025-04-01',
            capitalization_basis: 'CAPITALIZED',
            depreciable_cost: '120000.00',
            currency_code: 'INR',
            residual_value: '0.00',
            useful_life_months: 36,
            book_method: 'SLM',
            depreciation_start_convention: 'FULL_MONTH',
            depreciation_rounding: 'PER_PERIOD',
            effective_from: '2025-04-01',
          },
        ];
      }
      if (sql.includes('FROM asset_disposals')) {
        queriedTables.push('asset_disposals');
        return [
          {
            id: 501,
            asset_id: 90001,
            disposal_number: 'DSP-90001',
            disposal_type: 'SALE',
            disposal_date: '2025-09-30',
            status: 'RECORDED',
            gross_book_value: '120000.00',
            accumulated_depreciation: '20000.00',
            net_book_value: '100000.00',
            sale_proceeds: '95000.00',
            disposal_expenses: '0.00',
            profit_loss_amount: '-5000.00',
          },
        ];
      }
      if (sql.includes('FROM financial_adjustments')) {
        queriedTables.push('financial_adjustments');
        return [
          {
            id: 701,
            asset_id: 90001,
            adjustment_type: 'IMPAIRMENT',
            signed_amount: '-5000.00',
            status: 'APPROVED',
            period_start: '2025-04-01',
            period_end: '2025-09-30',
            close_status: 'APPROVED',
          },
        ];
      }
      return [];
    },
  });

  const ctx = await loadValuationContextForAssetsAsync([90001, 90002], mssqlProvider);
  assert.deepEqual(queriedTables, ['asset_financial_profiles', 'asset_disposals', 'financial_adjustments']);

  // Asset 90001: has disposal on 2025-09-30 and approved -5000 adjustment on 2025-09-30
  const assetWithDisposal = { id: 90001, company_id: 1, acquisition_cost: '120000.00', currency_code: 'INR', status: 'DISPOSED' };
  const valDisposed = resolveAssetValuationAsOf(assetWithDisposal, '2026-03-31', {
    profiles: ctx.profilesByAssetId.get(90001) ?? [],
    disposal: ctx.disposalsByAssetId.get(90001) ?? null,
    adjustments: ctx.adjustmentsByAssetId.get(90001) ?? [],
  });
  assert.equal(valDisposed.isDisposedAsOf, true);
  assert.equal(valDisposed.effectiveCalculationDate, '2025-09-30');
  assert.equal(valDisposed.approvedAdjustmentsTotal, -5000);
  assert.equal(valDisposed.netBookValue, 0, 'Disposed asset carrying NBV must be 0');
  assert.ok((valDisposed.netBookValueAtDisposal ?? 0) > 0, 'Pre-disposal NBV at cutoff must be captured');

  // Asset 90002: explicitly no disposal (null) and empty adjustments ([])
  const assetActive = { id: 90002, company_id: 1, acquisition_cost: '120000.00', currency_code: 'INR', status: 'IN_USE' };
  const valActive = resolveAssetValuationAsOf(assetActive, '2026-03-31', {
    profiles: ctx.profilesByAssetId.get(90002) ?? [],
    disposal: ctx.disposalsByAssetId.get(90002) ?? null,
    adjustments: ctx.adjustmentsByAssetId.get(90002) ?? [],
  });
  assert.equal(valActive.isDisposedAsOf, false);
  assert.equal(valActive.approvedAdjustmentsTotal, 0);
  assert.equal(valActive.accumulatedDepreciation, 39999.96); // PER_PERIOD rounding: 12 * 3333.33
  assert.equal(valActive.netBookValue, 80000.04);
});

test('Step 2 provider-unavailable error propagation: loadValuationContextForAssetsAsync propagates DatabaseProviderUnavailableError', async () => {
  const unavailableProvider = makeMockMssqlProvider({
    queryAll: async () => {
      throw new DatabaseProviderUnavailableError('Configured SQL Server database is unreachable', 'mssql');
    },
  });

  await assert.rejects(
    async () => loadValuationContextForAssetsAsync([1], unavailableProvider),
    (err: any) => err instanceof DatabaseProviderUnavailableError && err.configuredDialect === 'mssql'
  );
});

test('Step 3 bulk import execution: isolated persistence, field mapping, duplicates, unsupported Stage-2 validation, rollback, tenant isolation & provider errors', async () => {
  const { tmpDir, rawDb, provider } = createIsolatedBaselineDb();
  try {
    // 1. Valid import execution persists assets, asset_financial_profiles, asset_custody_events, sequences & audit_logs
    const validRows = [
      {
        AssetName: 'ThinkPad X1 Carbon Gen 12',
        Description: 'Executive Engineering Laptop',
        BarcodeNo: 'TAG-X1-001',
        SerialNumber: 'SN-X1-001',
        Manufacturer: 'Lenovo',
        Model: 'X1 Carbon',
        Level1Category: 'LAPTOP',
        Branch: 'BLR-HQ',
        DepartmentName: 'ENG',
        EmployeeId: 'EMP001',
        Seller: 'VND-DELL',
        PONumber: 'PO-2026-001',
        PurchasedPrice: '150000',
        PurchasedDate: '2026-01-10',
        BookMethod: 'SLM',
        LifeSpan: '36',
        SalvageValue: '7500',
        'Main Location': 'Tower A',
        'Sub Location': 'Floor 3',
        'Phy Location': 'Bay 14',
        WorkingStatus: 'Working',
      },
    ];

    const preview = await evaluateAssetImportRows(1, validRows, provider);
    assert.equal(preview.summary.validNewCount, 1);
    assert.equal(preview.summary.errorCount, 0);

    const execRes = await executeValidatedAssetImport(FINANCE_C1_USER, 1, validRows, { filename: 'q1_assets.csv' }, provider);
    assert.equal(execRes.success, true);
    assert.equal(execRes.importedCount, 1);
    assert.equal(execRes.assetNumbers.length, 1);
    assert.equal(execRes.assetNumbers[0], 'INA-CMP1-000001');

    const persistedAsset = await provider.queryOne<any>('SELECT * FROM assets WHERE asset_number = ?', ['INA-CMP1-000001']);
    assert.ok(persistedAsset);
    assert.equal(persistedAsset.company_id, 1);
    assert.equal(persistedAsset.asset_tag, 'TAG-X1-001');
    assert.equal(persistedAsset.current_location_text, 'Tower A > Floor 3 > Bay 14');
    assert.equal(persistedAsset.status, 'IN_USE');
    assert.equal(persistedAsset.condition_code, 'GOOD');

    const persistedProfile = await provider.queryOne<any>('SELECT * FROM asset_financial_profiles WHERE asset_id = ?', [persistedAsset.id]);
    assert.ok(persistedProfile);
    assert.equal(persistedProfile.depreciable_cost, '150000.00');
    assert.equal(persistedProfile.residual_value, '7500.00');
    assert.equal(persistedProfile.useful_life_months, 36);

    const custodyRow = await provider.queryOne<any>('SELECT * FROM asset_custody_events WHERE asset_id = ?', [persistedAsset.id]);
    assert.ok(custodyRow);
    assert.equal(custodyRow.to_employee_id, 1);

    const auditRow = await provider.queryOne<any>("SELECT * FROM audit_logs WHERE target_type = 'ASSET' AND target_id = ?", [persistedAsset.id]);
    assert.ok(auditRow);
    assert.equal(auditRow.event_type, 'ASSET_REGISTERED');

    // 2. Duplicate detection against DB rejects re-import and does NOT report success:true
    const dupExec = await executeValidatedAssetImport(FINANCE_C1_USER, 1, validRows, { filename: 'dup.csv' }, provider);
    assert.equal(dupExec.success, false);
    assert.equal(dupExec.importedCount, 0);
    assert.equal(dupExec.duplicateCount, 1);

    // 3. Unsupported Stage-2 fields return explicit validation errors in BOTH preview and execution (never silently dropped)
    const unsupportedRow = [
      {
        AssetName: 'Stage 2 Feature Laptop',
        Level1Category: 'LAPTOP',
        Branch: 'BLR-HQ',
        PurchasedPrice: '90000',
        PurchasedDate: '2026-01-15',
        CustomerAssetNo: 'CUST-999',
        CostCenter: 'CC-RND-01',
        GLAccount: '140010 - IT Hardware',
        Quantity: '3',
        AccumulatedDepreciation: '12000',
      },
    ];
    const unsupportedPreview = await evaluateAssetImportRows(1, unsupportedRow, provider);
    assert.equal(unsupportedPreview.summary.errorCount, 1);
    const errFields = unsupportedPreview.previewRows[0].errors.map((e) => e.field);
    assert.ok(errFields.includes('CustomerAssetNo'));
    assert.ok(errFields.includes('CostCenter'));
    assert.ok(errFields.includes('GLAccount'));
    assert.ok(errFields.includes('Quantity'));
    assert.ok(errFields.includes('AccumulatedDepreciation'));

    const unsupportedExec = await executeValidatedAssetImport(FINANCE_C1_USER, 1, unsupportedRow, {}, provider);
    assert.equal(unsupportedExec.success, false);
    assert.equal(unsupportedExec.importedCount, 0);
    assert.equal(unsupportedExec.errorCount, 1);

    // 4. Invalid master references rejected consistently
    const invalidRefExec = await executeValidatedAssetImport(
      FINANCE_C1_USER,
      1,
      [{ AssetName: 'Bad Site Asset', Level1Category: 'LAPTOP', Branch: 'NONEXISTENT', PurchasedPrice: '50000' }],
      {},
      provider
    );
    assert.equal(invalidRefExec.success, false);
    assert.equal(invalidRefExec.errorCount, 1);

    // 5. Permissions & Tenant Isolation: Viewer blocked (403); Company 1 user blocked on Company 2 (403)
    await assert.rejects(
      async () => executeValidatedAssetImport(VIEWER_C1_USER, 1, validRows, {}, provider),
      (err: any) => err instanceof HttpError && err.status === 403
    );
    await assert.rejects(
      async () => executeValidatedAssetImport(FINANCE_C1_USER, 2, validRows, {}, provider),
      (err: any) => err instanceof HttpError && err.status === 403
    );

    // 6. Transaction Rollback on mid-batch persistence failure leaves zero partial rows
    const beforeCount = (await provider.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM assets'))?.cnt ?? 0;
    let insertCalls = 0;
    const failingTxProvider: IDatabaseProvider = {
      name: 'failing-tx-sqlite',
      dialect: 'sqlite',
      close: () => provider.close(),
      tableExists: (t) => provider.tableExists(t),
      columnExists: (t, c) => provider.columnExists(t, c),
      indexExists: (t, i) => provider.indexExists(t, i),
      listTables: () => provider.listTables(),
      healthCheck: () => provider.healthCheck(),
      queryAll: (s, p) => provider.queryAll(s, p),
      queryOne: (s, p) => provider.queryOne(s, p),
      execute: (s, p) => provider.execute(s, p),
      executeInsert: (s, p) => provider.executeInsert(s, p),
      execBatch: (s) => provider.execBatch(s),
      withTransaction: async (fn) =>
        provider.withTransaction(async (tx) => {
          const wrappedTx: ITransactionContext = {
            dialect: tx.dialect,
            queryAll: (s, p) => tx.queryAll(s, p),
            queryOne: (s, p) => tx.queryOne(s, p),
            execute: (s, p) => tx.execute(s, p),
            execBatch: (s) => tx.execBatch(s),
            withTransaction: (nested) => tx.withTransaction(nested),
            executeInsert: async (s, p) => {
              insertCalls++;
              if (insertCalls === 2) {
                throw new Error('Simulated persistence failure on second row');
              }
              return tx.executeInsert(s, p);
            },
          };
          return fn(wrappedTx);
        }),
    };

    await assert.rejects(
      async () =>
        executeValidatedAssetImport(
          ADMIN_USER,
          1,
          [
            { AssetName: 'Rollback Row 1', Level1Category: 'LAPTOP', Branch: 'BLR-HQ', PurchasedPrice: '50000' },
            { AssetName: 'Rollback Row 2', Level1Category: 'LAPTOP', Branch: 'BLR-HQ', PurchasedPrice: '60000' },
          ],
          {},
          failingTxProvider
        ),
      /Simulated persistence failure/
    );
    const afterCount = (await provider.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM assets'))?.cnt ?? 0;
    assert.equal(afterCount, beforeCount, 'Transaction rollback must leave zero partial asset inserts');

    // 7. Provider-unavailable error propagates cleanly (never masked)
    const unavailableProvider = makeMockMssqlProvider({
      queryOne: async () => {
        throw new DatabaseProviderUnavailableError('SQL Server unavailable during import', 'mssql');
      },
    });
    await assert.rejects(
      async () => executeValidatedAssetImport(ADMIN_USER, 1, validRows, {}, unavailableProvider),
      (err: any) => err instanceof DatabaseProviderUnavailableError
    );
  } finally {
    rawDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
