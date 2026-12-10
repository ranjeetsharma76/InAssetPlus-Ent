import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getGridStorageKeys,
  applyGridSearchAndFilters,
  applyGridSort,
  sanitizeSavedViews,
  createSavedView,
  formatFilterDisplayValue,
  buildCsvString,
  type GridColumnSpec,
} from '../src/components/grid/gridEngine.ts';
import {
  getAsset360Tabs,
  getAssetStatusMeta,
  getVerificationStatusMeta,
  getCoverageStatusMeta,
  computeAsset360Valuation,
} from '../src/pages/asset360Model.ts';

interface SampleAssetRow {
  id: number;
  asset_number: string;
  name: string;
  asset_domain: string;
  netBookValue: number;
  acquisition_date: string;
  verification_status: string;
}

const SAMPLE_COLUMNS: GridColumnSpec<SampleAssetRow>[] = [
  { id: 'asset_number', label: 'Asset Number', filterType: 'text', pinned: 'left' },
  { id: 'name', label: 'Asset Name', filterType: 'text' },
  { id: 'asset_domain', label: 'Domain', filterType: 'select' },
  { id: 'netBookValue', label: 'Net Book Value', filterType: 'numberRange' },
  { id: 'acquisition_date', label: 'Acquisition Date', filterType: 'dateRange' },
  { id: 'verification_status', label: 'Verification', filterType: 'select' },
  { id: 'actions', label: 'Actions' },
];

const SAMPLE_ROWS: SampleAssetRow[] = [
  {
    id: 1,
    asset_number: 'AST-001',
    name: 'Dell Precision 5680, 32GB',
    asset_domain: 'ITAM',
    netBookValue: 185000,
    acquisition_date: '2025-04-15',
    verification_status: 'VERIFIED',
  },
  {
    id: 2,
    asset_number: 'AST-002',
    name: 'CNC Hydraulic Press "Alpha"',
    asset_domain: 'EAM',
    netBookValue: 1450000,
    acquisition_date: '2024-08-10',
    verification_status: 'OVERDUE',
  },
  {
    id: 3,
    asset_number: 'AST-003',
    name: 'Cisco Catalyst 9300 Switch',
    asset_domain: 'ITAM',
    netBookValue: 72000,
    acquisition_date: '2025-11-01',
    verification_status: 'DISCREPANCY',
  },
];

test('Wave 7C — Enterprise DataGrid 2.0 filtering, sorting, per-user saved views, and selected-row CSV export', () => {
  // 1. User-isolated storage keys prevent cross-user leakage while keeping backward-compatible prefixes
  const keysUserA = getGridStorageKeys(101, 'unified_base_register_v2');
  const keysUserB = getGridStorageKeys(202, 'unified_base_register_v2');
  assert.notEqual(keysUserA.prefix, keysUserB.prefix);
  assert.equal(keysUserA.visible, 'inasset_grid_101_unified_base_register_v2_visible');
  assert.equal(keysUserA.savedViews, 'inasset_grid_101_unified_base_register_v2_saved_views');
  assert.equal(keysUserA.density, 'inasset_grid_101_unified_base_register_v2_density');
  assert.equal(keysUserA.pinned, 'inasset_grid_101_unified_base_register_v2_pinned');

  // 2. Multi-value select (pipe syntax for built-in presets), numberRange, dateRange & global search
  const exceptions = applyGridSearchAndFilters(
    SAMPLE_ROWS,
    SAMPLE_COLUMNS,
    SAMPLE_COLUMNS,
    '',
    { verification_status: 'OVERDUE|DISCREPANCY' }
  );
  assert.deepEqual(
    exceptions.map((r) => r.asset_number),
    ['AST-002', 'AST-003']
  );

  const highValueItam = applyGridSearchAndFilters(
    SAMPLE_ROWS,
    SAMPLE_COLUMNS,
    SAMPLE_COLUMNS,
    'dell',
    { asset_domain: 'ITAM', netBookValue: '100000~500000', acquisition_date: '2025-01-01~2025-12-31' }
  );
  assert.deepEqual(
    highValueItam.map((r) => r.asset_number),
    ['AST-001']
  );

  // 3. Deterministic numeric descending & ascending sorting
  const sortedDesc = applyGridSort(SAMPLE_ROWS, SAMPLE_COLUMNS, 'netBookValue', 'desc');
  assert.deepEqual(
    sortedDesc.map((r) => r.asset_number),
    ['AST-002', 'AST-001', 'AST-003']
  );

  // 4. Saved view creation & sanitization prunes stale/removed column IDs safely
  const validIds = new Set(SAMPLE_COLUMNS.map((c) => c.id));
  const createdView = createSavedView('Plant Audit Exceptions', {
    globalSearch: '',
    columnFilters: { verification_status: 'OVERDUE|DISCREPANCY', ignored: '' },
    sortField: 'netBookValue',
    sortDirection: 'desc',
    visibleColumnIds: ['asset_number', 'name', 'netBookValue'],
    columnOrder: ['asset_number', 'name', 'netBookValue'],
    pinnedColumnIds: ['asset_number'],
    density: 'compact',
  });
  const sanitized = sanitizeSavedViews(
    [
      {
        ...createdView,
        columnFilters: { ...createdView.columnFilters, stale_column: 'abc' },
        visibleColumnIds: ['asset_number', 'removed_col'],
      },
      { id: '', name: 'Malformed' },
    ],
    validIds
  );
  assert.equal(sanitized.length, 1);
  assert.deepEqual(sanitized[0].columnFilters, { verification_status: 'OVERDUE|DISCREPANCY' });
  assert.deepEqual(sanitized[0].visibleColumnIds, ['asset_number']);
  assert.equal(sanitized[0].density, 'compact');
  assert.equal(formatFilterDisplayValue('100000~'), '≥ 100000');
  assert.equal(formatFilterDisplayValue('OVERDUE|DISCREPANCY'), 'OVERDUE, DISCREPANCY');

  // 5. Selected-row CSV export omits actions column and escapes commas/quotes per RFC-4180
  const csv = buildCsvString(SAMPLE_COLUMNS, [SAMPLE_ROWS[0], SAMPLE_ROWS[1]]);
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0].includes('Actions'), false);
  assert.equal(lines[1].includes('"Dell Precision 5680, 32GB"'), true);
  assert.equal(lines[2].includes('"CNC Hydraulic Press ""Alpha"""'), true);
});

