import React, { useEffect, useMemo, useRef, useState } from 'react';
import { User, Company, Site, InAssetAppId, InAssetWorkspace } from '../../types/inasset.ts';
import { EditionProfile } from '../../../shared/editionProfile.ts';
import { ThemeMode } from '../../lib/theme.ts';
import { isGlobalAdminUser } from '../../lib/rbacClient.ts';
import { InAssetUserMenu } from './InAssetUserMenu.tsx';
import { useTheme } from '../theme/ThemeProvider.tsx';
import { AssetPlusLogoMark } from '../ui/EnterprisePrimitives.tsx';
import {
  Menu,
  Building2,
  MapPin,
  Calendar,
  Bell,
  Search,
  Sun,
  Moon,
  Monitor,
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

  const tenantLogoUrl =
    companyBranding?.logoUrl ||
    currentCompany?.logo_url ||
    organizationDefaults.logoUrl ||
    null;

  const tenantDisplayName =
    currentCompany?.name || organizationDefaults.organizationName || null;

  const [logoFailed, setLogoFailed] = useState(false);
  const [themePillOpen, setThemePillOpen] = useState(false);
  const themePillRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setLogoFailed(false);
  }, [tenantLogoUrl]);

  useEffect(() => {
    if (!themePillOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (themePillRef.current && !themePillRef.current.contains(e.target as Node)) {
        setThemePillOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setThemePillOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [themePillOpen]);

  const themeOrder: Record<'light' | 'dark' | 'system', readonly ('light' | 'dark' | 'system')[]> = {
    system: ['dark', 'light'],
    light: ['dark', 'system'],
    dark: ['light', 'system'],
  };
  const themeMeta: Record<'light' | 'dark' | 'system', { label: string; icon: typeof Sun }> = {
    light: { label: 'Light', icon: Sun },
    dark: { label: 'Dark', icon: Moon },
    system: { label: 'System', icon: Monitor },
  };
  const currentThemeMeta = themeMeta[mode] || themeMeta.system;
  const ActiveThemeIcon = currentThemeMeta.icon;
  const otherThemeModes = themeOrder[mode] || themeOrder.system;

  const editionShortLabel =
    edition?.id === 'STANDARD'
      ? 'Standard'
      : edition?.id === 'MIDMARKET'
      ? 'Growth'
      : 'Enterprise';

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

  return (
    <header className="ap-header border-b sticky top-0 z-30 select-none shrink-0 w-full">
      <div className="h-[54px] min-h-[54px] max-h-[54px] px-3 sm:px-4 flex items-center justify-between gap-2 w-full">
        {/* Left: Mobile Sidebar Toggle + AssetPlus Product Identity + Tenant Branding */}
        <div className="flex items-center gap-2.5 min-w-0 shrink-0">
          {onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              className="lg:hidden p-1.5 rounded-md ap-header-control border transition cursor-pointer shrink-0"
              aria-label="Toggle navigation menu"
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
            className="flex items-center gap-2 cursor-pointer shrink-0"
            title={`${edition?.name || 'AssetPlus Enterprise Edition'} — Home`}
          >
            <AssetPlusLogoMark size={26} />
            <div className="flex items-baseline gap-1.5">
              <span className="font-bold text-sm tracking-tight leading-none whitespace-nowrap">
                AssetPlus
              </span>
              <span
                className="hidden sm:inline text-[10px] font-semibold uppercase tracking-wider whitespace-nowrap"
                style={{ color: 'var(--ap-header-muted)' }}
              >
                {editionShortLabel}
              </span>
            </div>
          </button>

          {(tenantLogoUrl || tenantDisplayName) && (
            <>
              <div
                className="h-4 w-px hidden md:block shrink-0"
                style={{ backgroundColor: 'var(--ap-header-border)' }}
                aria-hidden="true"
              />
              <div className="hidden md:flex items-center gap-2 min-w-0 max-w-[200px]">
                {tenantLogoUrl && !logoFailed && (
                  <img
                    src={tenantLogoUrl}
                    alt={tenantDisplayName || 'Organization logo'}
                    className="h-5 max-w-[90px] w-auto object-contain shrink-0"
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
        <div className="flex-1 flex items-center justify-end lg:justify-center gap-1.5 sm:gap-2 min-w-0 px-1">
          {/* Company Selector */}
          <div className="ap-header-control flex items-center gap-1.5 px-2 h-8 rounded-md border text-xs transition min-w-[116px] max-w-[155px] sm:max-w-[175px] shrink-0">
            <Building2
              className="w-3.5 h-3.5 shrink-0 hidden sm:block"
              style={{ color: 'var(--ap-header-muted)' }}
            />
            <select
              aria-label="Select operating company"
              value={selectedCompanyId || ''}
              onChange={(e) => onSelectCompany(e.target.value ? Number(e.target.value) : 0)}
              className="bg-transparent font-medium focus:outline-none cursor-pointer text-xs w-full truncate"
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
              {totalActionAlerts > 0 && (
                <span
                  className="text-[11px] font-mono tabular-nums font-bold"
                  style={{
                    color:
                      criticalAlertsCount > 0
                        ? 'var(--ap-danger)'
                        : 'var(--ap-warning)',
                  }}
                >
                  {totalActionAlerts}
                </span>
              )}
            </button>
          )}

          {allowUserThemeOverride && (
            <div className="relative hidden sm:inline-flex items-center shrink-0" ref={themePillRef}>
              <button
                type="button"
                onClick={() => setThemePillOpen((prev) => !prev)}
                aria-label={`Appearance: ${currentThemeMeta.label} (${resolvedMode}). Click for other modes.`}
                aria-expanded={themePillOpen}
                title={`Theme: ${currentThemeMeta.label}${mode === 'system' ? ` (${resolvedMode})` : ''} — Click to switch (${otherThemeModes.map((m) => themeMeta[m].label).join(' / ')})`}
                className="ap-header-control relative inline-flex items-center justify-center w-8 h-8 rounded-md border transition-all duration-150 cursor-pointer hover:opacity-90 active:scale-95"
                style={{ color: 'var(--ap-header-text)' }}
              >
                <ActiveThemeIcon className="w-4 h-4" />
                {mode === 'system' && (
                  <span
                    aria-hidden="true"
                    className={`absolute bottom-1 right-1 w-1.5 h-1.5 rounded-full ring-1 ring-white/80 dark:ring-slate-900 ${
                      resolvedMode === 'dark' ? 'bg-slate-900 dark:bg-indigo-400' : 'bg-amber-400'
                    }`}
                  />
                )}
              </button>

              {themePillOpen && (
                <div
                  role="group"
                  aria-label="Other theme modes"
                  className="absolute right-0 top-full mt-1.5 inline-flex items-center gap-1 p-1 rounded-full bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border border-slate-200 dark:border-slate-700 shadow-lg z-50"
                >
                  {otherThemeModes.map((targetMode) => {
                    const meta = themeMeta[targetMode];
                    const TargetIcon = meta.icon;
                    return (
                      <button
                        key={targetMode}
                        type="button"
                        onClick={() => {
                          setThemePillOpen(false);
                          void setMode(targetMode);
                        }}
                        aria-label={meta.label}
                        title={meta.label}
                        className="w-7 h-7 rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 hover:text-indigo-600 dark:hover:text-indigo-300 transition-colors cursor-pointer"
                      >
                        <TargetIcon className="w-3.5 h-3.5" />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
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
    </header>
  );
};
