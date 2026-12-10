import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Download,
  ExternalLink,
  History,
  Laptop,
  Package,
  Printer,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { User } from '../types/inasset.ts';
import { downloadAuthenticatedFile, fetchJson } from '../lib/api.ts';
import { appToast } from '../components/ui/FeedbackProvider.tsx';

interface PortalEmployeeProfile {
  id: number;
  company_id: number;
  employee_number: string;
  display_name: string;
  email?: string | null;
  employment_status?: string | null;
  department_name?: string | null;
  site_name?: string | null;
  site_code?: string | null;
  company_name?: string | null;
  company_code?: string | null;
}

interface PortalAssignedAsset {
  id: number;
  asset_number: string;
  asset_tag?: string | null;
  name: string;
  description?: string | null;
  category_name: string;
  category_code?: string | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  hostname?: string | null;
  site_name?: string | null;
  department_name?: string | null;
  acquisition_date?: string | null;
  status: string;
  condition_code: string;
  asset_domain?: 'ITAM' | 'EAM' | string | null;
  warranty_start_date?: string | null;
  warranty_end_date?: string | null;
  amc_start_date?: string | null;
  amc_end_date?: string | null;
  warranty_days_remaining: number | null;
  amc_days_remaining: number | null;
  has_active_coverage: boolean;
  current_location_text?: string | null;
  notes?: string | null;
  handover_date?: string | null;
  acknowledged_at?: string | null;
  open_discrepancies_count: number;
  verification_state: 'VERIFIED' | 'ISSUE_OPEN' | 'PENDING';
  last_verification: {
    id: number;
    verified_at: string;
    condition: string;
    type: string;
    outcome?: string;
  } | null;
}

interface PortalCustodyEvent {
  id: number;
  asset_id: number;
  asset_number: string;
  asset_name: string;
  serial_number?: string | null;
  event_type: string;
  effective_at: string;
  return_condition?: string | null;
  notes?: string | null;
  acknowledged_at?: string | null;
  from_employee_id?: number | null;
  to_employee_id?: number | null;
  from_employee_name?: string | null;
  to_employee_name?: string | null;
}

interface PortalMyAssetsResponse {
  linked: boolean;
  employee: PortalEmployeeProfile | null;
  assets: PortalAssignedAsset[];
  custodyHistory: PortalCustodyEvent[];
  summary: {
    totalAssigned: number;
    verifiedCount: number;
    pendingVerificationCount: number;
    openIssuesCount: number;
    activeCoverageCount: number;
    unacknowledgedCount: number;
    itamCount: number;
    eamCount: number;
  };
}

interface MyAssignedAssetsViewProps {
  currentUser: User | null;
  refreshTrigger?: number;
  onSelectAsset?: (assetId: number) => void;
}

type FilterMode = 'ALL' | 'PENDING_VERIFY' | 'OPEN_ISSUES' | 'ITAM' | 'EAM';
type ActiveSection = 'custody' | 'history';

function formatShortDate(iso?: string | null): string {
  if (!iso) return '—';
  const s = String(iso);
  return s.includes('T') ? s.split('T')[0] : s.slice(0, 10);
}

function formatConditionLabel(code?: string | null): string {
  if (!code) return 'Good';
  return code.charAt(0).toUpperCase() + code.slice(1).toLowerCase();
}

