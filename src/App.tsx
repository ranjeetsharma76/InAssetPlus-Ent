/**
 * InAsset Hub — Enterprise Asset Management & Asset Finance Suite
 * Slim Root Orchestrator with App-Level Code Splitting & URL Routing
 */

import React, { useState, useEffect, useMemo, useCallback, useRef, Suspense, lazy, startTransition } from 'react';
import {
  User,
  Company,
  Site,
  Department,
  Employee,
  Vendor,
  AssetCategory,
  AssetClass,
  Asset,
  AssetCatalogItem,
  InAssetAppId,
  InAssetWorkspace,
} from './types/inasset.ts';
import { fetchJson, clearSessionAuth, setActiveCompanyHeader, ApiRequestError } from './lib/api.ts';
import { isGlobalAdminUser, hasPermission } from './lib/rbacClient.ts';
import { evaluateAssetLifecycle } from '../shared/lifecyclePolicy.ts';
import {
  EditionProfile,
  filterAllowedAppsByEdition,
  getEditionProfile,
} from '../shared/editionProfile.ts';
import {
  readLocalGlobalUiPrefs,
  writeLocalGlobalUiPrefs,
} from './lib/theme.ts';
import { HUB_APP_MAP, getUserAllowedApps, resolveAppForTab } from './lib/hubApps.ts';
import { resolveBreadcrumbTrail } from './lib/sidebarConfig.ts';
import { parseWorkspaceHash, syncBrowserHash } from './lib/workspaceRouting.ts';
import { Header } from './components/Header.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { WorkspaceLoader } from './components/WorkspaceLoader.tsx';
import { PageContainer } from './components/layout/PageContainer.tsx';
import { FeedbackHost } from './components/ui/FeedbackProvider.tsx';
import { ErrorBoundary } from './components/ui/ErrorBoundary.tsx';
import {
  AssetPlusLogoMark,
  EnterpriseBreadcrumbBar,
} from './components/ui/EnterprisePrimitives.tsx';
import { InAssetPreferencesDrawer, UserPreferencesData } from './components/preferences/InAssetPreferencesDrawer.tsx';
import { AppWorkspaceProvider } from './contexts/AppWorkspaceContext.tsx';
import { LoginView } from './components/LoginView.tsx';
import { ChangePasswordModal } from './components/auth/ChangePasswordModal.tsx';
import { useTheme } from './components/theme/ThemeProvider.tsx';
import type { ProvisioningStatusDto } from './components/provisioning/EnterpriseInstallationWizard.tsx';
import { InAssetHubView } from './pages/InAssetHubView.tsx';
import { Clock, AlertCircle, RefreshCw } from 'lucide-react';

// Lazy-loaded Workspace Shells (code-split per application for fast initial load)
const ItamWorkspace = lazy(() =>
  import('./workspaces/ItamWorkspace.tsx').then((m) => ({ default: m.ItamWorkspace }))
);
const EamWorkspace = lazy(() =>
  import('./workspaces/EamWorkspace.tsx').then((m) => ({ default: m.EamWorkspace }))
);
const OperationsWorkspace = lazy(() =>
  import('./workspaces/OperationsWorkspace.tsx').then((m) => ({ default: m.OperationsWorkspace }))
);
const FinanceWorkspace = lazy(() =>
  import('./workspaces/FinanceWorkspace.tsx').then((m) => ({ default: m.FinanceWorkspace }))
);
const AdminWorkspace = lazy(() =>
  import('./workspaces/AdminWorkspace.tsx').then((m) => ({ default: m.AdminWorkspace }))
);
const PortalWorkspace = lazy(() =>
  import('./workspaces/PortalWorkspace.tsx').then((m) => ({ default: m.PortalWorkspace }))
);
const AssetDetailView = lazy(() =>
  import('./pages/AssetDetailView.tsx').then((m) => ({ default: m.AssetDetailView }))
);

// Lazy-loaded Modals (loaded on demand when triggered)
const CommandPaletteModal = lazy(() =>
  import('./components/CommandPaletteModal.tsx').then((m) => ({ default: m.CommandPaletteModal }))
);
const RegisterAssetModal = lazy(() =>
  import('./components/RegisterAssetModal.tsx').then((m) => ({ default: m.RegisterAssetModal }))
);
const AssetFormModal = lazy(() =>
  import('./components/AssetFormModal.tsx').then((m) => ({ default: m.AssetFormModal }))
);
const AmcRenewalModal = lazy(() =>
  import('./components/AmcRenewalModal.tsx').then((m) => ({ default: m.AmcRenewalModal }))
);
const BulkAssetImportModal = lazy(() =>
  import('./components/BulkAssetImportModal.tsx').then((m) => ({ default: m.BulkAssetImportModal }))
);
const CustodyModal = lazy(() =>
  import('./components/CustodyModal.tsx').then((m) => ({ default: m.CustodyModal }))
);
const DisposalModal = lazy(() =>
  import('./components/DisposalModal.tsx').then((m) => ({ default: m.DisposalModal }))
);
const QrCodeModal = lazy(() =>
  import('./components/QrCodeModal.tsx').then((m) => ({ default: m.QrCodeModal }))
);
const PrintableAssetCardModal = lazy(() =>
  import('./components/PrintableAssetCardModal.tsx').then((m) => ({ default: m.PrintableAssetCardModal }))
);
const EnterpriseInstallationWizard = lazy(() =>
  import('./components/provisioning/EnterpriseInstallationWizard.tsx').then((m) => ({
    default: m.EnterpriseInstallationWizard,
  }))
);
const EnterpriseRecoveryConsole = lazy(() =>
  import('./components/provisioning/EnterpriseRecoveryConsole.tsx').then((m) => ({
    default: m.EnterpriseRecoveryConsole,
  }))
);

