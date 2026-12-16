import React from 'react';
import { User, Company, Site, InAssetAppId, InAssetWorkspace } from '../types/inasset.ts';
import { ThemeMode } from '../lib/theme.ts';
import { EditionProfile } from '../../shared/editionProfile.ts';
import { InAssetAppHeader } from './layout/InAssetAppHeader.tsx';

interface HeaderProps {
  currentUser: User | null;
  availableUsers?: User[];
  companies: Company[];
  sites?: Site[];
  selectedCompanyId: number | null;
  selectedSiteId?: number | null;
  onSelectCompany: (companyId: number) => void;
  onSelectSite?: (siteId: number | null) => void;
  onSwitchUser?: (userId: number) => void;
  asOfDate: string;
  onAsOfDateChange: (date: string) => void;
  expiringCount: number;
  criticalAlertsCount?: number;
  onAlertsClick: () => void;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  onLogout?: () => void;
  onToggleSidebar?: () => void;
  isMobileSidebarOpen?: boolean;
  onOpenPreferences?: () => void;
  onOpenSecurity?: () => void;
  onOpenSelfService?: () => void;
  activeWorkspace?: InAssetWorkspace;
  allowedApps?: InAssetAppId[];
  onSelectWorkspace?: (workspace: InAssetWorkspace) => void;
  onOpenCommandPalette?: () => void;
  edition?: EditionProfile;
}

export const Header: React.FC<HeaderProps> = ({
  currentUser,
  companies,
  sites = [],
  selectedCompanyId,
  selectedSiteId = null,
  onSelectCompany,
  onSelectSite,
  asOfDate,
  onAsOfDateChange,
  expiringCount,
  criticalAlertsCount = 0,
  onAlertsClick,
  theme = 'light',
  onToggleTheme,
  onLogout = () => {},
  onToggleSidebar,
  isMobileSidebarOpen,
  onOpenPreferences,
  onOpenSecurity,
  onOpenSelfService,
  activeWorkspace = 'hub',
  allowedApps = [],
  onSelectWorkspace,
  onOpenCommandPalette,
  edition,
}) => {
  return (
    <InAssetAppHeader
      currentUser={currentUser}
      companies={companies}
      sites={sites}
      selectedCompanyId={selectedCompanyId}
      selectedSiteId={selectedSiteId}
      onSelectCompany={onSelectCompany}
      onSelectSite={onSelectSite}
      asOfDate={asOfDate}
      onAsOfDateChange={onAsOfDateChange}
      onAlertsClick={onAlertsClick}
      criticalAlertsCount={criticalAlertsCount}
      expiringCount={expiringCount}
      theme={theme}
      onToggleTheme={onToggleTheme}
      onLogout={onLogout}
      onToggleSidebar={onToggleSidebar}
      isMobileSidebarOpen={isMobileSidebarOpen}
      onOpenPreferences={onOpenPreferences}
      onOpenSecurity={onOpenSecurity}
      onOpenSelfService={onOpenSelfService}
      activeWorkspace={activeWorkspace}
      allowedApps={allowedApps}
      onSelectWorkspace={onSelectWorkspace}
      onOpenCommandPalette={onOpenCommandPalette}
      edition={edition}
    />
  );
};
