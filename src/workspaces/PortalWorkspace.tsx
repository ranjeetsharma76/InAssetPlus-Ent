import React, { Suspense, lazy } from 'react';
import {
  Asset,
  AssetCategory,
  Company,
  Employee,
  Site,
  User,
} from '../types/inasset.ts';
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { WorkspaceModuleTabs } from '../components/layout/WorkspaceModuleTabs.tsx';
import { ConsolidatedSubNavItem } from '../lib/sidebarConfig.ts';

const PORTAL_TABS: ConsolidatedSubNavItem[] = [
  { id: 'portal-verification', label: 'My Verification', workspace: 'portal', tab: 'my-verification' },
  { id: 'portal-assets', label: 'My Assigned Assets', workspace: 'portal', tab: 'my-assets' },
];

const MyAssetVerificationView = lazy(() =>
  import('../pages/MyAssetVerificationView.tsx').then((m) => ({
    default: m.MyAssetVerificationView,
  }))
);
const MyAssignedAssetsView = lazy(() =>
  import('../pages/MyAssignedAssetsView.tsx').then((m) => ({
    default: m.MyAssignedAssetsView,
  }))
);

interface PortalWorkspaceProps {
  currentTab: string;
  currentUser: User;
  employees: Employee[];
  companies: Company[];
  categories: AssetCategory[];
  sites: Site[];
  selectedCompanyId: number | null;
  asOfDate: string;
  assetRefreshTrigger: number;
  onSelectAsset: (assetId: number) => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onNavigateTab?: (tab: string) => void;
}

export const PortalWorkspace: React.FC<PortalWorkspaceProps> = ({
  currentTab,
  currentUser,
  assetRefreshTrigger,
  onSelectAsset,
  onNavigateTab,
}) => {
  return (
    <Suspense fallback={<WorkspaceLoader label="Loading Employee Portal..." reserveContentSpace />}>
      {onNavigateTab && (
        <WorkspaceModuleTabs
          items={PORTAL_TABS}
          activeWorkspace="portal"
          currentTab={currentTab}
          onSelectTab={onNavigateTab}
          ariaLabel="Self-Service Portal sections"
        />
      )}
      {currentTab === 'my-verification' && (
        <MyAssetVerificationView
          currentUser={currentUser}
          onSelectAsset={onSelectAsset}
        />
      )}

      {currentTab === 'my-assets' && (
        <MyAssignedAssetsView
          currentUser={currentUser}
          refreshTrigger={assetRefreshTrigger}
          onSelectAsset={onSelectAsset}
        />
      )}
    </Suspense>
  );
};
