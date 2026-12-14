import React, { useEffect, useMemo, useState } from 'react';
import { User, Company, Site, InAssetAppId, InAssetWorkspace } from '../../types/inasset.ts';
import { EditionProfile } from '../../../shared/editionProfile.ts';
import { ThemeMode } from '../../lib/theme.ts';
import { isGlobalAdminUser } from '../../lib/rbacClient.ts';
import { InAssetUserMenu } from './InAssetUserMenu.tsx';
import { useTheme } from '../theme/ThemeProvider.tsx';
import { AssetPlusBrandLockup, TenantBrandLogo } from '../ui/EnterprisePrimitives.tsx';
import {
  Menu,
  Building2,
  MapPin,
  Calendar,
  Bell,
  Search,
  Sun,
  Moon,
} from 'lucide-react';

interface InAssetAppHeaderProps {
  currentUser: User | null;
  companies: Company[];
  sites?: Site[];
  selectedCompanyId: number | null;
  selectedSiteId?: number | null;
  onSelectCompany: (companyId: number) => void;
  onSelectSite?: (siteId: number | null) => void;
  asOfDate: string;
  onAsOfDateChange: (newDate: string) => void;
  onAlertsClick: () => void;
  criticalAlertsCount?: number;
  expiringCount?: number;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  onLogout: () => void;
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

export const InAssetAppHeader: React.FC<InAssetAppHeaderProps> = ({
  currentUser,
  companies,
  sites = [],
  selectedCompanyId,
  selectedSiteId = null,
  onSelectCompany,
  onSelectSite,
  asOfDate,
  onAsOfDateChange,
  onAlertsClick,
  criticalAlertsCount = 0,
  expiringCount = 0,
  theme = 'light',
  onToggleTheme,
  onLogout,
  onToggleSidebar,
  isMobileSidebarOpen = false,
  onOpenPreferences,
  onOpenSecurity,
  onOpenSelfService,
  allowedApps = [],
  onSelectWorkspace,
  onOpenCommandPalette,
  edition,
}) => {
  const { organizationDefaults, companyBranding, mode, resolvedMode, setMode, allowUserThemeOverride } = useTheme();
  const currentCompany = companies.find((c) => c.id === selectedCompanyId);

  const tenantLogoUrl = currentCompany
    ? currentCompany.logo_url || organizationDefaults.logoUrl || null
    : companyBranding?.logoUrl || organizationDefaults.logoUrl || null;

  const tenantDisplayName =
    currentCompany?.name || organizationDefaults.organizationName || null;

  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    setLogoFailed(false);
  }, [tenantLogoUrl]);

  const nextToggleMode: 'light' | 'dark' = resolvedMode === 'dark' ? 'light' : 'dark';
  const ToggleThemeIcon = nextToggleMode === 'dark' ? Moon : Sun;

  const scopedSites = useMemo(() => {
    if (!selectedCompanyId) return sites;
    return sites.filter((s) => !s.company_id || s.company_id === selectedCompanyId);
  }, [sites, selectedCompanyId]);

  const formatCompanyShort = (c?: Company) => {
    if (!c) return '';
    const firstWord = (c.name || '').trim().split(/\s+/)[0]?.replace(/[^a-zA-Z0-9]/g, '') || '';
    return `${c.code} ${firstWord}`.trim();
  };

  const totalActionAlerts = criticalAlertsCount > 0 ? criticalAlertsCount : expiringCount;
  const companySelector = (
    <div className="ap-header-control flex items-center gap-1.5 px-1.5 sm:px-2 h-7 sm:h-8 rounded-md border text-xs transition min-w-0 sm:min-w-[116px] sm:max-w-[175px]">
      <Building2
        className="w-3.5 h-3.5 shrink-0 hidden sm:block"
        style={{ color: 'var(--ap-header-muted)' }}
      />
      <select
        aria-label="Select operating company"
        value={selectedCompanyId || ''}
        onChange={(e) => onSelectCompany(e.target.value ? Number(e.target.value) : 0)}
        className="bg-transparent font-medium focus:outline-none cursor-pointer text-[11px] sm:text-xs w-full min-w-0 truncate"
        title="Select authorized operating company"
      >
        {isGlobalAdminUser(currentUser) && companies.length > 1 && (
          <option value="" className="bg-slate-900 text-white">
            All Companies ({companies.length})
          </option>
        )}
        {companies.map((c) => (
          <option key={c.id} value={c.id} className="bg-slate-900 text-white">
            {formatCompanyShort(c)}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <header className="ap-header border-b sticky top-0 z-30 select-none shrink-0 w-full" inert={isMobileSidebarOpen}>
      <div className="h-[54px] min-h-[54px] max-h-[54px] px-3 sm:px-4 flex items-center justify-between gap-2 w-full">
        {/* Left: Mobile Sidebar Toggle + AssetPlus Product Identity + Tenant Branding */}
        <div className="flex items-center gap-2.5 min-w-0">
          {onToggleSidebar && (
            <button
              type="button"
              id="mobile-navigation-toggle"
              onClick={onToggleSidebar}
              className="lg:hidden grid place-items-center size-10 rounded-md ap-header-control border transition cursor-pointer shrink-0"
              aria-label="Toggle navigation menu"
              aria-expanded={isMobileSidebarOpen}
              aria-controls="primary-enterprise-navigation"
              title="Toggle navigation menu"
            >
              <Menu className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (onSelectWorkspace) {
                onSelectWorkspace(allowedApps.length > 1 ? 'hub' : (allowedApps[0] || 'operations'));
              }
            }}
            className="flex items-center cursor-pointer shrink-0 group"
            title={`${edition?.name || 'AssetPlus Enterprise Edition'} — Home`}
          >
            <AssetPlusBrandLockup
              layout="stacked"
              surface="dark"
              size="md"
              hideWordmarkOnMobile
              className="transition-opacity group-hover:opacity-95"
            />
          </button>

          {(tenantLogoUrl || tenantDisplayName) && (
            <>
              <div
                className="h-4 w-px hidden lg:block shrink-0"
                style={{ backgroundColor: 'var(--ap-header-border)' }}
                aria-hidden="true"
              />
              <div className="hidden lg:flex items-center gap-2.5 min-w-0 max-w-[260px]">
                {tenantLogoUrl && !logoFailed && (
                  <TenantBrandLogo
                    src={tenantLogoUrl}
                    alt={tenantDisplayName || 'Organization logo'}
                    surface="dark"
                    imgClassName="h-6 max-w-[84px] xl:max-w-[132px] w-auto object-contain shrink-0"
                    onError={() => setLogoFailed(true)}
                  />
                )}
                {tenantDisplayName && (
                  <span
                    className="text-xs font-medium truncate"
                    style={{ color: 'var(--ap-header-muted)' }}
                    title={tenantDisplayName}
                  >
                    {tenantDisplayName}
                  </span>
                )}
              </div>
            </>
          )}
        </div>

        {/* Center: Authorized Company & Site Scope + As-Of Valuation Date */}
        <div className="hidden sm:flex sm:flex-1 items-center justify-end lg:justify-center gap-2 min-w-0 px-1">
          {companySelector}

          {/* Site Selector */}
          {onSelectSite && scopedSites.length > 0 && (
            <div className="hidden md:flex ap-header-control items-center gap-1.5 px-2 h-8 rounded-md border text-xs transition min-w-[112px] max-w-[165px] shrink-0">
              <MapPin
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: 'var(--ap-header-muted)' }}
              />
              <select
                aria-label="Filter by site or plant"
                value={selectedSiteId || ''}
                onChange={(e) => onSelectSite(e.target.value ? Number(e.target.value) : null)}
                className="bg-transparent font-medium focus:outline-none cursor-pointer text-xs w-full truncate"
                title="Filter authorized workspace view by site or plant"
              >
                <option value="" className="bg-slate-900 text-white">
                  All Sites ({scopedSites.length})
                </option>
                {scopedSites.map((s) => (
                  <option key={s.id} value={s.id} className="bg-slate-900 text-white">
                    {s.code ? `${s.code} — ${s.name}` : s.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Valuation As-Of Date */}
          <div className="hidden xl:flex ap-header-control items-center gap-1.5 px-2 h-8 rounded-md border text-xs transition shrink-0">
            <Calendar
              className="w-3.5 h-3.5 shrink-0"
              style={{ color: 'var(--ap-header-muted)' }}
            />
            <input
              type="date"
              aria-label="As-of valuation date"
              value={asOfDate}
              onChange={(e) => onAsOfDateChange(e.target.value)}
              className="bg-transparent font-mono tabular-nums font-medium focus:outline-none cursor-pointer text-[11px] w-[108px]"
              title="As-Of valuation date for depreciation and reporting"
            />
          </div>
        </div>

        {/* Right: Global Search + Action Centre Alerts + Appearance Switcher + User Profile */}
        <div className="flex items-center gap-1.5 shrink-0">
          {onOpenCommandPalette && (
            <button
              type="button"
              onClick={onOpenCommandPalette}
              title="Global Search & Quick Navigation (Ctrl+K)"
              aria-label="Open global search"
              className="ap-header-control flex items-center gap-1.5 px-2.5 h-8 rounded-md border transition cursor-pointer text-xs font-medium whitespace-nowrap shrink-0"
            >
              <Search
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: 'var(--ap-header-muted)' }}
              />
              <span
                className="hidden lg:inline"
                style={{ color: 'var(--ap-header-muted)' }}
              >
                Search
              </span>
              <kbd
                className="hidden 2xl:inline-block ml-0.5 px-1 py-0.2 rounded text-[10px] font-mono border"
                style={{
                  borderColor: 'var(--ap-header-control-border)',
                  color: 'var(--ap-header-muted)',
                }}
              >
                Ctrl+K
              </kbd>
            </button>
          )}

          {(allowedApps.length === 0 || allowedApps.includes('operations')) && (
            <button
              type="button"
              onClick={onAlertsClick}
              className="ap-header-control flex items-center gap-1.5 px-2 h-8 rounded-md border text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0"
              title="Open Action Centre & Alerts"
              aria-label={`Action Centre alerts${totalActionAlerts > 0 ? ` (${totalActionAlerts})` : ''}`}
            >
              <Bell
                className="w-3.5 h-3.5 shrink-0"
                style={{
                  color:
                    criticalAlertsCount > 0
                      ? 'var(--ap-danger)'
                      : expiringCount > 0
                      ? 'var(--ap-warning)'
                      : 'var(--ap-header-muted)',
                }}
              />
              <span
                aria-hidden="true"
                className={`w-[4ch] text-right text-[11px] font-mono tabular-nums font-bold ${totalActionAlerts ? '' : 'invisible'}`}
                style={{ color: criticalAlertsCount > 0 ? 'var(--ap-danger)' : 'var(--ap-warning)' }}
              >
                {totalActionAlerts > 999 ? '999+' : totalActionAlerts}
              </span>
            </button>
          )}

          {allowUserThemeOverride && (
            <button
              type="button"
              onClick={() => void setMode(nextToggleMode)}
              aria-label={nextToggleMode === 'dark' ? 'Switch to Dark mode' : 'Switch to Light mode'}
              title={
                mode === 'system'
                  ? `System (${resolvedMode}) — Click to switch to ${nextToggleMode === 'dark' ? 'Dark' : 'Light'} mode`
                  : nextToggleMode === 'dark'
                  ? 'Switch to Dark mode'
                  : 'Switch to Light mode'
              }
              className="ap-header-control relative inline-flex items-center justify-center w-8 h-8 rounded-md border transition-all duration-150 cursor-pointer hover:opacity-90 active:scale-95 shrink-0"
              style={{ color: 'var(--ap-header-text)' }}
            >
              <ToggleThemeIcon className="w-4 h-4 transition-transform duration-200" />
            </button>
          )}

          <InAssetUserMenu
            currentUser={currentUser}
            theme={theme}
            onToggleTheme={onToggleTheme}
            onLogout={onLogout}
            onOpenPreferences={onOpenPreferences}
            onOpenSecurity={onOpenSecurity}
            onOpenSelfService={onOpenSelfService}
          />
        </div>
      </div>

      {/* Compact Secondary Context Strip for Mobile (<768px) & Tablet (768px-1279px) */}
      <div
        className="xl:hidden px-3 sm:px-4 py-1.5 border-t flex items-center justify-between gap-2 text-xs w-full"
        style={{ borderColor: 'var(--ap-header-border)' }}
      >
        <div className="sm:hidden flex-1 min-w-0">{companySelector}</div>
        {/* Mobile Site Filter (hidden >=md because primary header renders it at md+) */}
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {onSelectSite && scopedSites.length > 0 ? (
            <div className="md:hidden ap-header-control flex items-center gap-1.5 px-1.5 sm:px-2 h-7 rounded-md border text-[11px] min-w-0 w-full max-w-[190px]">
              <MapPin
                className="hidden sm:block w-3 h-3 shrink-0"
                style={{ color: 'var(--ap-header-muted)' }}
              />
              <select
                aria-label="Filter by site or plant (mobile)"
                value={selectedSiteId || ''}
                onChange={(e) => onSelectSite(e.target.value ? Number(e.target.value) : null)}
                className="bg-transparent font-medium focus:outline-none cursor-pointer text-[11px] w-full min-w-0 truncate"
              >
                <option value="" className="bg-slate-900 text-white">
                  All Sites ({scopedSites.length})
                </option>
                {scopedSites.map((s) => (
                  <option key={s.id} value={s.id} className="bg-slate-900 text-white">
                    {s.code ? `${s.code} — ${s.name}` : s.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <span className="md:hidden text-[11px] font-medium truncate" style={{ color: 'var(--ap-header-muted)' }}>
              {tenantDisplayName || 'AssetPlus Enterprise'}
            </span>
          )}

          <span className="hidden md:inline text-[11px] font-medium truncate" style={{ color: 'var(--ap-header-muted)' }}>
            {currentCompany ? `${currentCompany.name} (${currentCompany.code})` : `${companies.length} Legal Entities`}
          </span>
        </div>

        {/* Mobile/Tablet Valuation As-Of Date */}
        <div className="ap-header-control flex items-center gap-1.5 px-2 h-7 rounded-md border text-[11px] shrink-0 ml-auto">
          <Calendar
            className="hidden sm:block w-3 h-3 shrink-0"
            style={{ color: 'var(--ap-header-muted)' }}
          />
          <span className="hidden sm:inline" style={{ color: 'var(--ap-header-muted)' }}>
            As of
          </span>
          <input
            type="date"
            aria-label="As-of valuation date (mobile/tablet)"
            value={asOfDate}
            onChange={(e) => onAsOfDateChange(e.target.value)}
            className="bg-transparent font-mono tabular-nums font-medium focus:outline-none cursor-pointer text-[11px] w-[104px]"
          />
        </div>
      </div>
    </header>
  );
};
