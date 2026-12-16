import React, { useEffect, useMemo, useState } from 'react';
import { Asset, AssetCategory, Company, Employee, InAssetAppId, Site, User } from '../types/inasset.ts';
import { ExecutiveRollupData } from '../types/itamEam.ts';
import { HUB_APP_MAP, sortAppsCanonicalOrder } from '../lib/hubApps.ts';
import { hasPermission } from '../lib/rbacClient.ts';
import { computeEndUserDeviceSummary } from '../../shared/assetDomainPolicy.ts';
import { fetchJson } from '../lib/api.ts';
import { appConfirm, appToast } from '../components/ui/FeedbackProvider.tsx';
import { HubHandoffInbox } from '../components/hub/HubHandoffInbox.tsx';
import { ExecutiveRollupStrip } from '../components/hub/ExecutiveRollupStrip.tsx';
import {
  Boxes,
  Landmark,
  ShieldCheck,
  UserCheck,
  Cpu,
  Factory,
  PlusCircle,
  Calculator,
  LockKeyhole,
  ClipboardCheck,
  Users,
  AlertTriangle,
  Layers,
  ChevronRight,
  Wrench,
  KeyRound,
  Database,
  RotateCcw,
  Sparkles,
  MapPin,
  BellRing,
  Clock,
} from 'lucide-react';

interface DemoStatusSummary {
  enabled: boolean;
  datasetId: string;
  datasetVersion: string;
  runtimeDataClassification: string;
  emptyDevDemoEnvironment: boolean;
  storageDirectoryMode?: string;
  availableBackupFiles?: Array<{ filename: string; sizeBytes: number; modifiedAt: string }>;
}

interface HubActionCentreSnapshot {
  summary?: {
    totalOpenItems: number;
    pendingApprovalsCount: number;
    criticalAlertsCount: number;
    slaBreachedCount: number;
    operationsQueueCount: number;
    complianceQueueCount: number;
  };
  items?: Array<{
    id: string;
    category: string;
    module: string;
    appId: InAssetAppId;
    targetTab: string;
    priority: 'CRITICAL' | 'HIGH' | 'NORMAL';
    title: string;
    subtitle: string;
    dueDate: string | null;
    slaBreached: boolean;
  }>;
}

interface InAssetHubViewProps {
  currentUser: User;
  allowedApps: InAssetAppId[];
  assets: Asset[];
  companyAssets?: Asset[];
  summaryData: any;
  companies: Company[];
  selectedCompanyId: number | null;
  sites?: Site[];
  selectedSiteId?: number | null;
  employees?: Employee[];
  categories?: AssetCategory[];
  onSelectSite?: (siteId: number | null) => void;
  asOfDate: string;
  criticalAlertsCount: number;
  pendingCloseCount: number;
  expiringCount: number;
  onOpenApp: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset?: (assetId: number) => void;
  onOpenRegisterModal: () => void;
  onRefreshWorkspace?: () => void | Promise<void>;
}

const APP_ICONS: Record<InAssetAppId, React.ComponentType<{ className?: string }>> = {
  itam: Cpu,
  eam: Factory,
  operations: Boxes,
  finance: Landmark,
  admin: ShieldCheck,
  portal: UserCheck,
};

interface AppQuickLink {
  label: string;
  tab: string;
}

const APP_MODULE_LINKS: Record<InAssetAppId, AppQuickLink[]> = {
  itam: [
    { label: 'ITAM Dashboard', tab: 'itam-overview' },
    { label: 'IT Asset Register (HAM)', tab: 'itam-hardware' },
    { label: 'Software Licenses (SAM)', tab: 'itam-software' },
    { label: 'IT Lifecycle & Buyback', tab: 'itam-lifecycle' },
    { label: 'IT Hardware Catalog', tab: 'itam-catalog' },
    { label: 'ITAM Reports & Custody', tab: 'itam-reports' },
  ],
  eam: [
    { label: 'EAM Dashboard', tab: 'eam-overview' },
    { label: 'EAM Register & Hierarchy', tab: 'eam-hierarchy' },
    { label: 'PM, Meters & Safety', tab: 'eam-meters' },
    { label: 'MRO Spare Parts', tab: 'eam-spare-parts' },
    { label: 'EAM Lifecycle & Audits', tab: 'eam-lifecycle' },
    { label: 'Equipment Catalog & Reports', tab: 'eam-reports' },
  ],
  operations: [
    { label: 'Operations Dashboard', tab: 'dashboard' },
    { label: 'Unified Base Register', tab: 'assets' },
    { label: 'Cross-Domain Lifecycle', tab: 'lifecycle' },
    { label: 'Unified Asset Catalog', tab: 'catalog' },
    { label: 'Contracts & AMCs', tab: 'platform-shared' },
    { label: 'Budget & Forecast', tab: 'budget-forecast' },
  ],
  finance: [
    { label: 'Finance Dashboard', tab: 'fin-overview' },
    { label: 'Book Schedules (SLM/WDV)', tab: 'fin-schedules' },
    { label: 'Income Tax (Sec 32)', tab: 'fin-tax' },
    { label: 'Reconciliation (Book vs Audit)', tab: 'fin-reconciliation' },
    { label: 'FY Close (Maker-Checker)', tab: 'fin-close' },
    { label: 'Disposal P&L & Buyback', tab: 'fin-disposals' },
  ],
  admin: [
    { label: 'Users & App RBAC', tab: 'admin-users' },
    { label: 'Master Data & Entities', tab: 'master-data' },
    { label: 'Security & Audit Ledger', tab: 'admin-security' },
    { label: 'Directory & SSO (IIS / Entra)', tab: 'admin-sso' },
    { label: 'Database Migration (SQL Server)', tab: 'admin-db-migration' },
    { label: 'Secret Management & Backup', tab: 'admin-secrets' },
  ],
  portal: [
    { label: 'My Physical Verification', tab: 'my-verification' },
    { label: 'My Assigned Assets', tab: 'my-assets' },
  ],
};

