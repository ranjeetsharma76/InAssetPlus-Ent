import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STANDARD_MODULE_HEADINGS,
  buildConsolidatedSidebarSections,
  isConsolidatedItemActive,
  resolveBreadcrumbTrail,
} from '../src/lib/sidebarConfig.ts';
import {
  HUB_APP_MAP,
  getDefaultAppAccessForRole,
  resolveAppForTab,
} from '../src/lib/hubApps.ts';
import {
  buildWorkspaceHash,
  parseWorkspaceHash,
} from '../src/lib/workspaceRouting.ts';
import {
  ENTERPRISE_PALETTES,
  buildThemeCssVariables,
  computeContrastRatio,
  normalizeAppearanceMode,
  validateSafeHexColor,
} from '../shared/enterpriseTheme.ts';
import {
  getUserPrefsStorageKey,
  resolveAppearanceMode,
} from '../src/lib/theme.ts';

test('Wave 7A Check 1: consolidated 5-section navigation, standardized naming, RBAC scoping, route preservation & breadcrumbs', () => {
  const adminApps = getDefaultAppAccessForRole('Administrator');
  const sections = buildConsolidatedSidebarSections({
    allowedApps: adminApps,
    counts: {
      assetCount: 120,
      itamAssetCount: 70,
      eamAssetCount: 50,
      pendingCloseCount: 2,
      criticalAlertsCount: 4,
    },
  });

  // 1. Exact 5 consolidated sections in approved order
  assert.deepEqual(
    sections.map((s) => s.title),
    ['WORKSPACE', 'ASSET MANAGEMENT', 'OPERATIONS', 'INTELLIGENCE', 'CONFIGURATION']
  );

  // 2. Exact canonical navigation labels in workflow order (no duplicate Fixed Assets module)
  const navLabels = sections.flatMap((s) => s.items.map((i) => i.label));
  assert.deepEqual(navLabels, [
    'Home',
    'Action Centre',
    'My Custody',
    'Asset Register',
    'ITAM',
    'EAM',
    'Finance',
    'CAPEX & Budget',
    'Procurement',
    'Contracts',
    'Verification',
    'Reports & Analytics',
    'Governance',
    'Master Data',
    'Administration',
  ]);
  assert.ok(!navLabels.includes('Fixed Assets'), 'Must not duplicate Finance/Asset Register with Fixed Assets');

  // 3. Verify standardized workspace headings
  assert.equal(STANDARD_MODULE_HEADINGS.home.workspaceHeading, 'Enterprise Asset Hub');
  assert.equal(STANDARD_MODULE_HEADINGS.assetRegister.workspaceHeading, 'Unified Asset Register');
  assert.equal(STANDARD_MODULE_HEADINGS.finance.workspaceHeading, 'Asset Finance & Accounting');
  assert.equal(STANDARD_MODULE_HEADINGS.itam.workspaceHeading, 'IT & Software Asset Management');
  assert.equal(STANDARD_MODULE_HEADINGS.eam.workspaceHeading, 'Enterprise Asset & Maintenance Management');
  assert.equal(STANDARD_MODULE_HEADINGS.procurement.workspaceHeading, 'Asset Procurement Management');
  assert.equal(STANDARD_MODULE_HEADINGS.contracts.workspaceHeading, 'Contracts, Warranty & AMC');
  assert.equal(STANDARD_MODULE_HEADINGS.verification.workspaceHeading, 'Physical Asset Verification');
  assert.equal(STANDARD_MODULE_HEADINGS.capexBudget.workspaceHeading, 'CAPEX Planning & Forecasting');
  assert.equal(STANDARD_MODULE_HEADINGS.reportsAnalytics.workspaceHeading, 'Enterprise Reporting & Analytics');
  assert.equal(STANDARD_MODULE_HEADINGS.governance.workspaceHeading, 'Risk, Compliance & Audit');
  assert.equal(STANDARD_MODULE_HEADINGS.masterData.workspaceHeading, 'Enterprise Master Data');
  assert.equal(STANDARD_MODULE_HEADINGS.administration.workspaceHeading, 'Enterprise Administration');

  // 4. Verify all existing Administration, Finance, ITAM, EAM sub-modules are preserved
  const adminItem = sections.flatMap((s) => s.items).find((i) => i.id === 'administration');
  assert.ok(adminItem?.subItems);
  assert.deepEqual(
    adminItem!.subItems!.map((sub) => sub.tab),
    [
      'admin-users',
      'admin-appearance',
      'admin-secrets',
      'admin-backup',
      'admin-db-migration',
      'admin-automation',
    ]
  );

  // 5. Role-aware RBAC filtering
  const financeApps = getDefaultAppAccessForRole('Finance');
  const financeSections = buildConsolidatedSidebarSections({
    allowedApps: financeApps,
    counts: { assetCount: 10, pendingCloseCount: 1, criticalAlertsCount: 0 },
  });
  const financeLabels = financeSections.flatMap((s) => s.items.map((i) => i.label));
  assert.ok(financeLabels.includes('Finance'));
  assert.ok(!financeLabels.includes('Administration'));
  assert.ok(!financeLabels.includes('Master Data'));
  assert.ok(!financeLabels.includes('Governance'));
  assert.ok(!financeLabels.includes('ITAM'));
  assert.ok(!financeLabels.includes('EAM'));

  const assetMgrApps = getDefaultAppAccessForRole('AssetManager');
  const mgrLabels = buildConsolidatedSidebarSections({
    allowedApps: assetMgrApps,
    counts: { assetCount: 10, pendingCloseCount: 0, criticalAlertsCount: 1 },
  }).flatMap((s) => s.items.map((i) => i.label));
  assert.ok(mgrLabels.includes('Asset Register'));
  assert.ok(mgrLabels.includes('Procurement'));
  assert.ok(mgrLabels.includes('Contracts'));
  assert.ok(mgrLabels.includes('Verification'));
  assert.ok(mgrLabels.includes('CAPEX & Budget'));
  assert.ok(!mgrLabels.includes('Finance'));
  assert.ok(!mgrLabels.includes('Administration'));

  const portalOnlySections = buildConsolidatedSidebarSections({
    allowedApps: ['portal'],
    counts: { assetCount: 0, pendingCloseCount: 0, criticalAlertsCount: 0 },
  });
  assert.deepEqual(
    portalOnlySections.flatMap((s) => s.items.map((i) => i.label)),
    ['My Verification', 'My Assigned Assets']
  );

  const financeOnlyHome = buildConsolidatedSidebarSections({
    allowedApps: ['finance'],
    counts: { assetCount: 0, pendingCloseCount: 0, criticalAlertsCount: 0 },
  })[0]?.items[0];
  assert.equal(financeOnlyHome?.workspace, 'finance');
  assert.equal(financeOnlyHome?.tab, 'fin-overview');

  // 6. Legacy and new routes preserve accessibility & enforce allowedApps RBAC
  assert.equal(resolveAppForTab('procurement'), 'operations');
  assert.equal(resolveAppForTab('contracts'), 'operations');
  assert.equal(resolveAppForTab('action-centre'), 'operations');
  assert.equal(resolveAppForTab('governance'), 'admin');
  assert.equal(resolveAppForTab('admin-automation'), 'admin');
  assert.equal(resolveAppForTab('fin-books'), 'finance');

  assert.deepEqual(parseWorkspaceHash('#operations/procurement', adminApps), {
    workspace: 'operations',
    tab: 'procurement',
    assetId: null,
  });
  assert.deepEqual(parseWorkspaceHash('#operations/asset/42', adminApps), {
    workspace: 'operations',
    tab: 'asset-detail',
    assetId: 42,
  });
  assert.equal(
    parseWorkspaceHash('#admin/admin-backup', financeApps),
    null,
    'Unauthorized user must not resolve restricted admin route'
  );
  assert.equal(buildWorkspaceHash('finance', 'fin-close', null), '#finance/fin-close');
  assert.equal(HUB_APP_MAP.finance.name, 'Asset Finance & Accounting');

  // 7. Active item matching & breadcrumb trail resolution
  const contractsItem = sections.flatMap((s) => s.items).find((i) => i.id === 'contracts')!;
  assert.equal(isConsolidatedItemActive(contractsItem, 'operations', 'platform-shared'), true);
  assert.equal(isConsolidatedItemActive(contractsItem, 'operations', 'contracts'), true);

  const assetDetailTrail = resolveBreadcrumbTrail('operations', 'asset-detail', adminApps, 'AST-001 — CNC Lathe');
  assert.deepEqual(
    assetDetailTrail.map((n) => n.label),
    ['Home', 'Asset Register', 'AST-001 — CNC Lathe']
  );

  const finCloseTrail = resolveBreadcrumbTrail('finance', 'fin-close', adminApps);
  assert.deepEqual(
    finCloseTrail.map((n) => n.label),
    ['Home', 'Finance', 'Financial Year Close']
  );
});

