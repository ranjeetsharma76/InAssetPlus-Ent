/**
 * Dedicated Lazy-Loaded EAM Workspace Shell (Module B — Pure Enterprise Asset Management)
 * Properly links & reuses shared AssetLifecycleView, AssetCatalogView, SharedPlatformView,
 * and ReportsView scoped cleanly to asset_domain = 'EAM' with zero duplicate pages.
 */
import React, { useState, useEffect, useCallback, Suspense, lazy } from 'react';
import { fetchJson } from '../lib/api.ts';
import {
  Asset,
  AssetCatalogItem,
  AssetCategory,
  AssetClass,
  Company,
  Department,
  Employee,
  InAssetAppId,
  Site,
  User,
  Vendor,
} from '../types/inasset.ts';
import {
  EamAssetRecord,
  EamMeterReading,
  EamSparePart,
  Stockroom,
} from '../types/itamEam.ts';
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { WorkspaceModuleTabs } from '../components/layout/WorkspaceModuleTabs.tsx';
import { EamOverviewTab } from '../components/eam/EamOverviewTab.tsx';
import { EamHierarchyTab } from '../components/eam/EamHierarchyTab.tsx';
import { EamMetersCalibrationTab } from '../components/eam/EamMetersCalibrationTab.tsx';
import { EamSparePartsTab } from '../components/eam/EamSparePartsTab.tsx';
import { EamMaintenanceWorkbenchTab } from '../components/eam/EamMaintenanceWorkbenchTab.tsx';
import { SharedPlatformView } from '../components/platform/SharedPlatformView.tsx';
import type { LifecycleTabId } from '../pages/AssetLifecycleView.tsx';

const AssetLifecycleView = lazy(() =>
  import('../pages/AssetLifecycleView.tsx').then((m) => ({ default: m.AssetLifecycleView }))
);
const AssetCatalogView = lazy(() =>
  import('../pages/AssetCatalogView.tsx').then((m) => ({ default: m.AssetCatalogView }))
);
const ReportsView = lazy(() =>
  import('../pages/ReportsView.tsx').then((m) => ({ default: m.ReportsView }))
);

interface EamWorkspaceProps {
  currentTab: string;
  currentUser: User;
  assets: Asset[];
  companies: Company[];
  classes: AssetClass[];
  selectedCompanyId: number | null;
  asOfDate: string;
  sites: Site[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  categories: AssetCategory[];
  assetRefreshTrigger: number;
  onNavigateTab: (tab: string) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset: (assetId: number) => void;
  onRegisterFromCatalog: (item: AssetCatalogItem) => void;
  onOpenEditModal: (asset: Asset) => void;
  onOpenAmcRenewalModal: (asset: Asset) => void;
  onOpenBulkImportModal: () => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onOpenQrModal: (asset: Asset) => void;
  onOpenPrintModal: (asset: Asset) => void;
  onOpenDisposalModal: (asset?: Asset | null) => void;
  onRefreshAssets: () => void;
}

const EAM_LIFECYCLE_TAB_MAP: Record<string, LifecycleTabId> = {
  'eam-lifecycle': 'age-lifecycle',
  'eam-age': 'age-lifecycle',
  'eam-alerts': 'alerts-reminders',
  'eam-repairs': 'repairs-maintenance',
  'eam-disposals': 'disposal-retirement',
  'eam-verification': 'physical-verification',
};

const KNOWN_EAM_TABS = new Set([
  'eam-overview',
  'eam-hierarchy',
  'eam-meters',
  'eam-maintenance',
  'eam-spare-parts',
  'eam-catalog',
  'eam-platform',
  'eam-reports',
  ...Object.keys(EAM_LIFECYCLE_TAB_MAP),
]);

export const EamWorkspace: React.FC<EamWorkspaceProps> = ({
  currentTab,
  currentUser,
  assets,
  companies,
  classes,
  selectedCompanyId,
  asOfDate,
  sites,
  departments,
  employees,
  vendors,
  categories,
  assetRefreshTrigger,
  onNavigateTab,
  onOpenApp,
  onSelectAsset,
  onRegisterFromCatalog,
  onOpenEditModal,
  onOpenAmcRenewalModal,
  onOpenBulkImportModal,
  onOpenCustodyModal,
  onOpenQrModal,
  onOpenPrintModal,
  onOpenDisposalModal,
  onRefreshAssets,
}) => {
  const [eamAssets, setEamAssets] = useState<EamAssetRecord[]>([]);
  const [meters, setMeters] = useState<EamMeterReading[]>([]);
  const [spareParts, setSpareParts] = useState<EamSparePart[]>([]);
  const [stockrooms, setStockrooms] = useState<Stockroom[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [platformInitialTab, setPlatformInitialTab] = useState<'stockrooms' | 'contracts' | 'procurement'>('stockrooms');

  const canMutate =
    currentUser.role_code === 'Administrator' || currentUser.role_code === 'AssetManager';

  const loadEamData = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const q = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
      const [assetsRes, meterRes, partsRes, srRes] = await Promise.all([
        fetchJson<EamAssetRecord[]>(`/api/eam/assets${q}`),
        fetchJson<EamMeterReading[]>(`/api/eam/meters${q}`),
        fetchJson<EamSparePart[]>(`/api/eam/spare-parts${q}`),
        fetchJson<Stockroom[]>(`/api/platform/stockrooms${q}`),
      ]);
      setEamAssets(assetsRes || []);
      setMeters(meterRes || []);
      setSpareParts(partsRes || []);
      setStockrooms(srRes || []);
    } catch (err: any) {
      console.error('Failed loading EAM workspace data', err);
      setLoadError(err?.message || 'Unable to load EAM equipment, meters, and spare parts data.');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId]);