test('Wave 7D — Asset 360 workspace RBAC portal isolation, valuation math, and theme/component integrity', () => {
  // 1. Portal-scoped employee view MUST hide Finance, Depreciation, Documents, and Audit tabs
  const portalTabs = getAsset360Tabs({
    portalScoped: true,
    custodyCount: 2,
    activeProfileRevision: 3,
    documentsCount: 5,
    verificationsCount: 1,
    auditLogsCount: 12,
  });
  assert.deepEqual(
    portalTabs.map((t) => t.id),
    ['overview', 'custody', 'verification']
  );

  // 2. Full enterprise view exposes all 7 Asset 360 workspace tabs
  const fullTabs = getAsset360Tabs({
    portalScoped: false,
    custodyCount: 2,
    activeProfileRevision: 3,
    documentsCount: 5,
    verificationsCount: 1,
    auditLogsCount: 12,
  });
  assert.deepEqual(
    fullTabs.map((t) => t.id),
    ['overview', 'custody', 'financials', 'depreciation', 'documents', 'verification', 'audit']
  );
  assert.equal(fullTabs.find((t) => t.id === 'financials')?.count, 'Rev 3');

  // 3. Non-hue-only status & coverage tone mapping
  assert.equal(getAssetStatusMeta('IN_USE').tone, 'success');
  assert.equal(getAssetStatusMeta('DISPOSED').tone, 'danger');
  assert.equal(getVerificationStatusMeta('OVERDUE').tone, 'danger');
  assert.equal(getCoverageStatusMeta(15, 'AMC Expired')?.tone, 'warning');
  assert.equal(getCoverageStatusMeta(-5, 'AMC Expired')?.label, 'AMC Expired');

  // 4. Authoritative Asset 360 valuation computation
  const val = computeAsset360Valuation(
    { acquisition_cost: 200000, approvedAdjustmentsTotal: 15000 },
    { depreciable_cost: 200000 },
    { accumulatedDepreciation: 50000, netBookValue: 165000 }
  );
  assert.equal(val.acquisitionCost, 200000);
  assert.equal(val.accumulatedDepreciation, 50000);
  assert.equal(val.netBookValue, 165000);
  assert.equal(val.depreciatedPercent, 25);

  // 5. Source integrity checks across upgraded Batch 2 components (zero !important hacks, zero competing ThemeProvider, preserved endpoints)
  const root = process.cwd();
  const registerSrc = fs.readFileSync(path.join(root, 'src/pages/AssetRegisterView.tsx'), 'utf8');
  const detailSrc = fs.readFileSync(path.join(root, 'src/pages/AssetDetailView.tsx'), 'utf8');
  const gridSrc = fs.readFileSync(path.join(root, 'src/components/grid/InAssetDataGrid.tsx'), 'utf8');

  assert.equal(registerSrc.includes("'Unified Asset Register'"), true);
  assert.equal(registerSrc.includes("'Valuation Register'"), true);
  assert.equal(registerSrc.includes('EnterpriseStatusIndicator'), true);
  assert.equal(registerSrc.includes('builtInViews={builtInViews}'), true);

  assert.equal(detailSrc.includes('EnterpriseDialog'), true);
  assert.equal(detailSrc.includes('EnterpriseTabs'), true);
  assert.equal(detailSrc.includes('/api/assets/${assetId}'), true);
  assert.equal(detailSrc.includes('/api/financials/asset/${assetId}/profiles'), true);
  assert.equal(detailSrc.includes('/api/documents/upload'), true);

  for (const src of [registerSrc, detailSrc, gridSrc]) {
    assert.equal(src.includes('!important'), false, 'Must not contain !important CSS hacks');
    assert.equal(src.includes('createContext'), false, 'Must not introduce competing theme providers');
  }
});