test('Wave 7B Check 2: all 8 palettes x light/dark/system modes, token completeness, preference isolation & WCAG contrast', () => {
  // 1. All 8 enterprise colour palettes preserved
  assert.equal(ENTERPRISE_PALETTES.length, 8);
  assert.deepEqual(
    ENTERPRISE_PALETTES.map((p) => p.name),
    [
      'Classic Enterprise',
      'Midnight Enterprise',
      'Sapphire & Ice',
      'Graphite & Emerald',
      'Oxford Blue & Copper',
      'Indigo & Lavender',
      'Ocean Blue & Turquoise',
      'Platinum & Cobalt',
    ]
  );

  const requiredTokens = [
    '--ap-canvas',
    '--ap-surface',
    '--ap-surface-subtle',
    '--ap-surface-elevated',
    '--ap-surface-hover',
    '--ap-border',
    '--ap-border-strong',
    '--ap-divider',
    '--ap-text',
    '--ap-text-muted',
    '--ap-text-subtle',
    '--ap-primary',
    '--ap-primary-hover',
    '--ap-primary-fg',
    '--ap-header-bg',
    '--ap-header-text',
    '--ap-header-control-bg',
    '--ap-sidebar-bg',
    '--ap-sidebar-text',
    '--ap-sidebar-active',
    '--ap-sidebar-active-fg',
    '--ap-input-bg',
    '--ap-input-border',
    '--ap-table-header-bg',
    '--ap-table-row-hover',
    '--ap-tooltip-bg',
    '--ap-tooltip-text',
    '--ap-success-text',
    '--ap-warning-text',
    '--ap-danger-text',
    '--ap-info-text',
    '--ap-focus-ring',
    '--ap-chart-1',
    '--ap-chart-6',
  ];

  // 2. Validate every palette in BOTH Light and Dark modes for token completeness and WCAG AA contrast
  for (const palette of ENTERPRISE_PALETTES) {
    for (const mode of ['light', 'dark'] as const) {
      const vars = buildThemeCssVariables(palette.id, mode);

      for (const token of requiredTokens) {
        assert.ok(
          typeof vars[token] === 'string' && vars[token].trim().length > 0,
          `Missing token ${token} for palette=${palette.id} mode=${mode}`
        );
      }

      // Primary text on surface & canvas >= 7.0 (AAA) or at minimum >= 4.5 (AA)
      const textOnSurface = computeContrastRatio(vars['--ap-text'], vars['--ap-surface']);
      assert.ok(
        textOnSurface >= 4.5,
        `Contrast too low for text/surface in ${palette.id}/${mode}: ${textOnSurface.toFixed(2)}`
      );

      const textOnCanvas = computeContrastRatio(vars['--ap-text'], vars['--ap-canvas']);
      assert.ok(
        textOnCanvas >= 4.5,
        `Contrast too low for text/canvas in ${palette.id}/${mode}: ${textOnCanvas.toFixed(2)}`
      );

      const mutedOnSurface = computeContrastRatio(vars['--ap-text-muted'], vars['--ap-surface']);
      assert.ok(
        mutedOnSurface >= 4.5,
        `Contrast too low for muted/surface in ${palette.id}/${mode}: ${mutedOnSurface.toFixed(2)}`
      );

      const primaryBtnContrast = computeContrastRatio(vars['--ap-primary-fg'], vars['--ap-primary']);
      assert.ok(
        primaryBtnContrast >= 4.5,
        `Contrast too low for primary button in ${palette.id}/${mode}: ${primaryBtnContrast.toFixed(2)}`
      );

      const sidebarTextContrast = computeContrastRatio(vars['--ap-sidebar-text'], vars['--ap-sidebar-bg']);
      assert.ok(
        sidebarTextContrast >= 4.5,
        `Contrast too low for sidebar text in ${palette.id}/${mode}: ${sidebarTextContrast.toFixed(2)}`
      );

      const sidebarActiveContrast = computeContrastRatio(
        vars['--ap-sidebar-active-fg'],
        vars['--ap-sidebar-active']
      );
      assert.ok(
        sidebarActiveContrast >= 4.5,
        `Contrast too low for sidebar active item in ${palette.id}/${mode}: ${sidebarActiveContrast.toFixed(2)}`
      );

      const headerTextContrast = computeContrastRatio(vars['--ap-header-text'], vars['--ap-header-bg']);
      assert.ok(
        headerTextContrast >= 4.5,
        `Contrast too low for header text in ${palette.id}/${mode}: ${headerTextContrast.toFixed(2)}`
      );
    }
  }

  // 3. Appearance mode resolution (Light / Dark / System) & per-user storage isolation
  assert.equal(normalizeAppearanceMode('light'), 'light');
  assert.equal(normalizeAppearanceMode('dark'), 'dark');
  assert.equal(normalizeAppearanceMode('system'), 'system');
  assert.equal(normalizeAppearanceMode('invalid-mode', 'dark'), 'dark');
  assert.equal(resolveAppearanceMode('light'), 'light');
  assert.equal(resolveAppearanceMode('dark'), 'dark');
  assert.equal(resolveAppearanceMode('system'), 'light'); // SSR/Node fallback when matchMedia unavailable

  const keyUser1 = getUserPrefsStorageKey(101);
  const keyUser2 = getUserPrefsStorageKey(202);
  const keyAnon = getUserPrefsStorageKey(null);
  assert.notEqual(keyUser1, keyUser2);
  assert.notEqual(keyUser1, keyAnon);

  // 4. Safe hex override validation prevents CSS injection (fail-closed)
  assert.equal(validateSafeHexColor('#1e40af'), '#1E40AF');
  assert.throws(() => validateSafeHexColor('javascript:alert(1)'), /Only 6-digit hex colours/);
  assert.throws(() => validateSafeHexColor('#123'), /Only 6-digit hex colours/);
});
