import React, { Suspense, lazy, useEffect, useState } from 'react';
import { User } from '../types/inasset.ts';
import { EditionProfile } from '../../shared/editionProfile.ts';
import { WorkspaceLoader } from '../components/WorkspaceLoader.tsx';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { EnterpriseTabs, EnterpriseTabItem } from '../components/ui/EnterprisePrimitives.tsx';
import { ArrowRightLeft, KeyRound, Network } from 'lucide-react';

const EnterpriseAuthAdminPanel = lazy(() =>
  import('../components/admin/EnterpriseAuthAdminPanel.tsx').then((m) => ({
    default: m.EnterpriseAuthAdminPanel,
  }))
);
const DatabaseMigrationView = lazy(() =>
  import('./DatabaseMigrationView.tsx').then((m) => ({
    default: m.DatabaseMigrationView,
  }))
);
const SecretManagementView = lazy(() =>
  import('./SecretManagementView.tsx').then((m) => ({
    default: m.SecretManagementView,
  }))
);

export type PlatformSetupSubTab = 'sso' | 'migration' | 'secrets';

interface PlatformSetupViewProps {
  currentUser: User;
  currentTab: string;
  edition?: EditionProfile;
  onRefreshMasterData: () => Promise<void>;
  onNavigateTab?: (tab: string) => void;
}

function resolveInitialSubTab(
  currentTab: string,
  allowMigration: boolean
): PlatformSetupSubTab {
  if (currentTab === 'admin-db-migration' && allowMigration) return 'migration';
  if (currentTab === 'admin-secrets') return 'secrets';
  return 'sso';
}

export const PlatformSetupView: React.FC<PlatformSetupViewProps> = ({
  currentUser,
  currentTab,
  edition,
  onRefreshMasterData,
  onNavigateTab,
}) => {
  const allowMigration = !edition || edition.features.dbMigration;
  const [subTab, setSubTab] = useState<PlatformSetupSubTab>(() =>
    resolveInitialSubTab(currentTab, allowMigration)
  );

  useEffect(() => {
    if (currentTab === 'admin-db-migration' && allowMigration) {
      setSubTab('migration');
    } else if (currentTab === 'admin-secrets') {
      setSubTab('secrets');
    } else if (currentTab === 'admin-sso' || currentTab === 'admin-setup') {
      setSubTab('sso');
    }
  }, [currentTab, allowMigration]);

  const tabItems: EnterpriseTabItem[] = [
    { id: 'sso', label: 'Directory & SSO Federation', icon: Network },
    ...(allowMigration
      ? [{ id: 'migration', label: 'Database Migration (SQLite ↔ SQL Server)', icon: ArrowRightLeft }]
      : []),
    { id: 'secrets', label: 'Secret & Key Vault', icon: KeyRound },
  ];

  const handleSelectSubTab = (nextId: string) => {
    const typed = nextId as PlatformSetupSubTab;
    setSubTab(typed);
    if (onNavigateTab) {
      if (typed === 'migration') onNavigateTab('admin-db-migration');
      else if (typed === 'secrets') onNavigateTab('admin-secrets');
      else onNavigateTab('admin-sso');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <EnterpriseTabs
          items={tabItems}
          activeId={subTab}
          onChange={handleSelectSubTab}
          ariaLabel="Platform Setup & Infrastructure modules"
        />
      </div>

      <Suspense fallback={<WorkspaceLoader label="Loading infrastructure module..." />}>
        {subTab === 'sso' && (
          <div className="space-y-5">
            <InAssetPageHeader
              title="Directory, Windows IIS & SSO Federation"
              badge={{ label: 'Identity Infrastructure', tone: 'indigo' }}
              description="Configure Local Auth, IIS Integrated Windows Authentication, Microsoft Entra ID (OIDC), AD FS, and Active Directory identity mappings."
            />
            <EnterpriseAuthAdminPanel
              currentUser={currentUser}
              onRefreshMasterData={onRefreshMasterData}
            />
          </div>
        )}

        {subTab === 'migration' && allowMigration && (
          <DatabaseMigrationView currentUser={currentUser} />
        )}

        {subTab === 'secrets' && <SecretManagementView currentUser={currentUser} />}
      </Suspense>
    </div>
  );
};

export default PlatformSetupView;
