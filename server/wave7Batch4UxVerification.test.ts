/**
 * Wave 7I — Consolidated UX Verification Suite (Two Verification Groups)
 *
 * Group 1: Shell Navigation, Action Centre (7E), Module Dashboards (7F), Extended DataGrid
 *          & Record Workspaces, Command Palette targets, and 3-Tier Edition Parity.
 * Group 2: Accessibility (Focus-Trapped EnterpriseDialog, ARIA modal drawers), 7G Tenant
 *          Branding & Header Edition Identity, Shared Workspace Context, and Vite Chunking.
 *
 * Run with: npx tsx --test server/wave7Batch4UxVerification.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getEditionProfile } from '../shared/editionProfile.ts';
import {
  buildConsolidatedSidebarSections,
  getModuleSubTabs,
} from '../src/lib/sidebarConfig.ts';

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

test('Wave 7I Check 1: Navigation, Action Centre (7E), Module Dashboards (7F), Extended Grids & Record Workspaces', () => {
  const allApps = ['itam', 'eam', 'operations', 'finance', 'admin', 'portal'] as const;

  // Sidebar Action Centre points cleanly to 'action-centre' while preserving alerts-reminders match
  const entSections = buildConsolidatedSidebarSections({
    allowedApps: [...allApps],
    counts: { assetCount: 1000, pendingCloseCount: 2, criticalAlertsCount: 5 },
    edition: getEditionProfile('ENTERPRISE'),
  });
  const acItem = entSections.flatMap((s) => s.items).find((i) => i.id === 'action-centre');
  assert.ok(acItem, 'Action Centre nav item must exist');
  assert.equal(acItem.tab, 'action-centre');
  assert.ok(acItem.matchTabs?.includes('alerts-reminders'));

  // Command palette routes directly to action-centre
  const cmdPaletteSrc = readWorkspaceFile('src/components/CommandPaletteModal.tsx');
  assert.match(cmdPaletteSrc, /tab:\s*'action-centre'/, 'Command palette must route Action Centre to action-centre');

  // OperationsWorkspace mounts ActionCentreView & ModuleKpiRibbon
  const opsSrc = readWorkspaceFile('src/workspaces/OperationsWorkspace.tsx');
  assert.match(opsSrc, /ActionCentreView/, 'OperationsWorkspace must lazy-load ActionCentreView');
  assert.match(opsSrc, /currentTab === 'action-centre'/, 'OperationsWorkspace must render ActionCentreView for action-centre');
  assert.match(opsSrc, /ModuleKpiRibbon/, 'OperationsWorkspace must render ModuleKpiRibbon across sub-modules');

  // Admin & Finance sub-tabs render ModuleKpiRibbon
  const adminSrc = readWorkspaceFile('src/workspaces/AdminWorkspace.tsx');
  const finSrc = readWorkspaceFile('src/workspaces/FinanceWorkspace.tsx');
  assert.match(adminSrc, /<ModuleKpiRibbon/, 'AdminWorkspace must mount ModuleKpiRibbon');
  assert.match(finSrc, /<ModuleKpiRibbon/, 'FinanceWorkspace must mount ModuleKpiRibbon on sub-tabs');

  // ExecutiveRollupStrip respects canOpenEam for STANDARD edition
  const rollupSrc = readWorkspaceFile('src/components/hub/ExecutiveRollupStrip.tsx');
  assert.match(rollupSrc, /\{canOpenEam && \(/, 'ExecutiveRollupStrip must gate EAM cards behind canOpenEam');

  // Extended DataGrid 2.0 + Record Inspection Dialogs in Procurement & EAM
  const procSrc = readWorkspaceFile('src/components/platform/ProcurementWarrantyWorkbenchPanel.tsx');
  assert.match(procSrc, /<InAssetDataGrid<any>[\s\S]*moduleKey="procurement-requests"/);
  assert.match(procSrc, /<InAssetDataGrid<any>[\s\S]*moduleKey="procurement-grn-receipts"/);
  assert.match(procSrc, /<EnterpriseDialog[\s\S]*inspectedPr/);

  const eamSrc = readWorkspaceFile('src/components/eam/EamMaintenanceWorkbenchTab.tsx');
  assert.match(eamSrc, /<InAssetDataGrid<any>[\s\S]*moduleKey="eam-pm-schedules"/);
  assert.match(eamSrc, /<InAssetDataGrid<any>[\s\S]*moduleKey="eam-spare-movements"/);
  assert.match(eamSrc, /<InAssetDataGrid<any>[\s\S]*moduleKey="eam-rma-recalls"/);
  assert.match(eamSrc, /<EnterpriseDialog[\s\S]*inspectedWo/);

  // Horizontal module sub-tabs stay edition-aware
  const stdSubTabs = getModuleSubTabs('administration', getEditionProfile('STANDARD')).map((t) => t.tab);
  assert.ok(!stdSubTabs.includes('admin-db-migration'));
  assert.ok(!stdSubTabs.includes('admin-automation'));
});

test('Wave 7I Check 2: 7G Branding & Edition Header, 7H Accessibility Focus-Trapping, Context & Chunk Splitting', () => {
  // EnterpriseDialog includes focus trap, focus restoration, and Escape handling
  const primitivesSrc = readWorkspaceFile('src/components/ui/EnterprisePrimitives.tsx');
  assert.match(primitivesSrc, /const panelRef = useRef<HTMLDivElement \| null>\(null\)/);
  assert.match(primitivesSrc, /prevFocused\.focus\(\)/, 'EnterpriseDialog must restore previous focus on close');
  assert.match(primitivesSrc, /e\.key === 'Tab'/, 'EnterpriseDialog must trap Tab navigation');
  assert.match(primitivesSrc, /role="dialog"/);
  assert.match(primitivesSrc, /aria-modal="true"/);

  // Shell drawers & confirmations expose proper dialog ARIA + Escape close
  for (const rel of [
    'src/components/preferences/InAssetPreferencesDrawer.tsx',
    'src/components/alerts/AlertTriageDrawer.tsx',
    'src/components/ui/FeedbackProvider.tsx',
  ]) {
    const src = readWorkspaceFile(rel);
    assert.match(src, /role="dialog"/, `${rel} must expose role="dialog"`);
    assert.match(src, /aria-modal="true"/, `${rel} must expose aria-modal="true"`);
    assert.match(src, /e\.key === 'Escape'/, `${rel} must close cleanly on Escape`);
  }

  // 7G Tenant Branding + Active Edition identity in header
  const appHeaderSrc = readWorkspaceFile('src/components/layout/InAssetAppHeader.tsx');
  assert.match(appHeaderSrc, /editionShortLabel/, 'InAssetAppHeader must reflect active 3-tier edition');
  assert.match(appHeaderSrc, /logoFailed/, 'InAssetAppHeader must fall back gracefully if tenant logo fails');

  const headerSrc = readWorkspaceFile('src/components/Header.tsx');
  assert.match(headerSrc, /edition=\{edition\}/, 'Header wrapper must forward edition to InAssetAppHeader');

  // Shared context & Vite manualChunks splitting
  const ctxSrc = readWorkspaceFile('src/contexts/AppWorkspaceContext.tsx');
  assert.match(ctxSrc, /AppWorkspaceProvider/);
  assert.match(ctxSrc, /useAppWorkspace/);

  const appSrc = readWorkspaceFile('src/App.tsx');
  assert.match(appSrc, /<AppWorkspaceProvider/, 'App must wrap shell in AppWorkspaceProvider');

  const viteSrc = readWorkspaceFile('vite.config.ts');
  assert.match(viteSrc, /manualChunks/, 'vite.config.ts must define manualChunks for vendor bundle splitting');
  assert.match(viteSrc, /vendor-charts/);
  assert.match(viteSrc, /vendor-react/);
});
