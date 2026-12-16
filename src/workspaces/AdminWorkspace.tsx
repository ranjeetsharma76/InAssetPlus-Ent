import React, { Suspense, lazy } from 'react';
import {
  Asset,
  AssetCategory,
  AssetClass,
  Company,
  Department,
  Employee,
  Site,
  User,
  Vendor,
} from '../types/inasset.ts';
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { WorkspaceModuleTabs } from '../components/layout/WorkspaceModuleTabs.tsx';
import { ModuleKpiRibbon } from '../components/layout/ModuleKpiRibbon.tsx';
import { EditionProfile } from '../../shared/editionProfile.ts';

const UsersAndAccessView = lazy(() =>
  import('../pages/UsersAndAccessView.tsx').then((m) => ({ default: m.UsersAndAccessView }))
);
const MasterDataView = lazy(() =>
  import('../pages/MasterDataView.tsx').then((m) => ({ default: m.MasterDataView }))
);
const SecurityAuditView = lazy(() =>
  import('../pages/SecurityAuditView.tsx').then((m) => ({ default: m.SecurityAuditView }))
);
const BackupRestoreView = lazy(() =>
  import('../pages/BackupRestoreView.tsx').then((m) => ({ default: m.BackupRestoreView }))
);
const PlatformSetupView = lazy(() =>
  import('../pages/PlatformSetupView.tsx').then((m) => ({ default: m.PlatformSetupView }))
);
const EnterpriseAppearanceBrandingPanel = lazy(() =>
  import('../components/admin/EnterpriseAppearanceBrandingPanel.tsx').then((m) => ({
    default: m.EnterpriseAppearanceBrandingPanel,
  }))
);
const AutomationIntegrationsPanel = lazy(() =>
  import('../components/automation/AutomationIntegrationsPanel.tsx').then((m) => ({
    default: m.AutomationIntegrationsPanel,
  }))
);

interface AdminWorkspaceProps {
  currentTab: string;
  currentUser: User;
  companies: Company[];
  sites: Site[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  categories: AssetCategory[];
  classes: AssetClass[];
  selectedCompanyId: number | null;
  asOfDate: string;
  onRefreshMasterData: () => Promise<void>;
  onSelectAsset: (assetId: number) => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onLogout: () => void;
  onNavigateTab?: (tab: string) => void;
  edition?: EditionProfile;
}

const ADMINISTRATION_GROUP_TABS = new Set([
  'admin-users',
  'admin-appearance',
  'admin-backup',
  'admin-automation',
  'admin-setup',
  'admin-sso',
  'admin-secrets',
  'admin-db-migration',
]);

export const AdminWorkspace: React.FC<AdminWorkspaceProps> = ({
  currentTab,
  currentUser,
  companies,
  sites,
  departments,
  employees,
  vendors,
  categories,
  classes,
  selectedCompanyId,
  asOfDate,
  onRefreshMasterData,
  onSelectAsset,
  onOpenCustodyModal,
  onLogout,
  onNavigateTab,
  edition,
}) => {
  return (
    <Suspense fallback={<WorkspaceLoader label="Loading Governance module..." reserveContentSpace />}>
      {onNavigateTab && ADMINISTRATION_GROUP_TABS.has(currentTab) && (
        <WorkspaceModuleTabs
          moduleId="administration"
          activeWorkspace="admin"
          currentTab={currentTab}
          onSelectTab={onNavigateTab}
          edition={edition}
          ariaLabel="Administration sections"
        />
      )}
      <ModuleKpiRibbon
        moduleKey={
          currentTab === 'master-data'
            ? 'master-data'
            : currentTab === 'admin-security' || currentTab === 'governance'
            ? 'governance'
            : 'administration'
        }
        selectedCompanyId={selectedCompanyId}
        asOfDate={asOfDate}
        edition={edition}
      />
      {currentTab === 'admin-users' && (
        <UsersAndAccessView
          currentUser={currentUser}
          companies={companies}
          sites={sites}
          employees={employees}
          onRefreshMasterData={onRefreshMasterData}
          onOpenSsoSetup={onNavigateTab ? () => onNavigateTab('admin-sso') : undefined}
        />
      )}

      {currentTab === 'master-data' && (
        <MasterDataView
          companies={companies}
          sites={sites}
          departments={departments}
          employees={employees}
          vendors={vendors}
          categories={categories}
          classes={classes}
          currentUser={currentUser}
          onRefreshMasterData={onRefreshMasterData}
          selectedCompanyId={selectedCompanyId}
          asOfDate={asOfDate}
          onSelectAsset={onSelectAsset}
          onOpenCustodyModal={onOpenCustodyModal}
        />
      )}

      {(currentTab === 'admin-security' || currentTab === 'governance') && (
        <SecurityAuditView currentUser={currentUser} onLogout={onLogout} />
      )}

      {currentTab === 'admin-backup' && (
        <BackupRestoreView currentUser={currentUser} />
      )}

      {(currentTab === 'admin-setup' ||
        currentTab === 'admin-sso' ||
        currentTab === 'admin-db-migration' ||
        currentTab === 'admin-secrets') && (
        <PlatformSetupView
          currentUser={currentUser}
          currentTab={currentTab}
          edition={edition}
          onRefreshMasterData={onRefreshMasterData}
          onNavigateTab={onNavigateTab}
        />
      )}

      {currentTab === 'admin-appearance' && (
        <EnterpriseAppearanceBrandingPanel
          currentUser={currentUser}
          companies={companies}
          selectedCompanyId={selectedCompanyId}
          onRefreshMasterData={onRefreshMasterData}
        />
      )}

      {currentTab === 'admin-automation' && (
        <AutomationIntegrationsPanel
          selectedCompanyId={selectedCompanyId ?? companies[0]?.id ?? currentUser.company_id ?? null}
          currentUser={currentUser}
          defaultSubTab="jobs"
        />
      )}
    </Suspense>
  );
};
