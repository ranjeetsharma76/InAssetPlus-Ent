/**
 * Dedicated Lazy-Loaded ITAM Workspace Shell (Module A — Pure HAM & SAM Asset Management)
 * Properly links & reuses shared AssetLifecycleView, AssetCatalogView, SharedPlatformView,
 * and ReportsView scoped cleanly to asset_domain = 'ITAM' with zero duplicate pages.
 */
import React, { useState, useEffect, useCallback, Suspense, lazy } from 'react';
import { fetchJson, fetchAllPages } from '../lib/api.ts';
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
  ItamHardwareRecord,
  ItamSoftwareLicense,
  ItamSoftwareAllocation,
  ItamYoyProcurementResponse,
} from '../types/itamEam.ts';
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { WorkspaceModuleTabs } from '../components/layout/WorkspaceModuleTabs.tsx';
import { ItamOverviewTab } from '../components/itam/ItamOverviewTab.tsx';
import { ItamHardwareTab } from '../components/itam/ItamHardwareTab.tsx';
import { ItamSoftwareTab } from '../components/itam/ItamSoftwareTab.tsx';
import { ItamGovernanceOperationsTab } from '../components/itam/ItamGovernanceOperationsTab.tsx';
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

interface ItamWorkspaceProps {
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
  onOpenRegisterModal: () => void;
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

const ITAM_LIFECYCLE_TAB_MAP: Record<string, LifecycleTabId> = {
  'itam-lifecycle': 'age-lifecycle',
  'itam-age': 'age-lifecycle',
  'itam-alerts': 'alerts-reminders',
  'itam-repairs': 'repairs-maintenance',
  'itam-disposals': 'disposal-retirement',
  'itam-verification': 'physical-verification',
  'itam-buyback': 'employee-buyback',
};

const KNOWN_ITAM_TABS = new Set([
  'itam-overview',
  'itam-hardware',
  'itam-software',
  'itam-operations',
  'itam-catalog',
  'itam-platform',
  'itam-reports',
  ...Object.keys(ITAM_LIFECYCLE_TAB_MAP),
]);

export const ItamWorkspace: React.FC<ItamWorkspaceProps> = ({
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
  onOpenRegisterModal,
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
  const [hardware, setHardware] = useState<ItamHardwareRecord[]>([]);
  const [licenses, setLicenses] = useState<ItamSoftwareLicense[]>([]);
  const [allocations, setAllocations] = useState<ItamSoftwareAllocation[]>([]);
  const [yoyProcurement, setYoyProcurement] = useState<ItamYoyProcurementResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [platformInitialTab, setPlatformInitialTab] = useState<'stockrooms' | 'contracts' | 'procurement'>('stockrooms');

  const canMutate =
    currentUser.role_code === 'Administrator' || currentUser.role_code === 'AssetManager';

  const loadItamData = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const q = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
      const [hwRes, swRes, yoyRes] = await Promise.all([
        fetchAllPages<ItamHardwareRecord>(`/api/itam/hardware${q}`),
        fetchJson<{ licenses: ItamSoftwareLicense[]; allocations: ItamSoftwareAllocation[] }>(
          `/api/itam/software${q}`
        ),
        fetchJson<ItamYoyProcurementResponse>(`/api/itam/yoy-procurement${q}`).catch(() => null),
      ]);
      setHardware(hwRes || []);
      setLicenses(swRes?.licenses || []);
      setAllocations(swRes?.allocations || []);
      setYoyProcurement(yoyRes);
    } catch (err: any) {
      console.error('Failed loading ITAM workspace data', err);
      setLoadError(err?.message || 'Unable to load ITAM hardware and software data.');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId]);

  useEffect(() => {
    loadItamData();
  }, [loadItamData, assetRefreshTrigger]);

  const handleFullRefresh = () => {
    loadItamData();
    onRefreshAssets();
  };

  if (loading && hardware.length === 0 && licenses.length === 0) {
    return <WorkspaceLoader label="Loading ITAM (HAM & SAM) Workspace..." reserveContentSpace />;
  }

  const isLifecycleTab = currentTab in ITAM_LIFECYCLE_TAB_MAP;

  return (
    <div className="space-y-6 pb-8">
      <WorkspaceModuleTabs
        moduleId="itam"
        activeWorkspace="itam"
        currentTab={currentTab}
        onSelectTab={onNavigateTab}
        ariaLabel="ITAM sections"
      />
      {loadError && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-800 dark:text-rose-200 text-xs flex items-center justify-between gap-3">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={loadItamData}
            className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold shrink-0 cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}
      {(currentTab === 'itam-overview' || !KNOWN_ITAM_TABS.has(currentTab)) && (
        <ItamOverviewTab
          baseAssets={assets}
          hardware={hardware}
          licenses={licenses}
          allocations={allocations}
          yoyProcurement={yoyProcurement}
          employees={employees}
          categories={categories}
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
          asOfDate={asOfDate}
          onNavigateTab={onNavigateTab}
          onOpenApp={onOpenApp}
          onSelectAsset={onSelectAsset}
          onOpenRegisterModal={onOpenRegisterModal}
        />
      )}

      {currentTab === 'itam-hardware' && (
        <ItamHardwareTab
          baseAssets={assets}
          hardware={hardware}
          currentUser={currentUser}
          categories={categories}
          sites={sites}
          departments={departments}
          asOfDate={asOfDate}
          canMutate={canMutate}
          onSelectAsset={onSelectAsset}
          onOpenRegisterModal={onOpenRegisterModal}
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

      {currentTab === 'itam-software' && (
        <ItamSoftwareTab
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
          asOfDate={asOfDate}
          licenses={licenses}
          allocations={allocations}
          hardware={hardware}
          employees={employees}
          vendors={vendors}
          canMutate={canMutate}
          onRefresh={handleFullRefresh}
        />
      )}

      {currentTab === 'itam-operations' && (
        <ItamGovernanceOperationsTab
          selectedCompanyId={selectedCompanyId}
          hardware={hardware}
          licenses={licenses}
          employees={employees}
          canMutate={canMutate}
          onRefreshParent={handleFullRefresh}
        />
      )}

      {isLifecycleTab && (
        <Suspense fallback={<WorkspaceLoader label="Loading ITAM Lifecycle module..." reserveContentSpace />}>
          <AssetLifecycleView
            domain="ITAM"
            currentUser={currentUser}
            assets={assets}
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            onSelectAsset={onSelectAsset}
            onOpenDisposalModal={onOpenDisposalModal}
            onOpenAmcRenewalModal={onOpenAmcRenewalModal}
            refreshTrigger={assetRefreshTrigger}
            initialTab={ITAM_LIFECYCLE_TAB_MAP[currentTab]}
            onRefreshAssets={handleFullRefresh}
            onOpenContracts={() => {
              setPlatformInitialTab('contracts');
              onNavigateTab('itam-platform');
            }}
          />
        </Suspense>
      )}

      {currentTab === 'itam-catalog' && (
        <Suspense fallback={<WorkspaceLoader label="Loading IT Hardware Catalog..." reserveContentSpace />}>
          <AssetCatalogView
            domain="ITAM"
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

      {currentTab === 'itam-platform' && (
        <SharedPlatformView
          selectedCompanyId={selectedCompanyId}
          domainFilter="ITAM"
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

      {currentTab === 'itam-reports' && (
        <Suspense fallback={<WorkspaceLoader label="Loading ITAM Reports..." reserveContentSpace />}>
          <ReportsView
            domain="ITAM"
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
