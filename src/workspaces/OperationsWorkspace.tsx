import React, { Suspense, lazy, useState } from 'react';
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
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { WorkspaceModuleTabs } from '../components/layout/WorkspaceModuleTabs.tsx';
import { ModuleKpiRibbon } from '../components/layout/ModuleKpiRibbon.tsx';
import { EditionProfile } from '../../shared/editionProfile.ts';

const DashboardView = lazy(() =>
  import('../pages/DashboardView.tsx').then((m) => ({ default: m.DashboardView }))
);
const AssetRegisterView = lazy(() =>
  import('../pages/AssetRegisterView.tsx').then((m) => ({ default: m.AssetRegisterView }))
);
const AssetCatalogView = lazy(() =>
  import('../pages/AssetCatalogView.tsx').then((m) => ({ default: m.AssetCatalogView }))
);
const AssetLifecycleView = lazy(() =>
  import('../pages/AssetLifecycleView.tsx').then((m) => ({ default: m.AssetLifecycleView }))
);
const ReportsView = lazy(() =>
  import('../pages/ReportsView.tsx').then((m) => ({ default: m.ReportsView }))
);
const SharedPlatformView = lazy(() =>
  import('../components/platform/SharedPlatformView.tsx').then((m) => ({
    default: m.SharedPlatformView,
  }))
);
const BudgetForecastView = lazy(() =>
  import('../pages/BudgetForecastView.tsx').then((m) => ({
    default: m.BudgetForecastView,
  }))
);
const ActionCentreView = lazy(() =>
  import('../pages/ActionCentreView.tsx').then((m) => ({
    default: m.ActionCentreView,
  }))
);

