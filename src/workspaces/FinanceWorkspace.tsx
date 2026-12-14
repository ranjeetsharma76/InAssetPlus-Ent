import React, { Suspense, lazy } from 'react';
import {
  Asset,
  AssetCategory,
  Company,
  Department,
  InAssetAppId,
  Site,
  User,
} from '../types/inasset.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { WorkspaceModuleTabs } from '../components/layout/WorkspaceModuleTabs.tsx';
import { ModuleKpiRibbon } from '../components/layout/ModuleKpiRibbon.tsx';
import { EditionProfile } from '../../shared/editionProfile.ts';
import { ShieldAlert, TrendingUp, ArrowUpRight } from 'lucide-react';

const EnterpriseFinanceDashboardView = lazy(() =>
  import('../pages/EnterpriseFinanceDashboardView.tsx').then((m) => ({
    default: m.EnterpriseFinanceDashboardView,
  }))
);
const FinancialCentreView = lazy(() =>
  import('../pages/FinancialCentreView.tsx').then((m) => ({
    default: m.FinancialCentreView,
  }))
);
const IncomeTaxDepreciationView = lazy(() =>
  import('../pages/IncomeTaxDepreciationView.tsx').then((m) => ({
    default: m.IncomeTaxDepreciationView,
  }))
);
const FinancialYearCloseView = lazy(() =>
  import('../pages/FinancialYearCloseView.tsx').then((m) => ({
    default: m.FinancialYearCloseView,
  }))
);
const FinanceDisposalBuybackView = lazy(() =>
  import('../pages/FinanceDisposalBuybackView.tsx').then((m) => ({
    default: m.FinanceDisposalBuybackView,
  }))
);
const AssetRegisterView = lazy(() =>
  import('../pages/AssetRegisterView.tsx').then((m) => ({
    default: m.AssetRegisterView,
  }))
);
const FinanceReconciliationView = lazy(() =>
  import('../pages/FinanceReconciliationView.tsx').then((m) => ({
    default: m.FinanceReconciliationView,
  }))
);
const FinancialBooksManagementView = lazy(() =>
  import('../pages/FinancialBooksManagementView.tsx').then((m) => ({
    default: m.FinancialBooksManagementView,
  }))
);

interface FinanceWorkspaceProps {
  currentTab: string;
  currentUser: User;
  assets: Asset[];
  summaryData: any;
  companies: Company[];
  categories: AssetCategory[];
  sites: Site[];
  departments: Department[];
  selectedCompanyId: number | null;
  asOfDate: string;
  assetRefreshTrigger: number;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset: (assetId: number) => void;
  onRefresh: () => void;
  onRefreshAssets: () => void;
  onOpenRegisterModal: () => void;
  onOpenEditModal: (asset: Asset) => void;
  onOpenAmcRenewalModal: (asset: Asset) => void;
  onOpenBulkImportModal: () => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onOpenQrModal: (asset: Asset) => void;
  onOpenPrintModal: (asset: Asset) => void;
  onOpenDisposalModal: (asset?: Asset | null) => void;
  onNavigateTab?: (tab: string) => void;
  edition?: EditionProfile;
}