export default function App() {
  // Multi-App Workspace & Navigation state
  const [activeWorkspace, setActiveWorkspace] = useState<InAssetWorkspace>('hub');
  const [currentTab, setCurrentTab] = useState<string>('dashboard');
  const [returnTabAfterDetail, setReturnTabAfterDetail] = useState<string>('assets');
  const [selectedAssetId, setSelectedAssetId] = useState<number | null>(null);
  const [hasInitializedWorkspace, setHasInitializedWorkspace] = useState(false);

  // Global Valuation Date
  const [asOfDate, setAsOfDate] = useState<string>(() => new Date().toISOString().split('T')[0]);

  // User & Company state
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [availableUsers, setAvailableUsers] = useState<User[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  // Never hardcode company ID 1 before auth & authorized companies are resolved
  const [selectedCompanyId, setSelectedCompanyId] = useState<number | null>(null);
  const [selectedSiteId, setSelectedSiteId] = useState<number | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [masterDataReady, setMasterDataReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [workspaceLoadError, setWorkspaceLoadError] = useState<string | null>(null);
  const [provisioningStatus, setProvisioningStatus] = useState<ProvisioningStatusDto | null>(null);
  const [provisioningViewMode, setProvisioningViewMode] = useState<'auto' | 'setup' | 'recovery'>('auto');
  const [authBranding, setAuthBranding] = useState<{
    id?: number;
    name?: string;
    code?: string;
    logo_url?: string | null;
  } | null>(null);
  const [activeEdition, setActiveEdition] = useState<EditionProfile>(() =>
    getEditionProfile(import.meta.env?.VITE_ASSETPLUS_EDITION)
  );

  // Monotonic sequence & abort refs to prevent stale network responses from overwriting newer state
  const authInitSeqRef = useRef(0);
  const assetLoadSeqRef = useRef(0);
  const authAbortRef = useRef<AbortController | null>(null);
  const assetAbortRef = useRef<AbortController | null>(null);
  const hasInitializedWorkspaceRef = useRef(false);
  const selectedCompanyIdRef = useRef<number | null>(null);

  // Master Data state
  const [sites, setSites] = useState<Site[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [categories, setCategories] = useState<AssetCategory[]>([]);
  const [classes, setClasses] = useState<AssetClass[]>([]);

  // Asset & Financial Data
  const [assets, setAssets] = useState<Asset[]>([]);
  const [summaryData, setSummaryData] = useState<any>(null);
  const [pendingCloseCount, setPendingCloseCount] = useState<number>(0);
  const [loading, setLoading] = useState(false);

  // Modal triggers
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isRegisterModalOpen, setIsRegisterModalOpen] = useState(false);
  const [catalogPreset, setCatalogPreset] = useState<AssetCatalogItem | null>(null);
  const [isBulkImportModalOpen, setIsBulkImportModalOpen] = useState(false);
  const [assetRefreshTrigger, setAssetRefreshTrigger] = useState(0);
  const [activeCustodyAsset, setActiveCustodyAsset] = useState<Asset | null>(null);
  const [activeEditAsset, setActiveEditAsset] = useState<Asset | null>(null);
  const [activeAmcAsset, setActiveAmcAsset] = useState<Asset | null>(null);
  const [activeDisposalAsset, setActiveDisposalAsset] = useState<Asset | null>(null);
  const [isDisposalModalOpen, setIsDisposalModalOpen] = useState(false);
  const [activeQrAsset, setActiveQrAsset] = useState<Asset | null>(null);
  const [activePrintAsset, setActivePrintAsset] = useState<Asset | null>(null);

  // UI Preferences & Centralized Enterprise Theme State
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isPreferencesOpen, setIsPreferencesOpen] = useState(false);
  const [, setGridDensity] = useState<'compact' | 'comfortable'>('comfortable');
  const {
    resolvedMode,
    setMode,
    syncForSession,
    syncPublicDefaults,
  } = useTheme();

  const allowedApps = useMemo(
    () => filterAllowedAppsByEdition(getUserAllowedApps(currentUser), activeEdition),
    [currentUser, activeEdition]
  );

  useEffect(() => {
    if (!isMobileSidebarOpen) return;
    const desktop = window.matchMedia('(min-width: 64rem)');
    const closeOnDesktop = () => {
      if (desktop.matches) setIsMobileSidebarOpen(false);
    };
    closeOnDesktop();
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, [isMobileSidebarOpen]);

  // Global Ctrl+K / Cmd+K shortcut for Command Palette
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (currentUser && !isMobileSidebarOpen) {
          setIsCommandPaletteOpen((prev) => !prev);
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [currentUser, isMobileSidebarOpen]);

  // Browser Back / Forward URL Hash sync
  useEffect(() => {
    if (!currentUser || !hasInitializedWorkspace) return;
    const handleHashChange = () => {
      const parsed = parseWorkspaceHash(window.location.hash, allowedApps);
      if (parsed) {
        setIsMobileSidebarOpen(false);
        startTransition(() => {
          setActiveWorkspace(parsed.workspace);
          setCurrentTab(parsed.tab);
          setSelectedAssetId(parsed.assetId);
        });
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, [currentUser, hasInitializedWorkspace, allowedApps]);

  const navigateAndSync = useCallback(
    (
      workspace: InAssetWorkspace,
      tab: string,
      assetId: number | null = null,
      replace = false
    ) => {
      startTransition(() => {
        setActiveWorkspace(workspace);
        setCurrentTab(tab);
        setSelectedAssetId(assetId);
      });
      setIsMobileSidebarOpen(false);
      syncBrowserHash(workspace, tab, assetId, replace);
    },
    []
  );

  const routeInitialWorkspace = useCallback(
    (user: User, preferredWorkspace?: InAssetWorkspace) => {
      const apps = filterAllowedAppsByEdition(getUserAllowedApps(user), activeEdition);

      // 1. Respect valid URL hash deep-link first (supports refresh & bookmarking)
      if (typeof window !== 'undefined' && window.location.hash) {
        const parsed = parseWorkspaceHash(window.location.hash, apps);
        if (parsed) {
          navigateAndSync(parsed.workspace, parsed.tab, parsed.assetId, true);
          hasInitializedWorkspaceRef.current = true;
          setHasInitializedWorkspace(true);
          return;
        }
      }

      // 2. Single-app users go straight into their workspace
      if (apps.length === 1) {
        const onlyApp = apps[0];
        navigateAndSync(onlyApp, HUB_APP_MAP[onlyApp].defaultTab, null, true);
        hasInitializedWorkspaceRef.current = true;
        setHasInitializedWorkspace(true);
        return;
      }

      // 3. Respect user's saved defaultLandingWorkspace preference if entitled
      const localPref =
        preferredWorkspace ||
        (readLocalGlobalUiPrefs(user.id)?.defaultLandingWorkspace as InAssetWorkspace | undefined);
      if (localPref && localPref !== 'hub' && apps.includes(localPref)) {
        navigateAndSync(localPref, HUB_APP_MAP[localPref].defaultTab, null, true);
        hasInitializedWorkspaceRef.current = true;
        setHasInitializedWorkspace(true);
        return;
      }

      // 4. Default for multi-app users: InAsset Hub
      const fallbackTab = apps[0] ? HUB_APP_MAP[apps[0]].defaultTab : 'dashboard';
      navigateAndSync('hub', fallbackTab, null, true);
      hasInitializedWorkspaceRef.current = true;
      setHasInitializedWorkspace(true);
    },
    [navigateAndSync, activeEdition]
  );

  const handleOpenApp = (appId: InAssetAppId, targetTab?: string) => {
    if (!allowedApps.includes(appId)) return;
    navigateAndSync(appId, targetTab || HUB_APP_MAP[appId].defaultTab, null);
  };

  const handleSelectWorkspace = (workspace: InAssetWorkspace) => {
    if (workspace === 'hub') {
      if (allowedApps.length > 1) {
        navigateAndSync('hub', currentTab, null);
      } else if (allowedApps[0]) {
        handleOpenApp(allowedApps[0]);
      }
      return;
    }
    handleOpenApp(workspace);
  };

  const handleNavigateTab = (tab: string) => {
    if (tab === 'asset-detail') {
      setCurrentTab('asset-detail');
      return;
    }
    const fallbackApp: InAssetAppId =
      activeWorkspace === 'hub' ? allowedApps[0] || 'operations' : activeWorkspace;
    const resolvedApp = resolveAppForTab(tab, fallbackApp);

    let normalizedTab = tab;
    if (tab === 'financial-centre' || tab === 'finance-dashboard') normalizedTab = 'fin-overview';
    if (tab === 'closes') normalizedTab = 'fin-close';

    if (allowedApps.includes(resolvedApp)) {
      navigateAndSync(resolvedApp, normalizedTab, null);
    }
  };

  const syncUserPreferences = useCallback(
    async (
      userId?: number | null,
      signal?: AbortSignal
    ): Promise<Partial<UserPreferencesData>> => {
      const local = readLocalGlobalUiPrefs(userId);
      if (typeof local.sidebarCollapsed === 'boolean') setIsSidebarCollapsed(local.sidebarCollapsed);
      if (local.gridDensity === 'compact' || local.gridDensity === 'comfortable') {
        setGridDensity(local.gridDensity);
      }

      try {
        const res = await fetchJson<{ preferences?: Record<string, any> }>('/api/user/preferences', {
          signal,
          timeoutMs: 8_000,
          skipCompanyHeader: true,
        });
        if (signal?.aborted) return local;
        const serverGlobalUi = res?.preferences?.global_ui;
        if (serverGlobalUi && typeof serverGlobalUi === 'object') {
          const merged = { ...local, ...serverGlobalUi };
          writeLocalGlobalUiPrefs(merged, userId);
          if (typeof merged.sidebarCollapsed === 'boolean') {
            setIsSidebarCollapsed(merged.sidebarCollapsed);
          }
          if (merged.gridDensity === 'compact' || merged.gridDensity === 'comfortable') {
            setGridDensity(merged.gridDensity);
          }
          return merged;
        }
      } catch (err) {
        if (!signal?.aborted) {
          console.warn('Could not load user preferences from server', err);
        }
      }
      return local;
    },
    []
  );

  const handleToggleTheme = () => {
    void setMode(resolvedMode === 'dark' ? 'light' : 'dark');
  };

  const handleRegisterFromCatalog = (catalogItem: AssetCatalogItem) => {
    setCatalogPreset(catalogItem);
    setIsRegisterModalOpen(true);
  };

  // 1. Atomic, race-safe session verification & master data hydration
  const loadMasterData = useCallback(
    async (existingUser?: User | null, forceWorkspaceReset = false) => {
      const seq = ++authInitSeqRef.current;
      authAbortRef.current?.abort();
      const controller = new AbortController();
      authAbortRef.current = controller;
      const { signal } = controller;

      setStartupError(null);

      try {
        // 0. Inspect installation lifecycle & readiness state before querying business APIs
        if (!existingUser) {
          try {
            const statusRes = await fetchJson<ProvisioningStatusDto>('/api/provisioning/status', {
              signal,
              timeoutMs: 8_000,
              retryOnTransient: 1,
              skipCompanyHeader: true,
            });
            if (signal.aborted || seq !== authInitSeqRef.current) return;
            setProvisioningStatus(statusRes);
            if (statusRes && !statusRes.businessApiReady) {
              clearSessionAuth();
              selectedCompanyIdRef.current = null;
              hasInitializedWorkspaceRef.current = false;
              setSelectedCompanyId(null);
              setCurrentUser(null);
              setMasterDataReady(false);
              setHasInitializedWorkspace(false);
              return;
            }
          } catch (provErr) {
            if (signal.aborted || seq !== authInitSeqRef.current) return;
            // Non-404 network/timeout errors are handled cleanly below by /api/auth/me probe
            console.warn('Provisioning status check warning', provErr);
          }
        }

        let resolvedUser: User | null = existingUser ?? null;

        if (!resolvedUser) {
          let authData: {
            authenticated: boolean;
            user: User | null;
            branding?: { id?: number; name?: string; code?: string; logo_url?: string | null } | null;
            edition?: EditionProfile | null;
          } | null = null;

          try {
            authData = await fetchJson<{
              authenticated: boolean;
              user: User | null;
              branding?: { id?: number; name?: string; code?: string; logo_url?: string | null } | null;
              edition?: EditionProfile | null;
            }>('/api/auth/me', {
              signal,
              timeoutMs: 10_000,
              retryOnTransient: 2,
              skipCompanyHeader: true,
            });
          } catch (err) {
            if (signal.aborted || seq !== authInitSeqRef.current) return;
            if (err instanceof ApiRequestError && (err.isNetworkError || err.isTimeout || err.status >= 500)) {
              setStartupError(
                err.isTimeout
                  ? 'Connection to the AssetPlus server timed out while verifying your session.'
                  : 'Unable to reach the AssetPlus server. Please wait a moment and retry.'
              );
              return;
            }
            console.warn('Auth check error', err);
          }

          if (signal.aborted || seq !== authInitSeqRef.current) return;

          if (authData && 'branding' in authData) {
            setAuthBranding(authData.branding ?? null);
          }
          if (authData?.edition?.id) {
            setActiveEdition(getEditionProfile(authData.edition.id));
          }

          resolvedUser = authData && authData.authenticated && authData.user ? authData.user : null;
        }

        if (signal.aborted || seq !== authInitSeqRef.current) return;

        if (!resolvedUser) {
          clearSessionAuth();
          selectedCompanyIdRef.current = null;
          hasInitializedWorkspaceRef.current = false;
          setSelectedCompanyId(null);
          setCurrentUser(null);
          setAvailableUsers([]);
          setCompanies([]);
          setSites([]);
          setDepartments([]);
          setEmployees([]);
          setVendors([]);
          setCategories([]);
          setClasses([]);
          setAssets([]);
          setSummaryData(null);
          setMasterDataReady(false);
          setHasInitializedWorkspace(false);
          return;
        }

        // Persist user snapshot safely before hydrating scoped master data
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem('inasset_user', JSON.stringify(resolvedUser));
          } catch {
            // Ignore storage errors in restricted frames
          }
        }

        // Resolve a safe initial company scope header BEFORE firing master data requests
        const isGlobal = isGlobalAdminUser(resolvedUser);
        const currentSelected = selectedCompanyIdRef.current;
        const authorizedFromToken = resolvedUser.authzSummary?.authorizedCompanyIds || [];
        const preFetchCompanyId: number | null = isGlobal
          ? currentSelected
          : currentSelected && authorizedFromToken.includes(currentSelected)
          ? currentSelected
          : resolvedUser.company_id || authorizedFromToken[0] || null;
        setActiveCompanyHeader(preFetchCompanyId);

        const masterFailures: string[] = [];
        const safeMasterFetch = <T,>(label: string, promise: Promise<T>, fallback: T): Promise<T> =>
          promise.catch((err) => {
            if (!signal.aborted && !(err instanceof ApiRequestError && err.status === 403)) {
              masterFailures.push(label);
            }
            return fallback;
          });

        const [compData, siteData, deptData, empData, vendData, catData, clsData, mergedPrefs] =
          await Promise.all([
            // Always omit X-AssetPlus-Company-Id when discovering all authorized companies
            safeMasterFetch(
              'companies',
              fetchJson<Company[]>('/api/master/companies', {
                signal,
                timeoutMs: 12_000,
                skipCompanyHeader: true,
              }),
              []
            ),
            safeMasterFetch('sites', fetchJson<Site[]>('/api/master/sites', { signal, timeoutMs: 12_000 }), []),
            safeMasterFetch('departments', fetchJson<Department[]>('/api/master/departments', { signal, timeoutMs: 12_000 }), []),
            safeMasterFetch('employees', fetchJson<Employee[]>('/api/master/employees', { signal, timeoutMs: 12_000 }), []),
            safeMasterFetch('vendors', fetchJson<Vendor[]>('/api/master/vendors', { signal, timeoutMs: 12_000 }), []),
            safeMasterFetch('categories', fetchJson<AssetCategory[]>('/api/master/categories', { signal, timeoutMs: 12_000 }), []),
            safeMasterFetch('classes', fetchJson<AssetClass[]>('/api/master/classes', { signal, timeoutMs: 12_000 }), []),
            syncUserPreferences(resolvedUser.id, signal),
          ]);

        if (signal.aborted || seq !== authInitSeqRef.current) return;

        if (masterFailures.length > 0) {
          setWorkspaceLoadError(
            `Unable to load some master data (${masterFailures.join(', ')}). Displayed lists may be incomplete until refreshed.`
          );
        } else {
          setWorkspaceLoadError(null);
        }

        const authorizedCompanies = Array.isArray(compData) ? compData : [];
        let finalCompanyId: number | null = null;
        if (isGlobal) {
          if (currentSelected && authorizedCompanies.some((c) => c.id === currentSelected)) {
            finalCompanyId = currentSelected;
          } else if (authorizedCompanies.length === 1) {
            finalCompanyId = authorizedCompanies[0].id;
          } else {
            finalCompanyId = null;
          }
        } else if (authorizedCompanies.length > 0) {
          const validCurrent =
            currentSelected && authorizedCompanies.some((c) => c.id === currentSelected)
              ? currentSelected
              : null;
          const validPreferred =
            resolvedUser.company_id &&
            authorizedCompanies.some((c) => c.id === resolvedUser.company_id)
              ? resolvedUser.company_id
              : null;
          finalCompanyId = validCurrent ?? validPreferred ?? authorizedCompanies[0].id;
        } else {
          finalCompanyId = resolvedUser.company_id ?? null;
        }

        // Synchronize header & ref before committing state so the asset-load effect fires once with valid scope
        selectedCompanyIdRef.current = finalCompanyId;
        setActiveCompanyHeader(finalCompanyId);

        setCompanies(authorizedCompanies);
        setSites(Array.isArray(siteData) ? siteData : []);
        setDepartments(Array.isArray(deptData) ? deptData : []);
        setEmployees(Array.isArray(empData) ? empData : []);
        setVendors(Array.isArray(vendData) ? vendData : []);
        setCategories(Array.isArray(catData) ? catData : []);
        setClasses(Array.isArray(clsData) ? clsData : []);
        setSelectedCompanyId(finalCompanyId);
        setCurrentUser(resolvedUser);
        setMasterDataReady(true);

        if (forceWorkspaceReset || !hasInitializedWorkspaceRef.current) {
          routeInitialWorkspace(resolvedUser, mergedPrefs?.defaultLandingWorkspace);
        }
      } catch (err) {
        if (!signal.aborted && seq === authInitSeqRef.current) {
          console.error('Master data initialization failed', err);
        }
      } finally {
        if (seq === authInitSeqRef.current) {
          setAuthChecking(false);
        }
      }
    },
    [routeInitialWorkspace, syncUserPreferences]
  );

  // 2. Load Assets and Financial Summaries based on active filters (abortable & sequence-guarded)
  const loadAssetData = useCallback(async () => {
    if (!currentUser || !masterDataReady) return;

    const seq = ++assetLoadSeqRef.current;
    assetAbortRef.current?.abort();
    const controller = new AbortController();
    assetAbortRef.current = controller;
    const { signal } = controller;

    try {
      setLoading(true);
      const companyParam = selectedCompanyId ? `&company_id=${selectedCompanyId}` : '';
      const canReadAssets =
        hasPermission(currentUser, 'assets.read', selectedCompanyId) ||
        hasPermission(currentUser, 'assets.self.read', selectedCompanyId);
      const canReadSummary =
        hasPermission(currentUser, 'financial.depreciation.read', selectedCompanyId) ||
        hasPermission(currentUser, 'assets.read', selectedCompanyId);
      const canReadCloses = hasPermission(currentUser, 'financial.close.read', selectedCompanyId);

      const assetFailures: string[] = [];
      const safeAssetFetch = <T,>(label: string, promise: Promise<T>, fallback: T): Promise<T> =>
        promise.catch((err) => {
          if (!signal.aborted && !(err instanceof ApiRequestError && err.status === 403)) {
            assetFailures.push(label);
          }
          return fallback;
        });

      const [assetRes, summaryRes, closeRes] = await Promise.all([
        canReadAssets
          ? safeAssetFetch(
              'asset register',
              fetchJson<{ assets: Asset[] }>(`/api/assets?as_of_date=${asOfDate}${companyParam}`, {
                signal,
                timeoutMs: 15_000,
              }),
              { assets: [] }
            )
          : Promise.resolve({ assets: [] }),
        canReadSummary
          ? safeAssetFetch(
              'valuation summary',
              fetchJson<any>(`/api/financials/depreciation-summary?as_of_date=${asOfDate}${companyParam}`, {
                signal,
                timeoutMs: 15_000,
              }),
              null
            )
          : Promise.resolve(null),
        canReadCloses
          ? safeAssetFetch(
              'period closes',
              fetchJson<any[]>('/api/closes', { signal, timeoutMs: 15_000 }),
              []
            )
          : Promise.resolve([]),
      ]);

      if (signal.aborted || seq !== assetLoadSeqRef.current) return;

      if (assetFailures.length > 0) {
        setWorkspaceLoadError(
          `Failed to refresh ${assetFailures.join(', ')}. Please verify server connectivity and retry.`
        );
      } else {
        setWorkspaceLoadError(null);
      }

      setAssets(Array.isArray(assetRes?.assets) ? assetRes.assets : []);
      setSummaryData(summaryRes ?? null);

      const activeCloses = (Array.isArray(closeRes) ? closeRes : []).filter(
        (c) => c.status === 'DRAFT' || c.status === 'SUBMITTED'
      ).length;
      setPendingCloseCount(activeCloses);
    } catch (err) {
      if (!signal.aborted && seq === assetLoadSeqRef.current) {
        console.error('Failed to load asset data', err);
        setWorkspaceLoadError('Unable to load workspace asset data. Please retry.');
      }
    } finally {
      if (seq === assetLoadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [currentUser, masterDataReady, selectedCompanyId, asOfDate]);

  useEffect(() => {
    void loadMasterData();
    return () => {
      authAbortRef.current?.abort();
      assetAbortRef.current?.abort();
    };
  }, [loadMasterData]);

  useEffect(() => {
    selectedCompanyIdRef.current = selectedCompanyId;
    setActiveCompanyHeader(selectedCompanyId);
  }, [selectedCompanyId]);

  // Synchronize centralized Enterprise Theme Provider with active user & company (strict isolation)
  useEffect(() => {
    if (authChecking) return;
    if (provisioningStatus && !provisioningStatus.businessApiReady) return;
    if (currentUser && masterDataReady) {
      void syncForSession(currentUser.id, selectedCompanyId);
    } else if (!currentUser) {
      void syncPublicDefaults();
    }
  }, [
    authChecking,
    provisioningStatus,
    currentUser,
    masterDataReady,
    selectedCompanyId,
    syncForSession,
    syncPublicDefaults,
  ]);

  useEffect(() => {
    if (currentUser && masterDataReady) {
      void loadAssetData();
    }
  }, [currentUser, masterDataReady, loadAssetData, assetRefreshTrigger]);

  const handleLoginSuccess = useCallback(
    async (user: User) => {
      // Cancel any in-flight initial session probe so it can never overwrite the new login
      setAuthChecking(true);
      setMasterDataReady(false);
      hasInitializedWorkspaceRef.current = false;
      setHasInitializedWorkspace(false);
      await loadMasterData(user, true);
    },
    [loadMasterData]
  );

  const handleLogout = useCallback(async () => {
    // Immediately invalidate all in-flight init & data requests before signing out
    authInitSeqRef.current++;
    assetLoadSeqRef.current++;
    authAbortRef.current?.abort();
    assetAbortRef.current?.abort();

    let providerLogoutUrl: string | null = null;
    try {
      const logoutRes = await fetchJson<{ success?: boolean; providerLogoutUrl?: string | null }>(
        '/api/auth/logout',
        { method: 'POST', timeoutMs: 5_000, skipCompanyHeader: true }
      );
      if (
        typeof logoutRes?.providerLogoutUrl === 'string' &&
        /^https:\/\//i.test(logoutRes.providerLogoutUrl)
      ) {
        providerLogoutUrl = logoutRes.providerLogoutUrl;
      }
    } catch (err) {
      console.error('Logout error', err);
    }
    clearSessionAuth();
    selectedCompanyIdRef.current = null;
    hasInitializedWorkspaceRef.current = false;
    setSelectedCompanyId(null);
    setCurrentUser(null);
    setMasterDataReady(false);
    setStartupError(null);
    setAssets([]);
    setSummaryData(null);
    setCompanies([]);
    setSelectedAssetId(null);
    setActiveWorkspace('hub');
    setCurrentTab('dashboard');
    setHasInitializedWorkspace(false);
    if (typeof window !== 'undefined' && window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    void syncForSession(null).then(() => syncPublicDefaults());
    if (providerLogoutUrl && typeof window !== 'undefined' && window.self === window.top) {
      window.location.assign(providerLogoutUrl);
    }
  }, [syncForSession, syncPublicDefaults]);

  const handleSelectAsset = (assetId: number) => {
    let targetApp: InAssetAppId;
    if (activeWorkspace === 'hub') {
      targetApp = allowedApps.includes('operations') ? 'operations' : allowedApps[0] || 'operations';
      setReturnTabAfterDetail(targetApp === 'finance' ? 'fin-register' : 'assets');
    } else {
      targetApp = activeWorkspace;
      if (currentTab !== 'asset-detail') {
        setReturnTabAfterDetail(currentTab);
      }
    }
    navigateAndSync(targetApp, 'asset-detail', assetId);
  };

  const [badgeSummary, setBadgeSummary] = useState<{
    activeTotal: number;
    criticalCount: number;
    warningCount: number;
  } | null>(null);

  useEffect(() => {
    if (!currentUser || !masterDataReady) {
      setBadgeSummary(null);
      return;
    }
    if (!hasPermission(currentUser, 'alerts.read', selectedCompanyId)) {
      setBadgeSummary(null);
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
    if (asOfDate) params.set('as_of_date', asOfDate);
    fetchJson<{ activeTotal: number; criticalCount: number; warningCount: number }>(
      `/api/alerts/badge-summary?${params.toString()}`,
      { signal: controller.signal, timeoutMs: 10_000 }
    )
      .then((res) => {
        if (!controller.signal.aborted && res && typeof res.criticalCount === 'number') {
          setBadgeSummary({
            activeTotal: res.activeTotal || 0,
            criticalCount: res.criticalCount || 0,
            warningCount: res.warningCount || 0,
          });
        }
      })
      .catch(() => {
        // Fallback to local policy computation if offline
      });
    return () => {
      controller.abort();
    };
  }, [currentUser, masterDataReady, selectedCompanyId, asOfDate, assetRefreshTrigger]);

  const fallbackCounts = useMemo(() => {
    let critical = 0;
    let expiring = 0;
    for (const a of assets) {
      if (a.status === 'DISPOSED') continue;
      const lc = evaluateAssetLifecycle(a, asOfDate);
      if (lc.lifecycleStatus === 'EOL_OVERDUE') critical++;
      const hasMasterContract = Boolean((a as any).contract_id);
      if (!hasMasterContract && typeof a.amcDaysRemaining === 'number') {
        if (a.amcDaysRemaining <= 0) critical++;
        else if (a.amcDaysRemaining <= 30) expiring++;
      }
      if (typeof a.warrantyDaysRemaining === 'number' && a.warrantyDaysRemaining >= 0 && a.warrantyDaysRemaining <= 30) {
        expiring++;
      }
    }
    return { critical, expiring };
  }, [assets, asOfDate]);

  const criticalAlertsCount = badgeSummary ? badgeSummary.criticalCount : fallbackCounts.critical;
  const expiringCount = badgeSummary ? badgeSummary.warningCount : fallbackCounts.expiring;

  const scopedAssets = useMemo(() => {
    if (!selectedSiteId) return assets;
    return assets.filter((a) => a.site_id === selectedSiteId);
  }, [assets, selectedSiteId]);

  const selectedAssetRecord = useMemo(
    () => (selectedAssetId ? assets.find((a) => a.id === selectedAssetId) || null : null),
    [assets, selectedAssetId]
  );

  const breadcrumbItems = useMemo(() => {
    const assetLabel = selectedAssetRecord
      ? `${selectedAssetRecord.asset_number} — ${selectedAssetRecord.name}`
      : selectedAssetId
      ? `Asset #${selectedAssetId}`
      : null;
    return resolveBreadcrumbTrail(activeWorkspace, currentTab, allowedApps, assetLabel).map((node) => ({
      label: node.label,
      onClick:
        node.workspace === 'hub'
          ? () => handleSelectWorkspace('hub')
          : node.workspace && node.tab
          ? () => handleOpenApp(node.workspace as InAssetAppId, node.tab)
          : undefined,
    }));
  }, [activeWorkspace, currentTab, allowedApps, selectedAssetRecord, selectedAssetId, handleSelectWorkspace, handleOpenApp]);

  const breadcrumbContextLabel = useMemo(() => {
    const comp = companies.find((c) => c.id === selectedCompanyId);
    const site = sites.find((s) => s.id === selectedSiteId);
    const parts = [
      comp ? `${comp.code}` : companies.length > 0 ? `All Companies (${companies.length})` : null,
      site ? site.name : null,
      `As of ${asOfDate}`,
    ].filter(Boolean);
    return parts.join(' · ');
  }, [companies, sites, selectedCompanyId, selectedSiteId, asOfDate]);

  if (authChecking) {
    return (
      <div className="h-screen w-screen ap-canvas flex flex-col items-center justify-center font-sans">
        <AssetPlusLogoMark size={36} className="mb-3" />
        <div className="flex items-center gap-2 text-sm font-semibold ap-text">
          <Clock className="w-4 h-4 animate-spin" style={{ color: 'var(--ap-primary)' }} />
          <span>Initializing AssetPlus Enterprise...</span>
        </div>
        <div className="text-xs ap-text-muted mt-1">
          Verifying installation readiness, session and permissions
        </div>
      </div>
    );
  }

  if (provisioningStatus && !provisioningStatus.businessApiReady) {
    const preferRecovery =
      provisioningViewMode === 'recovery' ||
      (provisioningViewMode === 'auto' &&
        (Boolean(provisioningStatus.interruptedRestorePending) ||
          (provisioningStatus.recoveryAuthorizationAllowed &&
            !provisioningStatus.setupAuthorizationAllowed)));

    return (
      <Suspense fallback={<WorkspaceLoader label="Loading Enterprise Provisioning Console..." />}>
        {preferRecovery ? (
          <EnterpriseRecoveryConsole
            status={provisioningStatus}
            onRecovered={() => {
              setProvisioningViewMode('auto');
              setAuthChecking(true);
              void loadMasterData();
            }}
            onOpenSetupWizard={
              provisioningStatus.setupAuthorizationAllowed
                ? () => setProvisioningViewMode('setup')
                : undefined
            }
          />
        ) : (
          <EnterpriseInstallationWizard
            status={provisioningStatus}
            onProvisioningComplete={() => {
              setProvisioningViewMode('auto');
              setAuthChecking(true);
              void loadMasterData();
            }}
            onSwitchToRecovery={
              provisioningStatus.recoveryAuthorizationAllowed
                ? () => setProvisioningViewMode('recovery')
                : undefined
            }
          />
        )}
        <FeedbackHost />
      </Suspense>
    );
  }

  if (startupError && !currentUser) {
    return (
      <div className="h-screen w-screen ap-canvas flex flex-col items-center justify-center p-6 font-sans">
        <div className="max-w-md w-full rounded-lg ap-surface border p-6 text-center shadow-lg">
          <AlertCircle
            className="w-9 h-9 mx-auto mb-3"
            style={{ color: 'var(--ap-warning)' }}
          />
          <h1 className="text-base font-bold ap-text">Unable to Initialize Session</h1>
          <p className="text-xs ap-text-muted mt-2 leading-relaxed">{startupError}</p>
          <button
            type="button"
            onClick={() => {
              setAuthChecking(true);
              void loadMasterData();
            }}
            className="mt-5 inline-flex items-center gap-2 px-4 py-2 rounded-md ap-btn-primary text-xs font-semibold transition cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry Connection</span>
          </button>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    const defaultLogo =
      authBranding?.logo_url ||
      companies.find((c) => c.logo_url)?.logo_url ||
      companies[0]?.logo_url ||
      '/assetplus-logo-light.png';
    return (
      <LoginView
        onLoginSuccess={handleLoginSuccess}
        logoUrl={defaultLogo}
        initialBranding={authBranding}
      />
    );
  }

  if (
    currentUser.must_change_password &&
    String(currentUser.auth_provider || 'LOCAL').toUpperCase() === 'LOCAL'
  ) {
    return (
      <ChangePasswordModal
        isOpen
        required
        username={currentUser.username}
        authProvider={currentUser.auth_provider}
        onSuccess={() => {
          setCurrentUser((prev) => (prev ? { ...prev, must_change_password: false } : prev));
        }}
        onLogout={() => void handleLogout()}
      />
    );
  }

  return (
    <AppWorkspaceProvider
      value={{
        currentUser,
        edition: activeEdition,
        selectedCompanyId,
        selectedSiteId,
        asOfDate,
      }}
    >
    <div className="ap-app-shell w-full ap-canvas flex flex-col font-sans antialiased selection:bg-[var(--ap-primary)] selection:text-white transition-colors duration-150">
      {/* Standardized Global Enterprise Header */}
      <Header
        currentUser={currentUser}
        availableUsers={availableUsers}
        companies={companies}
        sites={sites}
        selectedCompanyId={selectedCompanyId}
        selectedSiteId={selectedSiteId}
        onSelectCompany={(id) => {
          setSelectedCompanyId(id || null);
          setSelectedSiteId(null);
        }}
        onSelectSite={setSelectedSiteId}
        asOfDate={asOfDate}
        onAsOfDateChange={setAsOfDate}
        expiringCount={expiringCount}
        criticalAlertsCount={criticalAlertsCount}
        onAlertsClick={() => {
          if (allowedApps.includes('operations')) {
            handleOpenApp('operations', 'action-centre');
          }
        }}
        theme={resolvedMode}
        onToggleTheme={handleToggleTheme}
        onLogout={handleLogout}
        onToggleSidebar={() => setIsMobileSidebarOpen((prev) => !prev)}
        isMobileSidebarOpen={isMobileSidebarOpen}
        onOpenPreferences={() => setIsPreferencesOpen(true)}
        onOpenSecurity={
          allowedApps.includes('admin')
            ? () => handleOpenApp('admin', 'admin-security')
            : undefined
        }
        onOpenSelfService={
          allowedApps.includes('portal')
            ? () => handleOpenApp('portal', 'my-verification')
            : undefined
        }
        activeWorkspace={activeWorkspace}
        allowedApps={allowedApps}
        onSelectWorkspace={handleSelectWorkspace}
        onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
        edition={activeEdition}
      />

      <div className="flex flex-1 min-h-0 overflow-hidden relative">
        {/* Consolidated 5-Section Role-Aware Navigation Sidebar */}
        <Sidebar
          activeWorkspace={activeWorkspace}
          allowedApps={allowedApps}
          currentTab={currentTab}
          onSelectTab={(tab) => {
            if (activeWorkspace !== 'hub') {
              navigateAndSync(activeWorkspace, tab, null);
            }
          }}
          onOpenHub={() => handleSelectWorkspace('hub')}
          onOpenApp={handleOpenApp}
          onOpenRegisterModal={() => setIsRegisterModalOpen(true)}
          assetCount={scopedAssets.length}
          itamAssetCount={scopedAssets.filter((a) => (a.asset_domain || 'ITAM') === 'ITAM').length}
          eamAssetCount={scopedAssets.filter((a) => a.asset_domain === 'EAM').length}
          pendingCloseCount={pendingCloseCount}
          criticalAlertsCount={criticalAlertsCount}
          userRole={currentUser?.role_code}
          currentUser={currentUser}
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
          isMobileOpen={isMobileSidebarOpen}
          onCloseMobile={() => setIsMobileSidebarOpen(false)}
          edition={activeEdition}
        />

        {/* Workspace Column: Contextual Breadcrumbs + Main Content Viewport */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden" inert={isMobileSidebarOpen}>
          <EnterpriseBreadcrumbBar
            items={breadcrumbItems}
            contextLabel={breadcrumbContextLabel}
          />
          <PageContainer routeKey={`${activeWorkspace}:${currentTab}:${selectedAssetId ?? ''}`}>
          {workspaceLoadError && (
            <div
              role="alert"
              className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/80 dark:border-amber-700/70 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200 shadow-2xs"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="truncate">{workspaceLoadError}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceLoadError(null);
                    void loadMasterData(currentUser, false).then(() => loadAssetData());
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Retry</span>
                </button>
                <button
                  type="button"
                  onClick={() => setWorkspaceLoadError(null)}
                  className="rounded-lg border border-amber-300 dark:border-amber-700 px-2 py-1 text-[11px] font-medium hover:bg-amber-100/70 dark:hover:bg-amber-900/40 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}
          {loading && !assets.length && activeWorkspace !== 'hub' ? (
            <WorkspaceLoader label="Loading AssetPlus Workspace..." reserveContentSpace />
          ) : (
            <ErrorBoundary
              scope="workspace"
              resetKey={`${activeWorkspace}:${currentTab}:${selectedAssetId ?? ''}:${selectedCompanyId ?? 'all'}`}
            >
            <Suspense fallback={<WorkspaceLoader label="Loading workspace..." reserveContentSpace />}>
              {activeWorkspace === 'hub' && (
                <InAssetHubView
                  currentUser={currentUser}
                  allowedApps={allowedApps}
                  assets={scopedAssets}
                  companyAssets={assets}
                  summaryData={summaryData}
                  companies={companies}
                  selectedCompanyId={selectedCompanyId}
                  sites={sites}
                  selectedSiteId={selectedSiteId}
                  employees={employees}
                  categories={categories}
                  onSelectSite={setSelectedSiteId}
                  asOfDate={asOfDate}
                  criticalAlertsCount={criticalAlertsCount}
                  pendingCloseCount={pendingCloseCount}
                  expiringCount={expiringCount}
                  onOpenApp={handleOpenApp}
                  onSelectAsset={handleSelectAsset}
                  onOpenRegisterModal={() => setIsRegisterModalOpen(true)}
                  onRefreshWorkspace={async () => {
                    setAssetRefreshTrigger((v) => v + 1);
                    await loadMasterData();
                  }}
                />
              )}

              {activeWorkspace !== 'hub' && currentTab === 'asset-detail' && selectedAssetId && (
                <AssetDetailView
                  assetId={selectedAssetId}
                  currentUser={currentUser}
                  onBack={() => {
                    const fallback =
                      activeWorkspace === 'finance'
                        ? 'fin-register'
                        : activeWorkspace === 'itam'
                        ? 'itam-hardware'
                        : activeWorkspace === 'eam'
                        ? 'eam-hierarchy'
                        : 'assets';
                    navigateAndSync(activeWorkspace, returnTabAfterDetail || fallback, null);
                  }}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onOpenEditModal={(asset) => setActiveEditAsset(asset)}
                  onOpenAmcRenewalModal={(asset) => setActiveAmcAsset(asset)}
                  onOpenQrModal={(asset) => setActiveQrAsset(asset)}
                  onOpenPrintModal={(asset) => setActivePrintAsset(asset)}
                  onOpenDisposalModal={(asset) => {
                    setActiveDisposalAsset(asset);
                    setIsDisposalModalOpen(true);
                  }}
                  asOfDate={asOfDate}
                  refreshTrigger={assetRefreshTrigger}
                />
              )}

              {activeWorkspace === 'itam' && currentTab !== 'asset-detail' && (
                <ItamWorkspace
                  currentTab={currentTab}
                  currentUser={currentUser}
                  assets={scopedAssets}
                  companies={companies}
                  classes={classes}
                  selectedCompanyId={selectedCompanyId}
                  asOfDate={asOfDate}
                  sites={sites}
                  departments={departments}
                  employees={employees}
                  vendors={vendors}
                  categories={categories}
                  assetRefreshTrigger={assetRefreshTrigger}
                  onNavigateTab={handleNavigateTab}
                  onOpenApp={handleOpenApp}
                  onSelectAsset={handleSelectAsset}
                  onOpenRegisterModal={() => setIsRegisterModalOpen(true)}
                  onRegisterFromCatalog={handleRegisterFromCatalog}
                  onOpenEditModal={(asset) => setActiveEditAsset(asset)}
                  onOpenAmcRenewalModal={(asset) => setActiveAmcAsset(asset)}
                  onOpenBulkImportModal={() => setIsBulkImportModalOpen(true)}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onOpenQrModal={(asset) => setActiveQrAsset(asset)}
                  onOpenPrintModal={(asset) => setActivePrintAsset(asset)}
                  onOpenDisposalModal={(asset) => {
                    setActiveDisposalAsset(asset || null);
                    setIsDisposalModalOpen(true);
                  }}
                  onRefreshAssets={() => setAssetRefreshTrigger((prev) => prev + 1)}
                />
              )}

              {activeWorkspace === 'eam' && currentTab !== 'asset-detail' && (
                <EamWorkspace
                  currentTab={currentTab}
                  currentUser={currentUser}
                  assets={scopedAssets}
                  companies={companies}
                  classes={classes}
                  selectedCompanyId={selectedCompanyId}
                  asOfDate={asOfDate}
                  sites={sites}
                  departments={departments}
                  employees={employees}
                  vendors={vendors}
                  categories={categories}
                  assetRefreshTrigger={assetRefreshTrigger}
                  onNavigateTab={handleNavigateTab}
                  onOpenApp={handleOpenApp}
                  onSelectAsset={handleSelectAsset}
                  onRegisterFromCatalog={handleRegisterFromCatalog}
                  onOpenEditModal={(asset) => setActiveEditAsset(asset)}
                  onOpenAmcRenewalModal={(asset) => setActiveAmcAsset(asset)}
                  onOpenBulkImportModal={() => setIsBulkImportModalOpen(true)}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onOpenQrModal={(asset) => setActiveQrAsset(asset)}
                  onOpenPrintModal={(asset) => setActivePrintAsset(asset)}
                  onOpenDisposalModal={(asset) => {
                    setActiveDisposalAsset(asset || null);
                    setIsDisposalModalOpen(true);
                  }}
                  onRefreshAssets={() => setAssetRefreshTrigger((prev) => prev + 1)}
                />
              )}

              {activeWorkspace === 'operations' && currentTab !== 'asset-detail' && (
                <OperationsWorkspace
                  currentTab={currentTab}
                  currentUser={currentUser}
                  assets={scopedAssets}
                  summaryData={summaryData}
                  companies={companies}
                  sites={sites}
                  departments={departments}
                  employees={employees}
                  vendors={vendors}
                  categories={categories}
                  classes={classes}
                  selectedCompanyId={selectedCompanyId}
                  asOfDate={asOfDate}
                  assetRefreshTrigger={assetRefreshTrigger}
                  onNavigateTab={handleNavigateTab}
                  onOpenApp={handleOpenApp}
                  onSelectAsset={handleSelectAsset}
                  onOpenRegisterModal={() => setIsRegisterModalOpen(true)}
                  onRegisterFromCatalog={handleRegisterFromCatalog}
                  onOpenEditModal={(asset) => setActiveEditAsset(asset)}
                  onOpenAmcRenewalModal={(asset) => setActiveAmcAsset(asset)}
                  onOpenBulkImportModal={() => setIsBulkImportModalOpen(true)}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onOpenQrModal={(asset) => setActiveQrAsset(asset)}
                  onOpenPrintModal={(asset) => setActivePrintAsset(asset)}
                  onOpenDisposalModal={(asset) => {
                    setActiveDisposalAsset(asset || null);
                    setIsDisposalModalOpen(true);
                  }}
                  onRefreshAssets={() => setAssetRefreshTrigger((prev) => prev + 1)}
                  edition={activeEdition}
                />
              )}

              {activeWorkspace === 'finance' && currentTab !== 'asset-detail' && (
                <FinanceWorkspace
                  currentTab={currentTab}
                  currentUser={currentUser}
                  assets={scopedAssets}
                  summaryData={summaryData}
                  companies={companies}
                  categories={categories}
                  sites={sites}
                  departments={departments}
                  selectedCompanyId={selectedCompanyId}
                  asOfDate={asOfDate}
                  assetRefreshTrigger={assetRefreshTrigger}
                  onOpenApp={handleOpenApp}
                  onNavigateTab={handleNavigateTab}
                  edition={activeEdition}
                  onSelectAsset={handleSelectAsset}
                  onRefresh={loadAssetData}
                  onRefreshAssets={() => setAssetRefreshTrigger((prev) => prev + 1)}
                  onOpenRegisterModal={() => setIsRegisterModalOpen(true)}
                  onOpenEditModal={(asset) => setActiveEditAsset(asset)}
                  onOpenAmcRenewalModal={(asset) => setActiveAmcAsset(asset)}
                  onOpenBulkImportModal={() => setIsBulkImportModalOpen(true)}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onOpenQrModal={(asset) => setActiveQrAsset(asset)}
                  onOpenPrintModal={(asset) => setActivePrintAsset(asset)}
                  onOpenDisposalModal={(asset) => {
                    setActiveDisposalAsset(asset || null);
                    setIsDisposalModalOpen(true);
                  }}
                />
              )}

              {activeWorkspace === 'admin' && currentTab !== 'asset-detail' && (
                <AdminWorkspace
                  currentTab={currentTab}
                  currentUser={currentUser}
                  companies={companies}
                  sites={sites}
                  departments={departments}
                  employees={employees}
                  vendors={vendors}
                  categories={categories}
                  classes={classes}
                  selectedCompanyId={selectedCompanyId}
                  asOfDate={asOfDate}
                  onRefreshMasterData={() => loadMasterData(currentUser, false)}
                  onSelectAsset={handleSelectAsset}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onLogout={handleLogout}
                  onNavigateTab={handleNavigateTab}
                  edition={activeEdition}
                />
              )}

              {activeWorkspace === 'portal' && currentTab !== 'asset-detail' && (
                <PortalWorkspace
                  currentTab={currentTab}
                  currentUser={currentUser}
                  employees={employees}
                  companies={companies}
                  categories={categories}
                  sites={sites}
                  selectedCompanyId={selectedCompanyId}
                  asOfDate={asOfDate}
                  assetRefreshTrigger={assetRefreshTrigger}
                  onSelectAsset={handleSelectAsset}
                  onOpenCustodyModal={(asset) => setActiveCustodyAsset(asset)}
                  onNavigateTab={handleNavigateTab}
                />
              )}
            </Suspense>
            </ErrorBoundary>
          )}
          </PageContainer>
        </div>
      </div>

      {/* On-Demand Lazy-Loaded Modals */}
      <Suspense fallback={null}>
        {isCommandPaletteOpen && (
          <CommandPaletteModal
            isOpen={true}
            onClose={() => setIsCommandPaletteOpen(false)}
            allowedApps={allowedApps}
            assets={assets}
            onSelectWorkspace={handleSelectWorkspace}
            onOpenApp={handleOpenApp}
            onSelectAsset={handleSelectAsset}
          />
        )}

        {isRegisterModalOpen && (
          <RegisterAssetModal
            isOpen={true}
            onClose={() => {
              setIsRegisterModalOpen(false);
              setCatalogPreset(null);
            }}
            onSuccess={() => {
              loadAssetData();
              setAssetRefreshTrigger((prev) => prev + 1);
              setCatalogPreset(null);
            }}
            companies={companies}
            sites={sites}
            departments={departments}
            employees={employees}
            vendors={vendors}
            categories={categories}
            classes={classes}
            selectedCompanyId={selectedCompanyId}
            initialCatalogItem={catalogPreset}
            domain={activeWorkspace === 'itam' ? 'ITAM' : activeWorkspace === 'eam' ? 'EAM' : 'ALL'}
          />
        )}

        {isBulkImportModalOpen && (
          <BulkAssetImportModal
            isOpen={true}
            onClose={() => setIsBulkImportModalOpen(false)}
            onSuccess={() => {
              loadAssetData();
              setAssetRefreshTrigger((prev) => prev + 1);
            }}
            companies={companies}
            selectedCompanyId={selectedCompanyId}
            categories={categories}
            sites={sites}
            employees={employees}
            vendors={vendors}
            domain={activeWorkspace === 'itam' ? 'ITAM' : activeWorkspace === 'eam' ? 'EAM' : 'ALL'}
          />
        )}

        {activeCustodyAsset && (
          <CustodyModal
            isOpen={true}
            onClose={() => setActiveCustodyAsset(null)}
            onSuccess={() => {
              loadAssetData();
              setAssetRefreshTrigger((prev) => prev + 1);
            }}
            asset={activeCustodyAsset}
            employees={employees}
          />
        )}

        {activeEditAsset && (
          <AssetFormModal
            isOpen={true}
            mode="edit"
            initialAsset={activeEditAsset}
            onClose={() => setActiveEditAsset(null)}
            onSuccess={() => {
              loadAssetData();
              setAssetRefreshTrigger((prev) => prev + 1);
            }}
            currentUser={currentUser}
            companies={companies}
            sites={sites}
            departments={departments}
            employees={employees}
            vendors={vendors}
            categories={categories}
            classes={classes}
            selectedCompanyId={selectedCompanyId}
            domain={activeWorkspace === 'itam' ? 'ITAM' : activeWorkspace === 'eam' ? 'EAM' : 'ALL'}
          />
        )}

        {activeAmcAsset && (
          <AmcRenewalModal
            isOpen={true}
            onClose={() => setActiveAmcAsset(null)}
            onSuccess={() => {
              loadAssetData();
              setAssetRefreshTrigger((prev) => prev + 1);
            }}
            asset={activeAmcAsset}
            vendors={vendors}
            asOfDate={asOfDate}
          />
        )}

        {activeQrAsset && (
          <QrCodeModal isOpen={true} onClose={() => setActiveQrAsset(null)} asset={activeQrAsset} />
        )}

        {activePrintAsset && (
          <PrintableAssetCardModal
            isOpen={true}
            onClose={() => setActivePrintAsset(null)}
            asset={activePrintAsset}
          />
        )}

        {(isDisposalModalOpen || activeDisposalAsset) && (
          <DisposalModal
            isOpen={true}
            onClose={() => {
              setIsDisposalModalOpen(false);
              setActiveDisposalAsset(null);
            }}
            onSuccess={(disposedAssetId?: number) => {
              const targetId = disposedAssetId || activeDisposalAsset?.id;
              if (targetId) {
                setAssets((prev) =>
                  prev.map((a) =>
                    a.id === targetId
                      ? {
                          ...a,
                          status: 'DISPOSED',
                          assigned_employee_id: null,
                          assigned_employee_name: undefined,
                        }
                      : a
                  )
                );
              }
              loadAssetData();
              setAssetRefreshTrigger((prev) => prev + 1);
              if (currentTab === 'asset-detail' && activeWorkspace !== 'hub') {
                const fallback = activeWorkspace === 'finance' ? 'fin-register' : 'assets';
                navigateAndSync(activeWorkspace, returnTabAfterDetail || fallback, null);
              }
            }}
            asset={activeDisposalAsset}
            availableAssets={
              activeWorkspace === 'itam'
                ? assets.filter((a) => (a.asset_domain || 'ITAM') === 'ITAM')
                : activeWorkspace === 'eam'
                ? assets.filter((a) => a.asset_domain === 'EAM')
                : assets
            }
            domain={activeWorkspace === 'itam' ? 'ITAM' : activeWorkspace === 'eam' ? 'EAM' : 'ALL'}
            currentUser={currentUser}
          />
        )}
      </Suspense>

      {/* User Preferences Drawer */}
      <InAssetPreferencesDrawer
        isOpen={isPreferencesOpen}
        onClose={() => setIsPreferencesOpen(false)}
        currentUser={currentUser}
        currentTheme={resolvedMode}
        onPreferencesChange={(newPrefs: UserPreferencesData) => {
          setIsSidebarCollapsed(newPrefs.sidebarCollapsed);
          setGridDensity(newPrefs.gridDensity);
        }}
      />

      {/* Global In-App Toasts & Confirmation Dialogs */}
      <FeedbackHost />
    </div>
    </AppWorkspaceProvider>
  );
}