interface OperationsWorkspaceProps {
  currentTab: string;
  currentUser: User;
  assets: Asset[];
  summaryData: any;
  companies: Company[];
  sites: Site[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  categories: AssetCategory[];
  classes: AssetClass[];
  selectedCompanyId: number | null;
  asOfDate: string;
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
  edition?: EditionProfile;
}

const ASSET_REGISTER_GROUP_TABS = new Set([
  'assets',
  'dashboard',
  'catalog',
  'lifecycle',
  'age-lifecycle',
  'repairs-maintenance',
  'disposal-retirement',
  'disposals',
]);

const LIFECYCLE_TABS = new Set([
  'lifecycle',
  'age-lifecycle',
  'alerts-reminders',
  'repairs-maintenance',
  'disposal-retirement',
  'disposals',
  'physical-verification',
  'verification',
]);

export const OperationsWorkspace: React.FC<OperationsWorkspaceProps> = ({
  currentTab,
  currentUser,
  assets,
  summaryData,
  companies,
  sites,
  departments,
  employees,
  vendors,
  categories,
  classes,
  selectedCompanyId,
  asOfDate,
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
  edition,
}) => {
  const [platformInitialTab, setPlatformInitialTab] = useState<'stockrooms' | 'contracts' | 'procurement'>('contracts');

  const lifecycleInitialTab:
    | 'alerts-reminders'
    | 'repairs-maintenance'
    | 'disposal-retirement'
    | 'physical-verification'
    | 'age-lifecycle' =
    currentTab === 'alerts-reminders' || currentTab === 'action-centre'
      ? 'alerts-reminders'
      : currentTab === 'repairs-maintenance'
      ? 'repairs-maintenance'
      : currentTab === 'disposal-retirement' || currentTab === 'disposals'
      ? 'disposal-retirement'
      : currentTab === 'physical-verification' || currentTab === 'verification'
      ? 'physical-verification'
      : 'age-lifecycle';

  const resolvedPlatformSubTab: 'stockrooms' | 'contracts' | 'procurement' =
    currentTab === 'procurement'
      ? 'procurement'
      : currentTab === 'contracts'
      ? 'contracts'
      : platformInitialTab;

  return (
    <Suspense fallback={<WorkspaceLoader label="Loading Operations workspace..." reserveContentSpace />}>
      {currentTab === 'action-centre' && (
        <ActionCentreView
          assets={assets}
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          edition={edition}
          refreshTrigger={assetRefreshTrigger}
          onSelectAsset={onSelectAsset}
          onOpenApp={onOpenApp}
          onNavigateTab={onNavigateTab}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          onOpenContracts={() => {
            setPlatformInitialTab('contracts');
            onNavigateTab('contracts');
          }}
        />
      )}
      {ASSET_REGISTER_GROUP_TABS.has(currentTab) && (
        <WorkspaceModuleTabs
          moduleId="asset-register"
          activeWorkspace="operations"
          currentTab={currentTab}
          onSelectTab={onNavigateTab}
          edition={edition}
          ariaLabel="Asset Register sections"
        />
      )}
      {currentTab === 'dashboard' && (
        <DashboardView
          assets={assets}
          summaryData={summaryData}
          currentUser={currentUser}
          onNavigateTab={onNavigateTab}
          onOpenApp={onOpenApp}
          onSelectAsset={onSelectAsset}
          onOpenRegisterModal={onOpenRegisterModal}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
        />
      )}

      {currentTab === 'assets' && (
        <AssetRegisterView
          assets={assets}
          currentUser={currentUser}
          categories={categories}
          sites={sites}
          departments={departments}
          onSelectAsset={onSelectAsset}
          onOpenRegisterModal={onOpenRegisterModal}
          onOpenEditModal={onOpenEditModal}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          onOpenBulkImportModal={onOpenBulkImportModal}
          onOpenCustodyModal={onOpenCustodyModal}
          onOpenQrModal={onOpenQrModal}
          onOpenPrintModal={onOpenPrintModal}
          onOpenDisposalModal={(asset) => onOpenDisposalModal(asset)}
          asOfDate={asOfDate}
        />
      )}

      {currentTab === 'catalog' && (
        <AssetCatalogView
          currentUser={currentUser}
          categories={categories}
          classes={classes}
          vendors={vendors}
          companies={companies}
          selectedCompanyId={selectedCompanyId}
          onRegisterFromCatalog={onRegisterFromCatalog}
        />
      )}

      {LIFECYCLE_TABS.has(currentTab) && (
        <>
          {(currentTab === 'physical-verification' || currentTab === 'verification') && (
            <ModuleKpiRibbon
              moduleKey="verification"
              selectedCompanyId={selectedCompanyId}
              asOfDate={asOfDate}
              refreshTrigger={assetRefreshTrigger}
              edition={edition}
            />
          )}
          <AssetLifecycleView
            key={`lifecycle-${lifecycleInitialTab}`}
            currentUser={currentUser}
            assets={assets}
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            onSelectAsset={onSelectAsset}
            onOpenDisposalModal={onOpenDisposalModal}
            onOpenAmcRenewalModal={onOpenAmcRenewalModal}
            refreshTrigger={assetRefreshTrigger}
            onRefreshAssets={onRefreshAssets}
            onOpenContracts={() => {
              setPlatformInitialTab('contracts');
              onNavigateTab('contracts');
            }}
            initialTab={lifecycleInitialTab}
          />
        </>
      )}

      {(currentTab === 'platform-shared' ||
        currentTab === 'contracts' ||
        currentTab === 'procurement') && (
        <div className="space-y-6 pb-8">
          <ModuleKpiRibbon
            moduleKey={resolvedPlatformSubTab === 'procurement' ? 'procurement' : 'contracts'}
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            refreshTrigger={assetRefreshTrigger}
            edition={edition}
          />
          <SharedPlatformView
            key={`platform-${resolvedPlatformSubTab}`}
            selectedCompanyId={selectedCompanyId}
            domainFilter="ALL"
            currentUser={currentUser}
            asOfDate={asOfDate}
            sites={sites}
            vendors={vendors}
            categories={categories}
            employees={employees}
            departments={departments}
            assets={assets}
            initialSubTab={resolvedPlatformSubTab}
            canMutate={
              currentUser.role_code === 'Administrator' ||
              currentUser.role_code === 'AssetManager'
            }
            onSelectAsset={onSelectAsset}
            onAssetsMinted={onRefreshAssets}
          />
        </div>
      )}

      {(currentTab === 'budget-forecast' ||
        currentTab === 'budget-forecast-itam' ||
        currentTab === 'budget-forecast-eam') && (
        <>
          <ModuleKpiRibbon
            moduleKey="budget"
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            refreshTrigger={assetRefreshTrigger}
            edition={edition}
          />
          <BudgetForecastView
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          departments={departments}
          sites={sites}
          initialDomain={
            currentTab === 'budget-forecast-itam'
              ? 'ITAM'
              : currentTab === 'budget-forecast-eam'
              ? 'EAM'
              : 'ALL'
          }
          onSelectAsset={onSelectAsset}
          onOpenApp={onOpenApp}
          onOpenContracts={() => {
            setPlatformInitialTab('contracts');
            onNavigateTab('platform-shared');
          }}
        />
        </>
      )}

      {currentTab === 'reports' && (
        <>
          <ModuleKpiRibbon
            moduleKey="reports"
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            refreshTrigger={assetRefreshTrigger}
            edition={edition}
          />
          <ReportsView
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
        </>
      )}
    </Suspense>
  );
};