  useEffect(() => {
    loadEamData();
  }, [loadEamData, assetRefreshTrigger]);

  const handleFullRefresh = () => {
    loadEamData();
    onRefreshAssets();
  };

  if (loading && eamAssets.length === 0) {
    return <WorkspaceLoader label="Loading EAM (Enterprise Asset Management) Workspace..." reserveContentSpace />;
  }

  const isLifecycleTab = currentTab in EAM_LIFECYCLE_TAB_MAP;

  return (
    <div className="space-y-6 pb-8">
      <WorkspaceModuleTabs
        moduleId="eam"
        activeWorkspace="eam"
        currentTab={currentTab}
        onSelectTab={onNavigateTab}
        ariaLabel="EAM sections"
      />
      {loadError && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-200 text-xs flex items-center justify-between gap-3">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={loadEamData}
            className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold shrink-0 cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}
      {(currentTab === 'eam-overview' || !KNOWN_EAM_TABS.has(currentTab)) && (
        <EamOverviewTab
          baseAssets={assets}
          assets={eamAssets}
          spareParts={spareParts}
          currentUser={currentUser}
          asOfDate={asOfDate}
          onNavigateTab={onNavigateTab}
          onOpenApp={onOpenApp}
          onSelectAsset={onSelectAsset}
        />
      )}

      {currentTab === 'eam-hierarchy' && (
        <EamHierarchyTab
          selectedCompanyId={selectedCompanyId}
          baseAssets={assets}
          assets={eamAssets}
          currentUser={currentUser}
          categories={categories}
          sites={sites}
          departments={departments}
          asOfDate={asOfDate}
          canMutate={canMutate}
          onSelectAsset={onSelectAsset}
          onOpenEditModal={onOpenEditModal}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          onOpenBulkImportModal={onOpenBulkImportModal}
          onOpenCustodyModal={onOpenCustodyModal}
          onOpenQrModal={onOpenQrModal}
          onOpenPrintModal={onOpenPrintModal}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          onRefresh={handleFullRefresh}
        />
      )}

      {currentTab === 'eam-meters' && (
        <EamMetersCalibrationTab
          assets={eamAssets}
          readings={meters}
          currentUser={currentUser}
          asOfDate={asOfDate}
          canMutate={canMutate}
          onRefresh={handleFullRefresh}
        />
      )}

      {currentTab === 'eam-maintenance' && (
        <EamMaintenanceWorkbenchTab
          selectedCompanyId={selectedCompanyId}
          eamAssets={eamAssets}
          spareParts={spareParts}
          canMutate={canMutate}
          onRefreshParent={handleFullRefresh}
        />
      )}

      {currentTab === 'eam-spare-parts' && (
        <EamSparePartsTab
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
          asOfDate={asOfDate}
          spareParts={spareParts}
          stockrooms={stockrooms}
          vendors={vendors}
          canMutate={canMutate}
          onRefresh={handleFullRefresh}
        />
      )}

      {isLifecycleTab && (
        <Suspense fallback={<WorkspaceLoader label="Loading EAM Lifecycle module..." reserveContentSpace />}>
          <AssetLifecycleView
            domain="EAM"
            currentUser={currentUser}
            assets={assets}
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            onSelectAsset={onSelectAsset}
            onOpenDisposalModal={onOpenDisposalModal}
            onOpenAmcRenewalModal={onOpenAmcRenewalModal}
            refreshTrigger={assetRefreshTrigger}
            initialTab={EAM_LIFECYCLE_TAB_MAP[currentTab]}
            onRefreshAssets={handleFullRefresh}
            onOpenContracts={() => {
              setPlatformInitialTab('contracts');
              onNavigateTab('eam-platform');
            }}
          />
        </Suspense>
      )}

      {currentTab === 'eam-catalog' && (
        <Suspense fallback={<WorkspaceLoader label="Loading Equipment Catalog..." reserveContentSpace />}>
          <AssetCatalogView
            domain="EAM"
            currentUser={currentUser}
            categories={categories}
            classes={classes}
            vendors={vendors}
            companies={companies}
            selectedCompanyId={selectedCompanyId}
            onRegisterFromCatalog={onRegisterFromCatalog}
          />
        </Suspense>
      )}

      {currentTab === 'eam-platform' && (
        <SharedPlatformView
          selectedCompanyId={selectedCompanyId}
          domainFilter="EAM"
          currentUser={currentUser}
          asOfDate={asOfDate}
          sites={sites}
          vendors={vendors}
          categories={categories}
          employees={employees}
          departments={departments}
          assets={assets}
          initialSubTab={platformInitialTab}
          canMutate={canMutate}
          onSelectAsset={onSelectAsset}
          onAssetsMinted={handleFullRefresh}
        />
      )}

      {currentTab === 'eam-reports' && (
        <Suspense fallback={<WorkspaceLoader label="Loading EAM Reports..." reserveContentSpace />}>
          <ReportsView
            domain="EAM"
            currentUser={currentUser}
            employees={employees}
            companies={companies}
            categories={categories}
            sites={sites}
            selectedCompanyId={selectedCompanyId}
            onSelectAsset={onSelectAsset}
            onOpenCustodyModal={onOpenCustodyModal}
            asOfDate={asOfDate}
            refreshTrigger={assetRefreshTrigger}
          />
        </Suspense>
      )}
    </div>
  );
};