function formatEventLabel(eventType: string): string {
  const map: Record<string, string> = {
    ASSIGN: 'Assigned to custody',
    ASSIGNED: 'Assigned to custody',
    TRANSFER: 'Transferred',
    RETURN: 'Returned to stock',
    RETURNED: 'Returned to stock',
    ACKNOWLEDGMENT: 'Receipt acknowledged',
  };
  return map[eventType] || eventType.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

export const MyAssignedAssetsView: React.FC<MyAssignedAssetsViewProps> = ({
  currentUser,
  refreshTrigger = 0,
  onSelectAsset,
}) => {
  const [data, setData] = useState<PortalMyAssetsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [section, setSection] = useState<ActiveSection>('custody');
  const [filterMode, setFilterMode] = useState<FilterMode>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Slide-over Asset Specification Drawer
  const [inspectedAsset, setInspectedAsset] = useState<PortalAssignedAsset | null>(null);

  // Inline Self-Verification Modal
  const [verifyAsset, setVerifyAsset] = useState<PortalAssignedAsset | null>(null);
  const [inPossession, setInPossession] = useState(true);
  const [locationMatches, setLocationMatches] = useState(true);
  const [condition, setCondition] = useState('GOOD');
  const [remarks, setRemarks] = useState('');
  const [submittingVerify, setSubmittingVerify] = useState(false);

  // Receipt Acknowledgment Loading ID
  const [acknowledgingId, setAcknowledgingId] = useState<number | null>(null);

  // Printable Clearance Certificate Modal
  const [isClearanceOpen, setIsClearanceOpen] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);

  const canOpenFullAssetDossier = Boolean(
    onSelectAsset &&
      currentUser &&
      (currentUser.role_code === 'Administrator' ||
        currentUser.app_access?.some((a) => a === 'operations' || a === 'itam' || a === 'eam'))
  );

  const loadMyAssets = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetchJson<PortalMyAssetsResponse>('/api/portal/my-assets');
      setData(res);
      if (inspectedAsset) {
        const refreshed = res.assets.find((a) => a.id === inspectedAsset.id) || null;
        setInspectedAsset(refreshed);
      }
    } catch (err: any) {
      setError(err.message || 'Could not load your assigned assets.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMyAssets();
  }, [currentUser?.id, refreshTrigger]);

  const assets = data?.assets || [];
  const custodyHistory = data?.custodyHistory || [];
  const employee = data?.employee || null;
  const summary = data?.summary || {
    totalAssigned: 0,
    verifiedCount: 0,
    pendingVerificationCount: 0,
    openIssuesCount: 0,
    activeCoverageCount: 0,
    unacknowledgedCount: 0,
    itamCount: 0,
    eamCount: 0,
  };

  const filteredAssets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return assets.filter((asset) => {
      if (filterMode === 'PENDING_VERIFY' && asset.verification_state !== 'PENDING') return false;
      if (filterMode === 'OPEN_ISSUES' && asset.open_discrepancies_count === 0) return false;
      if (filterMode === 'ITAM' && (asset.asset_domain || 'ITAM') !== 'ITAM') return false;
      if (filterMode === 'EAM' && asset.asset_domain !== 'EAM') return false;
      if (!q) return true;
      return [
        asset.asset_number,
        asset.asset_tag,
        asset.name,
        asset.manufacturer,
        asset.model,
        asset.serial_number,
        asset.hostname,
        asset.category_name,
        asset.site_name,
      ]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q));
    });
  }, [assets, filterMode, searchQuery]);

  const handleAcknowledgeReceipt = async (asset: PortalAssignedAsset) => {
    try {
      setAcknowledgingId(asset.id);
      await fetchJson(`/api/portal/my-assets/${asset.id}/acknowledge`, { method: 'POST' });
      appToast.success(`Receipt acknowledged for ${asset.asset_number}.`);
      await loadMyAssets();
    } catch (err: any) {
      appToast.error(err.message || 'Could not record custody acknowledgment.');
    } finally {
      setAcknowledgingId(null);
    }
  };

  const handleOpenVerify = (asset: PortalAssignedAsset) => {
    setVerifyAsset(asset);
    setInPossession(true);
    setLocationMatches(true);
    setCondition(asset.condition_code || 'GOOD');
    setRemarks('');
  };

  const handleSubmitVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyAsset) return;
    try {
      setSubmittingVerify(true);
      const res = await fetchJson<{ outcome: string }>('/api/verification/self-confirm', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: verifyAsset.id,
          in_possession: inPossession,
          location_matches: locationMatches,
          condition_verified: condition,
          remarks: remarks.trim(),
        }),
      });
      if (res.outcome === 'MATCHED') {
        appToast.success(`${verifyAsset.asset_number} verified in your custody.`);
      } else {
        appToast.warning(`Discrepancy reported for ${verifyAsset.asset_number}. Asset Management has been notified.`);
      }
      setVerifyAsset(null);
      await loadMyAssets();
    } catch (err: any) {
      appToast.error(err.message || 'Verification submission failed.');
    } finally {
      setSubmittingVerify(false);
    }
  };

  const handleExportCsv = async () => {
    try {
      setExportingCsv(true);
      const code = employee?.employee_number || currentUser?.username || 'ME';
      await downloadAuthenticatedFile(
        '/api/portal/my-assets/clearance.csv',
        `My_Assigned_Assets_${code}.csv`
      );
      appToast.success('Handover CSV downloaded.');
    } catch (err: any) {
      appToast.error(err.message || 'Export failed.');
    } finally {
      setExportingCsv(false);
    }
  };

  const renderCoverageSummary = (asset: PortalAssignedAsset) => {
    const wDays = asset.warranty_days_remaining;
    const aDays = asset.amc_days_remaining;

    if (wDays !== null && wDays >= 0) {
      const expiringSoon = wDays <= 45;
      return (
        <div className="space-y-0.5">
          <div className={`text-xs font-medium ${expiringSoon ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
            {expiringSoon ? `Warranty expiring (${wDays}d)` : 'Warranty active'}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            Ends {formatShortDate(asset.warranty_end_date)}
            {aDays !== null && aDays >= 0 ? ` · AMC ${formatShortDate(asset.amc_end_date)}` : ''}
          </div>
        </div>
      );
    }

    if (aDays !== null && aDays >= 0) {
      const expiringSoon = aDays <= 45;
      return (
        <div className="space-y-0.5">
          <div className={`text-xs font-medium ${expiringSoon ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
            {expiringSoon ? `AMC expiring (${aDays}d)` : 'AMC active'}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            Ends {formatShortDate(asset.amc_end_date)}
          </div>
        </div>
      );
    }

    if (asset.warranty_end_date || asset.amc_end_date) {
      const latestEnd = asset.amc_end_date || asset.warranty_end_date;
      return (
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-slate-600 dark:text-slate-400">Coverage ended</div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            Ended {formatShortDate(latestEnd)}
          </div>
        </div>
      );
    }

    return <span className="text-xs text-slate-400 dark:text-slate-500">Not recorded</span>;
  };

  const renderVerificationCell = (asset: PortalAssignedAsset) => {
    if (asset.verification_state === 'ISSUE_OPEN') {
      return (
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-rose-700 dark:text-rose-400">
            {asset.open_discrepancies_count} open {asset.open_discrepancies_count === 1 ? 'issue' : 'issues'}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {asset.last_verification ? `Reported ${formatShortDate(asset.last_verification.verified_at)}` : 'Under review'}
          </div>
        </div>
      );
    }
    if (asset.verification_state === 'VERIFIED') {
      return (
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-emerald-700 dark:text-emerald-400">Verified</div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {formatShortDate(asset.last_verification?.verified_at)}
          </div>
        </div>
      );
    }
    return (
      <div className="space-y-0.5">
        <div className="text-xs font-medium text-amber-700 dark:text-amber-400">Pending check</div>
        <div className="text-[11px] text-slate-500 dark:text-slate-400">Self-declaration due</div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Page Header — Single Clean Row */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
            My Assigned Assets
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
            {employee ? (
              <>
                <span className="font-medium text-slate-700 dark:text-slate-300">{employee.display_name}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">{employee.employee_number}</span>
                {employee.department_name && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{employee.department_name}</span>
                  </>
                )}
                {employee.site_name && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{employee.site_name}</span>
                  </>
                )}
                {employee.company_name && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{employee.company_name}</span>
                  </>
                )}
              </>
            ) : (
              <span>Personal equipment currently registered under your custody</span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={loadMyAssets}
            disabled={loading}
            aria-label="Refresh assigned assets"
            className="inline-flex items-center justify-center p-2 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={exportingCsv || !data?.linked}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>

          <button
            type="button"
            onClick={() => setIsClearanceOpen(true)}
            disabled={!data?.linked}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Clearance Sheet</span>
          </button>
        </div>
      </div>

      {/* Error Banner */}
      {error && (
        <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-lg">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadMyAssets}
            className="font-semibold underline underline-offset-2 hover:text-rose-900 dark:hover:text-rose-100 whitespace-nowrap cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Unlinked Employee Profile State */}
      {!loading && data && !data.linked && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center space-y-2">
          <Package className="w-8 h-8 text-slate-400 mx-auto" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            No employee profile linked to your login
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Your user account ({currentUser?.username}) is not currently mapped to an HR employee record. Ask your
            System Administrator to link your Employee ID in Users &amp; Access so your assigned equipment appears here.
          </p>
        </div>
      )}

      {/* Main Content when linked or loading */}
      {(loading || data?.linked) && (
        <>
          {/* Compact 4-Column Summary Strip (Single Elevation, Hairline Dividers) */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
            <div className="p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Assigned to me</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {loading ? '—' : summary.totalAssigned}
              </div>
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {loading
                  ? 'Loading custody register'
                  : `${summary.itamCount} IT · ${summary.eamCount} Facility`}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Self-verification</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {loading ? '—' : `${summary.verifiedCount} / ${summary.totalAssigned}`}
              </div>
              <div className={`mt-1 text-xs ${summary.pendingVerificationCount > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                {loading
                  ? 'Checking status'
                  : summary.pendingVerificationCount > 0
                  ? `${summary.pendingVerificationCount} pending confirmation`
                  : 'All items confirmed'}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Open issues</div>
              <div className={`mt-1 text-2xl font-bold font-mono tabular-nums ${summary.openIssuesCount > 0 ? 'text-rose-700 dark:text-rose-400' : 'text-slate-900 dark:text-slate-100'}`}>
                {loading ? '—' : summary.openIssuesCount}
              </div>
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {loading
                  ? 'Checking discrepancies'
                  : summary.openIssuesCount > 0
                  ? 'Logged with Asset Management'
                  : 'No active discrepancies'}
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500 dark:text-slate-400">Support coverage</div>
              <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                {loading ? '—' : `${summary.activeCoverageCount} / ${summary.totalAssigned}`}
              </div>
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {loading
                  ? 'Checking warranty & AMC'
                  : summary.unacknowledgedCount > 0
                  ? `${summary.unacknowledgedCount} awaiting receipt sign-off`
                  : 'All receipts acknowledged'}
              </div>
            </div>
          </div>

          {/* Section Switcher + Search & Filter Toolbar */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            {/* Primary Section Tabs */}
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800/80 rounded-lg self-start">
              <button
                type="button"
                onClick={() => setSection('custody')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  section === 'custody'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Laptop className="w-3.5 h-3.5" />
                <span>Current Custody ({summary.totalAssigned})</span>
              </button>
              <button
                type="button"
                onClick={() => setSection('history')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  section === 'history'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <History className="w-3.5 h-3.5" />
                <span>Handover History ({custodyHistory.length})</span>
              </button>
            </div>

            {/* Search & Quick Filter Bar (Custody section) */}
            {section === 'custody' && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 sm:flex-initial sm:w-64">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter by asset #, serial, model..."
                    className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                  />
                </div>

                <div className="inline-flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800/80 rounded-lg">
                  {(
                    [
                      { id: 'ALL', label: 'All' },
                      { id: 'PENDING_VERIFY', label: 'Needs Check' },
                      { id: 'OPEN_ISSUES', label: 'Issues' },
                      ...(summary.itamCount > 0 && summary.eamCount > 0
                        ? [
                            { id: 'ITAM' as FilterMode, label: 'IT' },
                            { id: 'EAM' as FilterMode, label: 'Facility' },
                          ]
                        : []),
                    ] as { id: FilterMode; label: string }[]
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFilterMode(opt.id)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                        filterMode === opt.id
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 1: CURRENT CUSTODY REGISTER */}
          {section === 'custody' && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              {loading ? (
                <div className="divide-y divide-slate-200 dark:divide-slate-800">
                  {[1, 2, 3].map((row) => (
                    <div key={row} className="p-4 flex items-center justify-between gap-4 animate-pulse">
                      <div className="space-y-2 flex-1">
                        <div className="h-3.5 w-48 bg-slate-200 dark:bg-slate-800 rounded" />
                        <div className="h-3 w-72 bg-slate-100 dark:bg-slate-800/60 rounded" />
                      </div>
                      <div className="h-8 w-24 bg-slate-100 dark:bg-slate-800 rounded-lg" />
                    </div>
                  ))}
                </div>
              ) : filteredAssets.length === 0 ? (
                <div className="p-12 text-center space-y-2">
                  <Package className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto" />
                  <div className="text-sm font-semibold text-slate-700 dark:text-slate-300">
                    {assets.length === 0
                      ? 'No equipment is currently assigned to you'
                      : 'No assigned assets match your current filter'}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                    {assets.length === 0
                      ? 'When laptops, workstations, monitors, or facility instruments are issued to your employee record, they will appear here.'
                      : 'Try clearing the search query or switching back to All.'}
                  </p>
                  {assets.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setFilterMode('ALL');
                        setSearchQuery('');
                      }}
                      className="mt-2 px-3 py-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      Reset filters
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {/* Desktop High-Density Table */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-xs font-medium text-slate-500 dark:text-slate-400">
                          <th className="py-3 px-4">Asset &amp; Hardware</th>
                          <th className="py-3 px-4">Location &amp; Category</th>
                          <th className="py-3 px-4">Custody &amp; Condition</th>
                          <th className="py-3 px-4">Support Coverage</th>
                          <th className="py-3 px-4">Verification</th>
                          <th className="py-3 px-4 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                        {filteredAssets.map((asset) => (
                          <tr
                            key={asset.id}
                            className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors"
                          >
                            <td className="py-3.5 px-4 align-top">
                              <button
                                type="button"
                                onClick={() => setInspectedAsset(asset)}
                                className="font-semibold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-400 text-left cursor-pointer"
                              >
                                {asset.name}
                              </button>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                                <span className="font-mono tabular-nums text-indigo-700 dark:text-indigo-400 font-medium">
                                  {asset.asset_number}
                                </span>
                                {(asset.manufacturer || asset.model) && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {[asset.manufacturer, asset.model].filter(Boolean).join(' ')}
                                    </span>
                                  </>
                                )}
                                {asset.serial_number && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">SN {asset.serial_number}</span>
                                  </>
                                )}
                              </div>
                            </td>

                            <td className="py-3.5 px-4 align-top">
                              <div className="font-medium text-slate-800 dark:text-slate-200">
                                {asset.site_name || 'Unassigned site'}
                              </div>
                              <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                                {asset.category_name}
                                {asset.current_location_text ? ` · ${asset.current_location_text}` : ''}
                              </div>
                            </td>

                            <td className="py-3.5 px-4 align-top">
                              <div className="flex items-center gap-1.5 text-slate-800 dark:text-slate-200">
                                <span className="font-medium">{formatConditionLabel(asset.condition_code)}</span>
                                <span aria-hidden="true" className="text-slate-400">·</span>
                                <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                                  {asset.handover_date ? `Issued ${formatShortDate(asset.handover_date)}` : 'Assigned'}
                                </span>
                              </div>
                              <div className="mt-1 text-[11px]">
                                {asset.acknowledged_at ? (
                                  <span className="text-emerald-700 dark:text-emerald-400 font-mono tabular-nums">
                                    Receipt signed {formatShortDate(asset.acknowledged_at)}
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={acknowledgingId === asset.id}
                                    onClick={() => handleAcknowledgeReceipt(asset)}
                                    className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium cursor-pointer disabled:opacity-50"
                                  >
                                    {acknowledgingId === asset.id ? 'Signing...' : 'Acknowledge receipt'}
                                  </button>
                                )}
                              </div>
                            </td>

                            <td className="py-3.5 px-4 align-top">{renderCoverageSummary(asset)}</td>

                            <td className="py-3.5 px-4 align-top">{renderVerificationCell(asset)}</td>

                            <td className="py-3.5 px-4 align-top text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setInspectedAsset(asset)}
                                  className="px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
                                >
                                  Specs
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenVerify(asset)}
                                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                                    asset.verification_state === 'PENDING'
                                      ? 'bg-indigo-600 hover:bg-indigo-700 text-white'
                                      : 'border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                                  }`}
                                >
                                  {asset.verification_state === 'PENDING' ? 'Verify' : 'Update'}
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Mobile Stacked List */}
                  <div className="md:hidden divide-y divide-slate-200 dark:divide-slate-800">
                    {filteredAssets.map((asset) => (
                      <div key={asset.id} className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <button
                              type="button"
                              onClick={() => setInspectedAsset(asset)}
                              className="text-sm font-semibold text-slate-900 dark:text-slate-100 text-left hover:text-indigo-600 dark:hover:text-indigo-400"
                            >
                              {asset.name}
                            </button>
                            <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                              {asset.asset_number}
                              {asset.serial_number ? ` · SN ${asset.serial_number}` : ''}
                            </div>
                          </div>
                          <div className="shrink-0 text-right">{renderVerificationCell(asset)}</div>
                        </div>

                        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs text-slate-600 dark:text-slate-400">
                          <div>
                            <div className="text-[11px] text-slate-400">Location</div>
                            <div className="text-slate-800 dark:text-slate-200 font-medium">{asset.site_name || '—'}</div>
                          </div>
                          <div>
                            <div className="text-[11px] text-slate-400">Condition</div>
                            <div className="text-slate-800 dark:text-slate-200 font-medium">
                              {formatConditionLabel(asset.condition_code)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[11px] text-slate-400">Support</div>
                            {renderCoverageSummary(asset)}
                          </div>
                          <div>
                            <div className="text-[11px] text-slate-400">Receipt</div>
                            {asset.acknowledged_at ? (
                              <div className="text-emerald-700 dark:text-emerald-400 font-mono tabular-nums">
                                Signed {formatShortDate(asset.acknowledged_at)}
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={acknowledgingId === asset.id}
                                onClick={() => handleAcknowledgeReceipt(asset)}
                                className="text-indigo-600 dark:text-indigo-400 font-medium hover:underline"
                              >
                                {acknowledgingId === asset.id ? 'Signing...' : 'Acknowledge receipt'}
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-end gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => setInspectedAsset(asset)}
                            className="px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded-lg"
                          >
                            View Specs
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenVerify(asset)}
                            className="px-3.5 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg"
                          >
                            {asset.verification_state === 'PENDING' ? 'Verify Custody' : 'Update Check'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {/* SECTION 2: PERSONAL HANDOVER & RETURN HISTORY */}
          {section === 'history' && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              {custodyHistory.length === 0 ? (
                <div className="p-12 text-center space-y-2">
                  <History className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto" />
                  <div className="text-sm font-semibold text-slate-700 dark:text-slate-300">
                    No handover or return events recorded yet
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Equipment assignments, transfers, receipt acknowledgments, and returns linked to your profile will
                    appear here chronologically.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 text-xs font-medium text-slate-500 dark:text-slate-400">
                        <th className="py-3 px-4">Date</th>
                        <th className="py-3 px-4">Event</th>
                        <th className="py-3 px-4">Asset</th>
                        <th className="py-3 px-4">Custody Movement</th>
                        <th className="py-3 px-4">Notes</th>
                        <th className="py-3 px-4 text-right">Acknowledged</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                      {custodyHistory.map((ev) => (
                        <tr key={ev.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                          <td className="py-3 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                            {formatShortDate(ev.effective_at)}
                          </td>
                          <td className="py-3 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {formatEventLabel(ev.event_type)}
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-900 dark:text-slate-100">{ev.asset_name}</div>
                            <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              {ev.asset_number}
                              {ev.serial_number ? ` · SN ${ev.serial_number}` : ''}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                            {ev.from_employee_name || 'Asset Stock'} &rarr; {ev.to_employee_name || 'Asset Stock'}
                          </td>
                          <td className="py-3 px-4 text-slate-500 dark:text-slate-400 max-w-xs truncate">
                            {ev.notes || '—'}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                            {ev.acknowledged_at ? (
                              <span className="text-emerald-700 dark:text-emerald-400">
                                {formatShortDate(ev.acknowledged_at)}
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* SLIDE-OVER ASSET SPECIFICATION DRAWER */}
      {inspectedAsset && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/50 backdrop-blur-[1px]"
          onClick={() => setInspectedAsset(null)}
        >
          <div
            className="w-full max-w-md bg-white dark:bg-slate-900 h-full border-l border-slate-200 dark:border-slate-800 shadow-xl flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-mono tabular-nums text-indigo-700 dark:text-indigo-400 font-semibold">
                  {inspectedAsset.asset_number}
                  {inspectedAsset.asset_tag ? ` · ${inspectedAsset.asset_tag}` : ''}
                </div>
                <h2 className="mt-0.5 text-base font-bold text-slate-900 dark:text-slate-100 leading-snug">
                  {inspectedAsset.name}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setInspectedAsset(null)}
                aria-label="Close asset specifications"
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-6 text-xs">
              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Hardware &amp; Identification</h3>
                <dl className="divide-y divide-slate-100 dark:divide-slate-800/80 border-t border-b border-slate-100 dark:border-slate-800/80">
                  {[
                    ['Category', inspectedAsset.category_name],
                    ['Domain', inspectedAsset.asset_domain === 'EAM' ? 'Facility / Enterprise Asset' : 'IT Equipment'],
                    ['Manufacturer', inspectedAsset.manufacturer || '—'],
                    ['Model', inspectedAsset.model || '—'],
                    ['Serial Number', inspectedAsset.serial_number || '—', true],
                    ['Hostname', inspectedAsset.hostname || '—', true],
                  ].map(([label, val, mono]) => (
                    <div key={String(label)} className="py-2 flex items-center justify-between gap-4">
                      <dt className="text-slate-500 dark:text-slate-400">{label}</dt>
                      <dd className={`text-slate-900 dark:text-slate-100 font-medium text-right ${mono ? 'font-mono tabular-nums' : ''}`}>
                        {val}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>

              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Custody &amp; Location</h3>
                <dl className="divide-y divide-slate-100 dark:divide-slate-800/80 border-t border-b border-slate-100 dark:border-slate-800/80">
                  {[
                    ['Registered Site', inspectedAsset.site_name || '—'],
                    ['Desk / Floor Location', inspectedAsset.current_location_text || '—'],
                    ['Department', inspectedAsset.department_name || '—'],
                    ['Condition on Record', formatConditionLabel(inspectedAsset.condition_code)],
                    ['Issued Date', formatShortDate(inspectedAsset.handover_date), true],
                    [
                      'Receipt Acknowledged',
                      inspectedAsset.acknowledged_at ? formatShortDate(inspectedAsset.acknowledged_at) : 'Pending sign-off',
                      true,
                    ],
                  ].map(([label, val, mono]) => (
                    <div key={String(label)} className="py-2 flex items-center justify-between gap-4">
                      <dt className="text-slate-500 dark:text-slate-400">{label}</dt>
                      <dd className={`text-slate-900 dark:text-slate-100 font-medium text-right ${mono ? 'font-mono tabular-nums' : ''}`}>
                        {val}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>

              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Support &amp; Verification</h3>
                <dl className="divide-y divide-slate-100 dark:divide-slate-800/80 border-t border-b border-slate-100 dark:border-slate-800/80">
                  {[
                    ['Warranty Valid Until', formatShortDate(inspectedAsset.warranty_end_date), true],
                    ['AMC Valid Until', formatShortDate(inspectedAsset.amc_end_date), true],
                    [
                      'Last Self-Verification',
                      inspectedAsset.last_verification
                        ? `${formatShortDate(inspectedAsset.last_verification.verified_at)} (${formatConditionLabel(inspectedAsset.last_verification.condition)})`
                        : 'Not yet verified',
                      true,
                    ],
                    [
                      'Open Discrepancies',
                      inspectedAsset.open_discrepancies_count > 0
                        ? `${inspectedAsset.open_discrepancies_count} open ticket(s)`
                        : 'None',
                      false,
                    ],
                  ].map(([label, val, mono]) => (
                    <div key={String(label)} className="py-2 flex items-center justify-between gap-4">
                      <dt className="text-slate-500 dark:text-slate-400">{label}</dt>
                      <dd className={`text-slate-900 dark:text-slate-100 font-medium text-right ${mono ? 'font-mono tabular-nums' : ''}`}>
                        {val}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>

              {inspectedAsset.notes && (
                <div className="space-y-1">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Record Notes</h3>
                  <p className="text-slate-600 dark:text-slate-400 leading-relaxed">{inspectedAsset.notes}</p>
                </div>
              )}
            </div>

            <div className="px-5 py-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
              {canOpenFullAssetDossier ? (
                <button
                  type="button"
                  onClick={() => {
                    const id = inspectedAsset.id;
                    setInspectedAsset(null);
                    onSelectAsset?.(id);
                  }}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  <span>Open full asset dossier</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              ) : (
                <span className="text-[11px] text-slate-400">Personal custody record</span>
              )}

              <button
                type="button"
                onClick={() => {
                  const target = inspectedAsset;
                  setInspectedAsset(null);
                  handleOpenVerify(target);
                }}
                className="px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition-colors cursor-pointer"
              >
                Verify Custody
              </button>
            </div>
          </div>
        </div>
      )}

      {/* INLINE SELF-VERIFICATION / ISSUE REPORT MODAL */}
      {verifyAsset && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-[1px]"
          onClick={() => setVerifyAsset(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 max-w-lg w-full p-6 shadow-xl space-y-5 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">Confirm Custody &amp; Condition</h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-mono tabular-nums text-indigo-700 dark:text-indigo-400 font-medium">
                    {verifyAsset.asset_number}
                  </span>{' '}
                  · {verifyAsset.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setVerifyAsset(null)}
                aria-label="Close verification form"
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitVerification} className="space-y-4">
              <div className="space-y-2">
                <div className="font-semibold text-slate-800 dark:text-slate-200">
                  1. Is this equipment currently in your physical possession?
                </div>
                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="portalPossession"
                      checked={inPossession}
                      onChange={() => setInPossession(true)}
                    />
                    <span className="text-slate-700 dark:text-slate-300">Yes, in my possession</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="portalPossession"
                      checked={!inPossession}
                      onChange={() => setInPossession(false)}
                    />
                    <span className="text-rose-700 dark:text-rose-400 font-medium">No, misplaced or transferred</span>
                  </label>
                </div>
              </div>

              <div className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="font-semibold text-slate-800 dark:text-slate-200">
                  2. Is it located at your registered site ({verifyAsset.site_name || 'Primary Facility'})?
                </div>
                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="portalLocation"
                      checked={locationMatches}
                      onChange={() => setLocationMatches(true)}
                    />
                    <span className="text-slate-700 dark:text-slate-300">Yes, matches site</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="portalLocation"
                      checked={!locationMatches}
                      onChange={() => setLocationMatches(false)}
                    />
                    <span className="text-amber-700 dark:text-amber-400 font-medium">No, remote or different location</span>
                  </label>
                </div>
              </div>

              <div className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="font-semibold text-slate-800 dark:text-slate-200">3. Current physical condition</div>
                <div className="grid grid-cols-4 gap-2">
                  {['EXCELLENT', 'GOOD', 'FAIR', 'DAMAGED'].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCondition(c)}
                      className={`py-2 px-2 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                        condition === c
                          ? c === 'DAMAGED'
                            ? 'bg-rose-600 text-white border-rose-600'
                            : 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      {formatConditionLabel(c)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-slate-100 dark:border-slate-800">
                <label className="block font-semibold text-slate-800 dark:text-slate-200">
                  Notes {!inPossession || !locationMatches || condition === 'DAMAGED' ? '(please describe the issue)' : '(optional)'}
                </label>
                <textarea
                  rows={2}
                  required={!inPossession || condition === 'DAMAGED'}
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder="Describe any physical wear, missing accessories, or new location..."
                  className="w-full p-2.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                />
              </div>

              {(!inPossession || !locationMatches || condition === 'DAMAGED') && (
                <div className="flex items-start gap-2 p-3 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 rounded-lg">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>Submitting this response will automatically open a discrepancy ticket for Asset Management.</span>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setVerifyAsset(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingVerify}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{submittingVerify ? 'Submitting...' : 'Submit Confirmation'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PRINTABLE PERSONAL HANDOVER & CLEARANCE SHEET MODAL */}
      {isClearanceOpen && employee && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-[1px]"
          onClick={() => setIsClearanceOpen(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                Personal Custody &amp; Clearance Certificate
              </div>
              <button
                type="button"
                onClick={() => setIsClearanceOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 bg-slate-50 dark:bg-slate-950/60">
              <div className="bg-white dark:bg-slate-900 p-7 rounded-lg border border-slate-200 dark:border-slate-800 space-y-6 text-xs text-slate-800 dark:text-slate-200">
                <div className="pb-4 border-b border-slate-300 dark:border-slate-700 flex items-start justify-between gap-4">
                  <div>
                    <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                      {employee.company_name || 'Enterprise Asset Register'}
                    </h2>
                    <p className="text-slate-500 dark:text-slate-400 mt-0.5">
                      Employee Equipment Custody &amp; Exit Clearance Form
                    </p>
                  </div>
                  <div className="text-right font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                    <div className="font-semibold text-slate-800 dark:text-slate-200">
                      CLEARANCE-{employee.employee_number}
                    </div>
                    <div>Generated {new Date().toISOString().slice(0, 10)}</div>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 border-b border-slate-200 dark:border-slate-800">
                  <div>
                    <div className="text-[11px] text-slate-400">Employee</div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">{employee.display_name}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">Employee Code</div>
                    <div className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                      {employee.employee_number}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">Department</div>
                    <div className="font-medium text-slate-800 dark:text-slate-200 mt-0.5">
                      {employee.department_name || '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">Primary Site</div>
                    <div className="font-medium text-slate-800 dark:text-slate-200 mt-0.5">
                      {employee.site_name || '—'}
                    </div>
                  </div>
                </div>

                <div>
                  <h3 className="font-semibold text-slate-900 dark:text-slate-100 mb-2">
                    Active Equipment in Custody ({assets.length})
                  </h3>
                  <table className="w-full text-left border border-slate-200 dark:border-slate-800 text-[11px]">
                    <thead className="bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                      <tr>
                        <th className="p-2 border border-slate-200 dark:border-slate-800">Asset #</th>
                        <th className="p-2 border border-slate-200 dark:border-slate-800">Description</th>
                        <th className="p-2 border border-slate-200 dark:border-slate-800">Serial Number</th>
                        <th className="p-2 border border-slate-200 dark:border-slate-800">Issued</th>
                        <th className="p-2 border border-slate-200 dark:border-slate-800">Condition</th>
                        <th className="p-2 border border-slate-200 dark:border-slate-800 text-center">Returned</th>
                      </tr>
                    </thead>
                    <tbody>
                      {assets.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="p-4 text-center text-slate-500">
                            No active assets assigned. Employee is clear of all equipment custody obligations.
                          </td>
                        </tr>
                      ) : (
                        assets.map((a) => (
                          <tr key={a.id}>
                            <td className="p-2 border border-slate-200 dark:border-slate-800 font-mono tabular-nums font-semibold">
                              {a.asset_number}
                            </td>
                            <td className="p-2 border border-slate-200 dark:border-slate-800">
                              {a.name} ({a.category_name})
                            </td>
                            <td className="p-2 border border-slate-200 dark:border-slate-800 font-mono tabular-nums">
                              {a.serial_number || '—'}
                            </td>
                            <td className="p-2 border border-slate-200 dark:border-slate-800 font-mono tabular-nums">
                              {formatShortDate(a.handover_date)}
                            </td>
                            <td className="p-2 border border-slate-200 dark:border-slate-800">
                              {formatConditionLabel(a.condition_code)}
                            </td>
                            <td className="p-2 border border-slate-200 dark:border-slate-800 text-center">[ &nbsp; ]</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="pt-8 grid grid-cols-3 gap-6 text-center text-[11px]">
                  {[
                    ['Employee / Custodian', 'Signature & Date'],
                    ['IT / Asset Management', 'Verification Sign-Off'],
                    ['HR Operations', 'Exit Clearance Approval'],
                  ].map(([roleTitle, sub]) => (
                    <div key={roleTitle} className="space-y-6">
                      <div className="h-8 border-b border-slate-400 dark:border-slate-600" />
                      <div>
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{roleTitle}</div>
                        <div className="text-slate-400">{sub}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsClearanceOpen(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print Certificate</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