function formatCompactINR(val: number): string {
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  if (abs >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `₹${(num / 1e5).toFixed(2)} L`;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(num);
}

/** Module links shown on each app card before "+N more". */
const MODULE_LINKS_COLLAPSED = 3;

export const InAssetHubView: React.FC<InAssetHubViewProps> = ({
  currentUser,
  allowedApps,
  assets,
  companyAssets,
  summaryData,
  companies,
  selectedCompanyId,
  sites = [],
  selectedSiteId = null,
  employees = [],
  categories = [],
  onSelectSite,
  asOfDate,
  criticalAlertsCount,
  pendingCloseCount,
  expiringCount,
  onOpenApp,
  onOpenRegisterModal,
  onRefreshWorkspace,
}) => {
  const [rollupData, setRollupData] = useState<ExecutiveRollupData | null>(null);
  const [expandedModuleApps, setExpandedModuleApps] = useState<Set<string>>(() => new Set());
  const [demoStatus, setDemoStatus] = useState<DemoStatusSummary | null>(null);
  const [seedingDemo, setSeedingDemo] = useState(false);
  const [actionCentreSnap, setActionCentreSnap] = useState<HubActionCentreSnapshot | null>(null);
  const currentCompany = companies.find((c) => c.id === selectedCompanyId);
  const orderedApps = useMemo(() => sortAppsCanonicalOrder(allowedApps), [allowedApps]);

  const isAdminDemoEligible =
    currentUser.role_code === 'Administrator' &&
    allowedApps.includes('admin') &&
    assets.length === 0;

  useEffect(() => {
    if (!isAdminDemoEligible) {
      setDemoStatus(null);
      return;
    }
    let cancelled = false;
    fetchJson<DemoStatusSummary>('/api/admin/demo/status', { skipCompanyHeader: true })
      .then((data) => {
        if (!cancelled) setDemoStatus(data);
      })
      .catch(() => {
        if (!cancelled) setDemoStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdminDemoEligible]);

  useEffect(() => {
    let cancelled = false;
    const canFetchActionCentre =
      orderedApps.some((a) => a !== 'portal') &&
      (hasPermission(currentUser, 'alerts.read') ||
        hasPermission(currentUser, 'assets.read') ||
        hasPermission(currentUser, 'financial.close.read') ||
        hasPermission(currentUser, 'users.read'));

    if (canFetchActionCentre) {
      fetchJson<HubActionCentreSnapshot>('/api/alerts/action-centre?limit=6')
        .then((data) => {
          if (!cancelled) setActionCentreSnap(data);
        })
        .catch(() => {
          if (!cancelled) setActionCentreSnap(null);
        });
    } else {
      setActionCentreSnap(null);
    }

    return () => {
      cancelled = true;
    };
  }, [selectedCompanyId, selectedSiteId, orderedApps, currentUser]);

  const handleGenerateIntevaDemo = async () => {
    if (seedingDemo) return;
    const confirmed = await appConfirm({
      title: 'Generate Inteva India Demo Dataset',
      message:
        'Populate the deterministic Inteva India enterprise dataset (1 legal entity, 3 genuine sites, 200 employees, 1,000 assets, 3 INR financial books, and connected ITAM/EAM workflows)? Existing administrator credentials and encryption keys are preserved.',
      confirmLabel: 'Generate Dataset',
      cancelLabel: 'Cancel',
      variant: 'primary',
    });
    if (!confirmed) return;

    setSeedingDemo(true);
    try {
      const res = await fetchJson<{ message?: string; datasetVersion?: string }>('/api/admin/demo/seed', {
        method: 'POST',
        body: JSON.stringify({}),
        timeoutMs: 90_000,
        skipCompanyHeader: true,
      });
      appToast.success(res.message || 'Inteva India enterprise demonstration dataset generated.');
      setDemoStatus(null);
      if (onRefreshWorkspace) {
        await onRefreshWorkspace();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to generate demonstration dataset.';
      appToast.error(message);
    } finally {
      setSeedingDemo(false);
    }
  };

  const fleetMetrics = useMemo(() => {
    const activeAssets = assets.filter((a) => a.status !== 'DISPOSED');
    const assignedCount = activeAssets.filter((a) => a.status === 'IN_USE').length;
    const inRepairCount = activeAssets.filter((a) => a.status === 'IN_REPAIR').length;
    const inStockCount = activeAssets.filter((a) => a.status === 'IN_STOCK').length;
    const disposedCount = assets.filter((a) => a.status === 'DISPOSED').length;

    const myAssetsList = currentUser.employee_id
      ? activeAssets.filter((a) => a.assigned_employee_id === currentUser.employee_id)
      : [];
    const myAssignedCount = myAssetsList.length;
    const myInRepairCount = myAssetsList.filter((a) => a.status === 'IN_REPAIR').length;

    const grossCost =
      Number(summaryData?.totals?.grossAcquisitionCost ?? summaryData?.totals?.acquisitionValue) ||
      activeAssets.reduce((sum, a) => sum + (Number(a.acquisition_cost) || 0), 0);
    const totalNbv =
      Number(summaryData?.totals?.netBookValue) ||
      activeAssets.reduce((sum, a) => sum + (Number(a.netBookValue ?? a.acquisition_cost) || 0), 0);
    const totalDep =
      Number(summaryData?.totals?.accumulatedDepreciation) ||
      Math.max(0, grossCost - totalNbv);
    const depRatio = grossCost > 0 ? Math.round((totalDep / grossCost) * 100) : 0;

    return {
      activeCount: activeAssets.length,
      assignedCount,
      inRepairCount,
      inStockCount,
      disposedCount,
      myAssignedCount,
      myInRepairCount,
      grossCost,
      totalNbv,
      totalDep,
      depRatio,
    };
  }, [assets, summaryData, currentUser.employee_id]);

  const canCreateAsset =
    allowedApps.includes('operations') &&
    (currentUser.role_code === 'Administrator' || currentUser.role_code === 'AssetManager');

  const getAppLiveMetrics = (appId: InAssetAppId): { label: string; value: string; tone?: string }[] => {
    switch (appId) {
      case 'itam':
        return [
          {
            label: 'IT Fleet',
            value: rollupData ? `${rollupData.totals.itamCount} units` : '...',
          },
          {
            label: 'SAM Seats',
            value: rollupData
              ? `${rollupData.itam.allocatedSeats}/${rollupData.itam.totalSeats}`
              : '...',
            tone: 'text-blue-600 dark:text-blue-400',
          },
          {
            label: 'Reclaimable',
            value: rollupData ? formatCompactINR(rollupData.itam.reclaimableSavings) : '...',
            tone:
              rollupData && rollupData.itam.reclaimableSavings > 0
                ? 'text-emerald-600 dark:text-emerald-400'
                : undefined,
          },
        ];
      case 'eam':
        return [
          {
            label: 'EAM Assets',
            value: rollupData ? `${rollupData.totals.eamCount} units` : '...',
          },
          {
            label: 'Safety Certified',
            value: rollupData
              ? `${rollupData.eam.safetyCertified}/${rollupData.eam.totalAssets}`
              : '...',
            tone: 'text-emerald-600 dark:text-emerald-400',
          },
          {
            label: 'Low-Stock Parts',
            value: rollupData ? String(rollupData.eam.lowStockParts) : '...',
            tone:
              rollupData && rollupData.eam.lowStockParts > 0
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400',
          },
        ];
      case 'operations':
        return [
          { label: 'Active Fleet', value: fleetMetrics.activeCount.toLocaleString('en-IN') },
          { label: 'In Use', value: fleetMetrics.assignedCount.toLocaleString('en-IN') },
          {
            label: 'Workshop',
            value: fleetMetrics.inRepairCount.toLocaleString('en-IN'),
            tone: fleetMetrics.inRepairCount > 0 ? 'text-amber-600 dark:text-amber-400' : undefined,
          },
        ];
      case 'finance':
        return [
          { label: 'Net Book Value', value: formatCompactINR(fleetMetrics.totalNbv), tone: 'text-emerald-600 dark:text-emerald-400' },
          { label: 'Depreciated', value: `${fleetMetrics.depRatio}%` },
          {
            label: 'Open Closes',
            value: String(pendingCloseCount),
            tone: pendingCloseCount > 0 ? 'text-amber-600 dark:text-amber-400' : undefined,
          },
        ];
      case 'admin':
        return [
          { label: 'Legal Entities', value: String(companies.length) },
          { label: 'Your Role', value: currentUser.role_code },
          { label: 'Audit Chain', value: 'Active', tone: 'text-violet-600 dark:text-violet-400' },
        ];
      case 'portal':
        return [
          { label: 'My Assets', value: String(fleetMetrics.myAssignedCount) },
          {
            label: 'In Service',
            value: String(fleetMetrics.myInRepairCount),
            tone: fleetMetrics.myInRepairCount > 0 ? 'text-amber-600 dark:text-amber-400' : undefined,
          },
          { label: 'Scope', value: currentCompany?.code || 'Personal' },
        ];
    }
  };

  const quickActions = [
    allowedApps.includes('itam') && {
      label: 'Software License Reclamation',
      sublabel:
        rollupData && rollupData.itam.reclaimCandidates > 0
          ? `${rollupData.itam.reclaimCandidates} idle seat(s) · Save ${formatCompactINR(rollupData.itam.reclaimableSavings)}`
          : 'Audit SAM pools & employee provisioning',
      icon: KeyRound,
      iconColor: 'text-blue-600 dark:text-blue-400',
      onClick: () => onOpenApp('itam', 'itam-software'),
    },
    allowedApps.includes('eam') && {
      label: 'PM, Meters & Calibration',
      sublabel:
        rollupData && rollupData.eam.pmOverdue + rollupData.eam.safetyOverdue > 0
          ? `${rollupData.eam.pmOverdue + rollupData.eam.safetyOverdue} overdue PM/safety schedule(s)`
          : 'Track meter logs, PM & safety due dates',
      icon: Wrench,
      iconColor: 'text-amber-600 dark:text-amber-400',
      onClick: () => onOpenApp('eam', 'eam-meters'),
    },
    canCreateAsset && {
      label: 'Register New Asset',
      sublabel: 'Add hardware to operational register',
      icon: PlusCircle,
      iconColor: 'text-indigo-600 dark:text-indigo-400',
      onClick: () => {
        onOpenApp('operations', 'assets');
        onOpenRegisterModal();
      },
    },
    allowedApps.includes('operations') && {
      label: 'Action Centre & Alerts',
      sublabel: criticalAlertsCount > 0 ? `${criticalAlertsCount} overdue items need review` : 'Triage alerts, SLAs & approvals',
      icon: AlertTriangle,
      iconColor: criticalAlertsCount > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400',
      onClick: () => onOpenApp('operations', 'action-centre'),
    },
    allowedApps.includes('finance') && {
      label: 'SLM vs WDV Schedules',
      sublabel: 'Compare book depreciation runs',
      icon: Calculator,
      iconColor: 'text-emerald-600 dark:text-emerald-400',
      onClick: () => onOpenApp('finance', 'fin-schedules'),
    },
    allowedApps.includes('finance') && {
      label: 'Financial Year Close',
      sublabel: pendingCloseCount > 0 ? `${pendingCloseCount} draft/submitted periods` : 'Maker-Checker statutory sign-off',
      icon: LockKeyhole,
      iconColor: 'text-emerald-600 dark:text-emerald-400',
      onClick: () => onOpenApp('finance', 'fin-close'),
    },
    allowedApps.includes('admin') && {
      label: 'Users & App Access',
      sublabel: 'Manage RBAC & Hub app entitlements',
      icon: Users,
      iconColor: 'text-violet-600 dark:text-violet-400',
      onClick: () => onOpenApp('admin', 'admin-users'),
    },
    allowedApps.includes('portal') && {
      label: 'My Asset Verification',
      sublabel: 'Confirm physical custody & serials',
      icon: ClipboardCheck,
      iconColor: 'text-sky-600 dark:text-sky-400',
      onClick: () => onOpenApp('portal', 'my-verification'),
    },
  ].filter(Boolean) as Array<{
    label: string;
    sublabel: string;
    icon: React.ComponentType<{ className?: string }>;
    iconColor: string;
    onClick: () => void;
  }>;

  const displayName = (currentUser.display_name || currentUser.username || 'User').replace(/\(.*?\)/g, '').trim();
  const roleBadges = [
    currentUser.role_code === 'Administrator' ? 'GLOBAL ADMIN' : currentUser.role_code.toUpperCase(),
    orderedApps.includes('itam') ? 'ITAM' : null,
    orderedApps.includes('eam') ? 'EAM' : null,
    orderedApps.includes('finance') ? 'FINANCE' : null,
  ].filter(Boolean);

  const visibleSites = useMemo(() => {
    const filtered = selectedCompanyId
      ? sites.filter((s) => s.company_id === selectedCompanyId)
      : sites;
    const pool = companyAssets ?? assets;
    return filtered.map((site) => {
      const siteAssets = pool.filter((a) => a.site_id === site.id && a.status !== 'DISPOSED');
      const itamCount = siteAssets.filter((a) => a.asset_domain === 'ITAM').length;
      const eamCount = siteAssets.filter((a) => a.asset_domain === 'EAM').length;
      const inRepair = siteAssets.filter((a) => a.status === 'IN_REPAIR').length;
      return {
        site,
        totalCount: siteAssets.length,
        itamCount,
        eamCount,
        inRepair,
      };
    });
  }, [sites, selectedCompanyId, companyAssets, assets]);

  const siteGridColsClass = useMemo(() => {
    const count = visibleSites.length;
    if (count <= 1) return 'grid-cols-1';
    if (count === 2) return 'grid-cols-1 sm:grid-cols-2';
    if (count === 3) return 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';
    if (count === 4) return 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4';
    if (count === 5) return 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5';
    return count % 3 === 0
      ? 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-3'
      : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4';
  }, [visibleSites.length]);

  const userDeviceSummary = useMemo(
    () =>
      computeEndUserDeviceSummary({
        assets: companyAssets ?? assets,
        employees,
        categories,
        companyId: selectedCompanyId,
      }),
    [companyAssets, assets, employees, categories, selectedCompanyId]
  );

  return (
    <div className="w-full max-w-[1640px] mx-auto space-y-6 pb-10">
      <section className="ap-surface border rounded-lg overflow-hidden">
        <div className="px-5 sm:px-6 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div
              className="text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--ap-primary)' }}
            >
              Enterprise Asset Hub
            </div>
            <h1 className="text-lg sm:text-xl font-bold tracking-tight ap-text leading-tight truncate">
              Welcome back, {displayName}
            </h1>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ap-text-muted pt-0.5">
              <span className="font-medium ap-text">
                {currentCompany ? `${currentCompany.name} (${currentCompany.code})` : `All Legal Entities (${companies.length})`}
              </span>
              <span className="ap-text-subtle">·</span>
              <span className="font-mono tabular-nums ap-text-muted">
                As of {asOfDate}
              </span>
              {roleBadges.map((badge) => (
                <React.Fragment key={badge}>
                  <span className="ap-text-subtle">·</span>
                  <span className="text-[11px] font-semibold tracking-wide ap-text-subtle">
                    {badge}
                  </span>
                </React.Fragment>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-4 sm:gap-6 flex-wrap shrink-0 pt-3 lg:pt-0 border-t lg:border-t-0 ap-divider">
            <div className="text-left lg:text-right">
              <div className="text-[11px] font-medium ap-text-muted whitespace-nowrap">
                Workspaces
              </div>
              <div className="text-lg font-bold font-mono tabular-nums ap-text leading-tight mt-0.5">
                {allowedApps.length}
              </div>
            </div>

            <div className="h-8 w-px" style={{ backgroundColor: 'var(--ap-divider)' }} />

            <div className="text-left lg:text-right">
              <div className="text-[11px] font-medium ap-text-muted whitespace-nowrap">
                Active Assets
              </div>
              <div
                className="text-lg font-bold font-mono tabular-nums leading-tight mt-0.5"
                style={{ color: 'var(--ap-primary)' }}
              >
                {fleetMetrics.activeCount.toLocaleString('en-IN')}
              </div>
            </div>

            {allowedApps.includes('itam') && userDeviceSummary.activeEmployeeCount > 0 && (
              <>
                <div className="h-8 w-px" style={{ backgroundColor: 'var(--ap-divider)' }} />
                <button
                  type="button"
                  onClick={() => onOpenApp('itam', 'itam-overview')}
                  className="text-left lg:text-right cursor-pointer group"
                  title={`${userDeviceSummary.activeEmployeeCount} active users : ${userDeviceSummary.endUserCount} end-user devices — Open ITAM Overview`}
                >
                  <div className="text-[11px] font-medium ap-text-muted group-hover:text-[var(--ap-text)] whitespace-nowrap">
                    User : Device
                  </div>
                  <div className="text-lg font-bold font-mono tabular-nums text-cyan-600 dark:text-cyan-400 leading-tight mt-0.5">
                    {userDeviceSummary.ratioText}
                  </div>
                </button>
              </>
            )}

          </div>
        </div>
      </section>

      {/* Explicit Administrator Notice for Empty Development/Demo Environments (Never Auto-Regenerated) */}
      {demoStatus?.emptyDevDemoEnvironment && (
        <section
          className="rounded-xl border border-amber-300/80 dark:border-amber-700/70 bg-amber-50/90 dark:bg-amber-950/30 p-4 sm:p-5 shadow-2xs"
          role="status"
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex items-start gap-3.5 min-w-0">
              <div className="w-10 h-10 rounded-lg bg-amber-100 dark:bg-amber-900/50 border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0 mt-0.5">
                <Database className="w-5 h-5" />
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-bold text-amber-950 dark:text-amber-100">
                    Development / Demo Database Currently Has No Operational Records
                  </h2>
                  <span className="text-[11px] font-mono text-amber-800 dark:text-amber-300">
                    {demoStatus.datasetId}@{demoStatus.datasetVersion}
                  </span>
                </div>
                <p className="text-xs text-amber-900/85 dark:text-amber-200/85 leading-relaxed">
                  Runtime data is never silently regenerated on startup. Restore a previously exported backup archive or
                  explicitly generate the deterministic Inteva India enterprise demo dataset below.
                  {demoStatus.availableBackupFiles && demoStatus.availableBackupFiles.length > 0
                    ? ` (${demoStatus.availableBackupFiles.length} local backup archive${demoStatus.availableBackupFiles.length === 1 ? '' : 's'} detected.)`
                    : ''}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => onOpenApp('admin', 'admin-backup')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 hover:bg-amber-100/60 dark:hover:bg-amber-900/30 text-xs font-semibold text-amber-950 dark:text-amber-100 transition cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Restore Existing Backup</span>
              </button>
              <button
                type="button"
                disabled={seedingDemo}
                onClick={handleGenerateIntevaDemo}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white text-xs font-semibold transition cursor-pointer shadow-2xs"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{seedingDemo ? 'Generating Dataset...' : 'Generate Inteva India Demo Dataset'}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Unified Executive Dashboard Rollup (ITAM + EAM Single Source of Truth) */}
      <ExecutiveRollupStrip
        selectedCompanyId={selectedCompanyId}
        allowedApps={allowedApps}
        onOpenApp={onOpenApp}
        onRollupLoaded={setRollupData}
        portfolioFinancials={{
          grossCost: fleetMetrics.grossCost,
          totalNbv: fleetMetrics.totalNbv,
          totalDep: fleetMetrics.totalDep,
          depRatio: fleetMetrics.depRatio,
          hasData: Boolean(summaryData?.totals) || fleetMetrics.grossCost > 0,
        }}
        criticalAlertsCount={criticalAlertsCount}
        expiringCount={expiringCount}
        pendingCloseCount={pendingCloseCount}
      />

      {/* Entitled Applications Grid */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold ap-text tracking-tight">
              Your Entitled Applications
            </h2>
            <p className="text-xs ap-text-muted mt-0.5">
              Access is scoped by your RBAC role ({currentUser.role_code}) and ordered to match sidebar navigation.
            </p>
          </div>
          <div className="text-xs font-mono tabular-nums ap-text-muted shrink-0">
            {orderedApps.length} {orderedApps.length === 1 ? 'application' : 'applications'} available
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 sm:gap-5">
          {orderedApps.map((appId) => {
            const app = HUB_APP_MAP[appId];
            if (!app) return null;
            const Icon = APP_ICONS[appId];
            const stats = getAppLiveMetrics(appId);
            const moduleLinks = APP_MODULE_LINKS[appId] || [];

            return (
              <div
                key={app.id}
                className="group relative overflow-hidden ap-surface border rounded-2xl p-4 sm:p-6 flex flex-col justify-between transition-all shadow-2xs hover:shadow-md"
              >
                {/* App accent line along the top edge */}
                <span aria-hidden="true" className={`absolute inset-x-0 top-0 h-[3px] ${app.accentSolid}`} />
                <div>
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <div
                        className={`w-11 h-11 rounded-xl border ${app.accentBg} ${app.accentBorder} ${app.accentText} flex items-center justify-center shrink-0`}
                      >
                        <Icon className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight truncate">
                          {app.name}
                        </h3>
                        <p className={`text-xs font-medium mt-0.5 ${app.accentText}`}>
                          {app.tagline}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onOpenApp(app.id)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 hover:border-slate-400 dark:hover:border-slate-500 transition cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <span>Open App</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* Description */}
                  <p
                    className="mt-3 text-xs text-slate-600 dark:text-slate-400 truncate"
                    title={app.description}
                  >
                    {app.summary}
                  </p>

                  {/* Live App Telemetry Row */}
                  <div className="mt-3.5 sm:mt-4 grid grid-cols-3 gap-2 sm:gap-3 py-3 sm:py-3.5 border-y border-slate-100 dark:border-slate-800/80">
                    {stats.map((st) => (
                      <div key={st.label} className="min-w-0">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                          {st.label}
                        </div>
                        <div
                          className={`mt-0.5 text-xs sm:text-sm font-bold font-mono tabular-nums truncate ${
                            st.tone || 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {st.value}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Direct Module Jump Links */}
                <div className="mt-4">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 mb-2">
                    Jump Directly To Module
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-2">
                    {(expandedModuleApps.has(appId) ? moduleLinks : moduleLinks.slice(0, MODULE_LINKS_COLLAPSED)).map((m) => (
                      <button
                        key={m.tab}
                        type="button"
                        onClick={() => onOpenApp(app.id, m.tab)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white transition cursor-pointer group/link"
                      >
                        <span>{m.label}</span>
                        <ChevronRight className="w-3 h-3 text-slate-400 group-hover/link:translate-x-0.5 transition-transform" />
                      </button>
                    ))}
                    {moduleLinks.length > MODULE_LINKS_COLLAPSED && (
                      <button
                        type="button"
                        aria-expanded={expandedModuleApps.has(appId)}
                        onClick={() =>
                          setExpandedModuleApps((prev) => {
                            const next = new Set(prev);
                            if (next.has(appId)) next.delete(appId);
                            else next.add(appId);
                            return next;
                          })
                        }
                        className={`text-xs font-semibold ${app.accentText} hover:underline cursor-pointer`}
                      >
                        {expandedModuleApps.has(appId) ? 'Show less' : `+${moduleLinks.length - MODULE_LINKS_COLLAPSED} more`}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Site Footprint & Click-to-Filter Scope (aligned edge-to-edge with app cards regardless of site count) */}
      {visibleSites.length > 0 && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MapPin className="w-4 h-4 ap-text-subtle" />
              <h2 className="text-sm font-bold ap-text tracking-tight">
                Site Footprint &amp; Operational Readiness
              </h2>
              <span className="text-[11px] font-mono tabular-nums ap-text-muted">
                ({visibleSites.length} {visibleSites.length === 1 ? 'site' : 'sites'})
              </span>
            </div>
            {selectedSiteId !== null && onSelectSite && (
              <button
                type="button"
                onClick={() => onSelectSite(null)}
                className="text-xs font-semibold hover:underline cursor-pointer"
                style={{ color: 'var(--ap-primary)' }}
              >
                Show All {visibleSites.length} Sites
              </button>
            )}
          </div>

          <div className={`grid ${siteGridColsClass} gap-5`}>
            {visibleSites.map(({ site, totalCount, itamCount, eamCount, inRepair }) => {
              const isSiteActive = selectedSiteId === site.id;
              return (
                <button
                  key={site.id}
                  type="button"
                  onClick={() => onSelectSite?.(isSiteActive ? null : site.id)}
                  className="ap-surface border rounded-2xl p-5 text-left transition hover:shadow-xs cursor-pointer min-w-0 flex flex-col justify-between"
                  style={
                    isSiteActive
                      ? { borderColor: 'var(--ap-primary)', boxShadow: '0 0 0 1px var(--ap-primary)' }
                      : undefined
                  }
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[11px] font-mono font-semibold uppercase tracking-wider ap-text-subtle">
                        {site.code}
                      </div>
                      <div className="text-sm font-bold ap-text truncate mt-0.5">{site.name}</div>
                    </div>
                    <span
                      className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                        totalCount === 0
                          ? 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                          : inRepair > 0
                          ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                      }`}
                    >
                      {totalCount === 0 ? 'Planned' : inRepair > 0 ? `${inRepair} Repair` : 'Operational'}
                    </span>
                  </div>
                  <div className="mt-4 pt-3 border-t ap-divider flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-mono font-bold tabular-nums text-base ap-text">
                      {totalCount.toLocaleString('en-IN')}{' '}
                      <span className="text-[11px] font-normal ap-text-muted">assets</span>
                    </span>
                    <span className="text-[11px] font-mono tabular-nums ap-text-muted truncate">
                      {[
                        orderedApps.includes('itam') ? `${itamCount} IT` : null,
                        orderedApps.includes('eam') ? `${eamCount} EAM` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || site.city || 'Active'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Balanced 2-Column Operational Band: Action Handoffs (Left) + Priority Action Queue (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className="xl:col-span-7 space-y-4">
          {actionCentreSnap?.summary && (
            <div className="ap-surface border rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <BellRing className="w-4 h-4 shrink-0" style={{ color: 'var(--ap-primary)' }} />
                <div>
                  <div className="text-xs font-bold ap-text">Action Centre Triage Summary</div>
                  <div className="text-[11px] ap-text-muted">
                    {actionCentreSnap.summary.totalOpenItems} open items across workflows &amp; compliance
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums">
                <button
                  type="button"
                  onClick={() => onOpenApp('operations', 'action-centre')}
                  className="px-2.5 py-1 rounded-lg border ap-border hover:opacity-85 cursor-pointer"
                >
                  Approvals: <strong>{actionCentreSnap.summary.pendingApprovalsCount}</strong>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenApp('operations', 'action-centre')}
                  className="px-2.5 py-1 rounded-lg border ap-border text-rose-600 dark:text-rose-400 hover:opacity-85 cursor-pointer"
                >
                  SLA Breached: <strong>{actionCentreSnap.summary.slaBreachedCount}</strong>
                </button>
                <button
                  type="button"
                  onClick={() => onOpenApp('operations', 'action-centre')}
                  className="px-2.5 py-1 rounded-lg border ap-border hover:opacity-85 cursor-pointer"
                >
                  Ops Queue: <strong>{actionCentreSnap.summary.operationsQueueCount}</strong>
                </button>
              </div>
            </div>
          )}

          <HubHandoffInbox
            assets={assets}
            allowedApps={orderedApps}
            criticalAlertsCount={criticalAlertsCount}
            pendingCloseCount={pendingCloseCount}
            expiringCount={expiringCount}
            onOpenApp={onOpenApp}
          />
        </div>

        {/* Right Column: Live Priority Action Queue across Operations, Finance, ITAM & EAM */}
        <section className="xl:col-span-5 ap-surface border rounded-2xl p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b ap-divider">
            <div className="flex items-center gap-2 min-w-0">
              <BellRing className="w-4 h-4 shrink-0" style={{ color: 'var(--ap-primary)' }} />
              <h2 className="text-sm font-bold ap-text tracking-tight truncate">
                Priority Action Queue
              </h2>
            </div>
            {orderedApps.includes('operations') && (
              <button
                type="button"
                onClick={() => onOpenApp('operations', 'action-centre')}
                className="text-xs font-semibold hover:underline cursor-pointer shrink-0"
                style={{ color: 'var(--ap-primary)' }}
              >
                Open Inbox →
              </button>
            )}
          </div>

          {actionCentreSnap?.items && actionCentreSnap.items.length > 0 ? (
            <ul className="divide-y ap-divider">
              {actionCentreSnap.items.slice(0, 6).map((item) => (
                <li key={item.id} className="py-2.5 first:pt-0 last:pb-0">
                  <button
                    type="button"
                    onClick={() => onOpenApp(item.appId, item.targetTab)}
                    className="w-full text-left flex items-start justify-between gap-3 hover:opacity-85 cursor-pointer group"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold ap-text truncate group-hover:underline">
                        {item.title}
                      </div>
                      <div className="text-[11px] ap-text-muted truncate mt-0.5 flex items-center gap-1.5">
                        <span>{item.module}</span>
                        {item.dueDate && (
                          <>
                            <span>·</span>
                            <span className="inline-flex items-center gap-0.5 font-mono">
                              <Clock className="w-2.5 h-2.5" />
                              {item.dueDate}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded shrink-0 ${
                        item.slaBreached || item.priority === 'CRITICAL'
                          ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                          : item.priority === 'HIGH'
                          ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300'
                      }`}
                    >
                      {item.slaBreached ? 'SLA' : item.priority}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-xs ap-text-muted py-4">
              No overdue operational, approval, or compliance actions in your current scope.
            </div>
          )}
        </section>
      </div>

      {/* Quick Workflows Strip */}
      {quickActions.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 ap-text-subtle" />
            <h2 className="text-sm font-bold ap-text tracking-tight">
              Quick Workflows
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {quickActions.map((action) => {
              const ActionIcon = action.icon;
              return (
                <button
                  key={action.label}
                  type="button"
                  onClick={action.onClick}
                  className="flex items-center justify-between gap-3 p-3.5 ap-surface border rounded-xl text-left transition hover:shadow-xs cursor-pointer group"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-200/80 dark:border-slate-700/70 flex items-center justify-center shrink-0">
                      <ActionIcon className={`w-4 h-4 ${action.iconColor}`} />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {action.label}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {action.sublabel}
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-400 group-hover:text-slate-700 dark:group-hover:text-slate-200 group-hover:translate-x-0.5 transition-all shrink-0" />
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