export const FinanceWorkspace: React.FC<FinanceWorkspaceProps> = ({
  currentTab,
  currentUser,
  assets,
  summaryData,
  companies,
  categories,
  sites,
  departments,
  selectedCompanyId,
  asOfDate,
  assetRefreshTrigger,
  onOpenApp,
  onSelectAsset,
  onRefresh,
  onRefreshAssets,
  onOpenRegisterModal,
  onOpenEditModal,
  onOpenAmcRenewalModal,
  onOpenBulkImportModal,
  onOpenCustodyModal,
  onOpenQrModal,
  onOpenPrintModal,
  onOpenDisposalModal,
  onNavigateTab,
  edition,
}) => {
  const isFinanceOrAdmin =
    currentUser.role_code === 'Administrator' || currentUser.role_code === 'Finance';

  return (
    <Suspense fallback={<WorkspaceLoader label="Loading Finance module..." reserveContentSpace />}>
      {onNavigateTab && (
        <WorkspaceModuleTabs
          moduleId="finance"
          activeWorkspace="finance"
          currentTab={currentTab}
          onSelectTab={onNavigateTab}
          edition={edition}
          ariaLabel="Finance sections"
        />
      )}
      {currentTab !== 'fin-overview' &&
        currentTab !== 'financial-centre' &&
        currentTab !== 'finance-dashboard' && (
          <ModuleKpiRibbon
            moduleKey="finance-sub"
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            refreshTrigger={assetRefreshTrigger}
            edition={edition}
          />
        )}
      {(currentTab === 'fin-overview' ||
        currentTab === 'financial-centre' ||
        currentTab === 'finance-dashboard') && (
        <div className="space-y-6">
          <InAssetPageHeader
            title="Asset Finance & Accounting"
            badge={{ label: 'Multi-Book Finance', tone: 'emerald' }}
            description="Portfolio capitalization, multi-book depreciation analytics, SLM vs WDV schedules, and statutory reconciliation."
            asOfDate={asOfDate}
            actions={
              <div className="flex items-center gap-2 flex-wrap">
                {onOpenApp && (
                  <button
                    type="button"
                    onClick={() => onOpenApp('operations', 'budget-forecast')}
                    className="ap-btn-primary flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition cursor-pointer"
                  >
                    <TrendingUp className="w-3.5 h-3.5" />
                    <span>CAPEX &amp; Budget</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                )}
                {!isFinanceOrAdmin && (
                  <div
                    style={{
                      backgroundColor: 'var(--ap-warning-soft)',
                      borderColor: 'var(--ap-warning-border)',
                      color: 'var(--ap-warning-text)',
                    }}
                    className="flex items-center gap-1.5 px-2.5 py-1.5 border rounded-md text-xs font-semibold"
                  >
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                    <span>Read-Only ({currentUser.role_code})</span>
                  </div>
                )}
              </div>
            }
          />
          <EnterpriseFinanceDashboardView
            summaryData={summaryData}
            assets={assets}
            currentUser={currentUser}
            companies={companies}
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            onRefresh={onRefresh}
            onSelectAsset={onSelectAsset}
          />
        </div>
      )}

      {currentTab === 'fin-schedules' && (
        <div className="space-y-6">
          <InAssetPageHeader
            title="Book Depreciation Schedules (SLM vs WDV)"
            badge={{ label: 'Companies Act Sch II', tone: 'emerald' }}
            description="Run asset-level Straight-Line and Written-Down-Value schedules, compare period depreciation, and inspect book carry-forwards."
            asOfDate={asOfDate}
          />
          <FinancialCentreView
            assets={assets}
            currentUser={currentUser}
            companies={companies}
            sites={sites}
            categories={categories}
            departments={departments}
            selectedCompanyId={selectedCompanyId}
            onSelectAsset={onSelectAsset}
            asOfDate={asOfDate}
          />
        </div>
      )}

      {currentTab === 'fin-tax' && (
        <div className="space-y-6">
          <InAssetPageHeader
            title="Income Tax Depreciation Blocks (Sec 32)"
            badge={{ label: 'Income Tax Act', tone: 'emerald' }}
            description="Block-of-assets WDV calculation with 180-day half-year put-to-use additions, Company/Site/Category rollups, and statutory CSV/print schedules."
            asOfDate={asOfDate}
          />
          <IncomeTaxDepreciationView
            companyId={selectedCompanyId}
            companies={companies}
            sites={sites}
            categories={categories}
            asOfDate={asOfDate}
            onSelectAsset={onSelectAsset}
          />
        </div>
      )}

      {(currentTab === 'fin-close' || currentTab === 'closes') && (
        <div className="space-y-6">
          <InAssetPageHeader
            title="Financial Year Close (Maker-Checker)"
            badge={{ label: 'Dual-Control Lock', tone: 'emerald' }}
            description="Initiate period closes, post statutory audit adjustments, submit for checker verification, and lock immutable FY snapshots."
            asOfDate={asOfDate}
          />
          <FinancialYearCloseView
            currentUser={currentUser}
            selectedCompanyId={selectedCompanyId}
            asOfDate={asOfDate}
            assets={assets}
            onSelectAsset={onSelectAsset}
          />
        </div>
      )}

      {(currentTab === 'fin-disposals' || currentTab === 'fin-buyback') && (
        <FinanceDisposalBuybackView
          currentUser={currentUser}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={onOpenDisposalModal}
          onRefreshAssets={onRefreshAssets}
          refreshTrigger={assetRefreshTrigger}
          initialSubTab={currentTab === 'fin-buyback' ? 'buyback' : 'disposals'}
        />
      )}

      {currentTab === 'fin-reconciliation' && (
        <FinanceReconciliationView
          assets={assets}
          currentUser={currentUser}
          companies={companies}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          onSelectAsset={onSelectAsset}
          onOpenApp={onOpenApp}
        />
      )}

      {currentTab === 'fin-register' && (
        <AssetRegisterView
          mode="finance"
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

      {currentTab === 'fin-books' && (
        <div className="space-y-6">
          <InAssetPageHeader
            title="Financial Books & Multi-Book Ledgers"
            badge={{ label: 'Multi-Book Accounting', tone: 'emerald' }}
            description="Configure company-scoped Statutory, Tax, IFRS, US GAAP, and Management books with historical record protection and primary book designation."
            asOfDate={asOfDate}
          />
          <FinancialBooksManagementView
            currentUser={currentUser}
            companies={companies}
            selectedCompanyId={selectedCompanyId}
            onBooksChanged={onRefresh}
          />
        </div>
      )}
    </Suspense>
  );
};
