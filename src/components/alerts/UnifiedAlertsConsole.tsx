import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Asset, User } from '../../types/inasset.ts';
import { AssetDomain } from '../../types/itamEam.ts';
import { fetchJson, downloadAuthenticatedFile } from '../../lib/api.ts';
import { formatCurrency } from '../../lib/currency.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  AlertSchedulerStatus,
  AssignableAlertUser,
  UnifiedAlertRecord,
  UnifiedAlertsResponse,
  UnifiedAlertSummary,
} from './alertTypes.ts';
import { AlertTriageDrawer } from './AlertTriageDrawer.tsx';
import {
  ShieldAlert,
  AlertCircle,
  AlertTriangle,
  Clock,
  CheckCircle2,
  RefreshCw,
  Download,
  Search,
  UserCheck,
  Building,
  Layers,
  BellOff,
  FileText,
  Wifi,
  Cloud,
  Repeat,
  ShieldCheck,
  Wrench,
  Trash2,
  ExternalLink,
  Flame,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  MessageSquare,
  CheckSquare,
  Square,
  CalendarClock,
  Activity,
} from 'lucide-react';

interface UnifiedAlertsConsoleProps {
  asOfDate: string;
  selectedCompanyId?: number | null;
  domain?: AssetDomain | 'ALL';
  assets: Asset[];
  currentUser: User | null;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenContracts?: () => void;
  refreshTrigger?: number;
}

type ConsoleTab =
  | 'ALL'
  | 'CONTRACT'
  | 'LIFECYCLE'
  | 'AMC_WARRANTY'
  | 'MAINTENANCE'
  | 'COMPLIANCE'
  | 'SNOOZED'
  | 'RESOLVED';

const EMPTY_SUMMARY: UnifiedAlertSummary = {
  activeTotal: 0,
  criticalCount: 0,
  warningCount: 0,
  upcomingCount: 0,
  unassignedCount: 0,
  acknowledgedCount: 0,
  inProgressCount: 0,
  snoozedCount: 0,
  resolvedCount: 0,
  slaBreachedCount: 0,
  escalatedCount: 0,
  contractAnnualValueAtRisk: 0,
  deduplicatedAmcCount: 0,
  byCategory: {
    CONTRACT: 0,
    LIFECYCLE: 0,
    AMC_WARRANTY: 0,
    MAINTENANCE: 0,
    COMPLIANCE: 0,
  },
};

function formatShortTime(iso?: string | null): string {
  if (!iso) return 'Not yet run';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

export const UnifiedAlertsConsole: React.FC<UnifiedAlertsConsoleProps> = ({
  asOfDate,
  selectedCompanyId,
  domain = 'ALL',
  assets,
  currentUser,
  onSelectAsset,
  onOpenDisposalModal,
  onOpenAmcRenewalModal,
  onOpenContracts,
  refreshTrigger = 0,
}) => {
  const canMutate = Boolean(currentUser && currentUser.role_code !== 'Viewer');

  const [alerts, setAlerts] = useState<UnifiedAlertRecord[]>([]);
  const [summary, setSummary] = useState<UnifiedAlertSummary>(EMPTY_SUMMARY);
  const [scheduler, setScheduler] = useState<AlertSchedulerStatus | null>(null);
  const [assignableUsers, setAssignableUsers] = useState<AssignableAlertUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [evaluating, setEvaluating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filters & server pagination
  const [activeTab, setActiveTab] = useState<ConsoleTab>('ALL');
  const [severityFilter, setSeverityFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ACTIVE_ALL');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('ALL');
  const [slaFilter, setSlaFilter] = useState<string>('ALL');
  const [searchInput, setSearchInput] = useState<string>('');
  const [debouncedSearch, setDebouncedSearch] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(20);
  const [totalItems, setTotalItems] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);

  // Selection & bulk triage
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkAssigneeId, setBulkAssigneeId] = useState<string>('');
  const [bulkBusy, setBulkBusy] = useState(false);

  // Active drawer & export menu
  const [activeAlert, setActiveAlert] = useState<UnifiedAlertRecord | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [quickBusyId, setQuickBusyId] = useState<number | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 280);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const buildQueryParams = useCallback(
    (includePaging: boolean) => {
      const params = new URLSearchParams();
      if (asOfDate) params.set('as_of_date', asOfDate);
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (domain && domain !== 'ALL') params.set('domain', domain);
      if (activeTab !== 'ALL') params.set('tab', activeTab);
      if (severityFilter !== 'ALL') params.set('severity', severityFilter);
      if (activeTab !== 'SNOOZED' && activeTab !== 'RESOLVED' && statusFilter !== 'ACTIVE_ALL') {
        params.set('workflow_status', statusFilter);
      }
      if (assigneeFilter !== 'ALL') params.set('assigned_to', assigneeFilter);
      if (slaFilter !== 'ALL') params.set('sla_state', slaFilter);
      if (debouncedSearch) params.set('search', debouncedSearch);
      if (includePaging) {
        params.set('page', String(page));
        params.set('page_size', String(pageSize));
      }
      return params;
    },
    [
      asOfDate,
      selectedCompanyId,
      domain,
      activeTab,
      severityFilter,
      statusFilter,
      assigneeFilter,
      slaFilter,
      debouncedSearch,
      page,
      pageSize,
    ]
  );

  const loadUnifiedAlerts = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const params = buildQueryParams(true);
      params.set('_t', String(Date.now()));
      const data = await fetchJson<UnifiedAlertsResponse>(`/api/alerts/unified?${params.toString()}`);
      setAlerts(data.alerts || []);
      setSummary(data.summary || EMPTY_SUMMARY);
      setScheduler(data.scheduler || null);
      setAssignableUsers(data.assignableUsers || []);
      setTotalItems(data.pagination?.totalItems ?? 0);
      setTotalPages(data.pagination?.totalPages ?? 1);
      setSelectedIds(new Set());
    } catch (err: any) {
      setError(err.message || 'Failed to load unified alerts');
    } finally {
      setLoading(false);
    }
  }, [buildQueryParams]);

  useEffect(() => {
    loadUnifiedAlerts();
  }, [loadUnifiedAlerts, refreshTrigger]);

  const handleManualEvaluate = async () => {
    if (!canMutate) return;
    try {
      setEvaluating(true);
      const res = await fetchJson<{ success: boolean; run: any }>('/api/alerts/evaluate', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || null,
          as_of_date: asOfDate,
        }),
      });
      const r = res.run;
      appToast.success(
        `Evaluated ${r.totalDetected} alert(s) (${r.deduplicatedAmcCount} AMC deduplicated, ${r.newAlerts} new, ${r.autoResolved} auto-resolved)`
      );
      await loadUnifiedAlerts();
    } catch (err: any) {
      appToast.error(err.message || 'Evaluation failed');
    } finally {
      setEvaluating(false);
    }
  };

  const handleQuickAcknowledge = async (alert: UnifiedAlertRecord) => {
    if (!canMutate) return;
    try {
      setQuickBusyId(alert.id);
      await fetchJson(`/api/alerts/${alert.id}/triage`, {
        method: 'PATCH',
        body: JSON.stringify({ workflow_status: 'ACKNOWLEDGED' }),
      });
      appToast.success(`Alert ALT-${alert.id} acknowledged`);
      await loadUnifiedAlerts();
    } catch (err: any) {
      appToast.error(err.message || 'Failed to acknowledge alert');
    } finally {
      setQuickBusyId(null);
    }
  };

  const handleQuickSnooze = async (alert: UnifiedAlertRecord) => {
    if (!canMutate) return;
    try {
      setQuickBusyId(alert.id);
      const isSnoozed = alert.workflow_status === 'SNOOZED';
      await fetchJson(`/api/alerts/${alert.id}/triage`, {
        method: 'PATCH',
        body: JSON.stringify(isSnoozed ? { workflow_status: 'OPEN' } : { workflow_status: 'SNOOZED', snooze_days: 30 }),
      });
      appToast.success(isSnoozed ? `ALT-${alert.id} restored to active queue` : `ALT-${alert.id} snoozed for 30 days`);
      await loadUnifiedAlerts();
    } catch (err: any) {
      appToast.error(err.message || 'Snooze action failed');
    } finally {
      setQuickBusyId(null);
    }
  };

  const handleBulkAction = async (action: 'ACKNOWLEDGE' | 'ASSIGN' | 'SNOOZE' | 'RESOLVE' | 'REOPEN') => {
    if (!canMutate || selectedIds.size === 0) return;
    if (action === 'ASSIGN' && !bulkAssigneeId) {
      appToast.error('Select an owner before bulk assigning');
      return;
    }
    try {
      setBulkBusy(true);
      const res = await fetchJson<{ success: boolean; updatedCount: number }>('/api/alerts/bulk-triage', {
        method: 'POST',
        body: JSON.stringify({
          alert_ids: Array.from(selectedIds),
          action,
          assigned_to_user_id: action === 'ASSIGN' ? Number(bulkAssigneeId) : undefined,
          snooze_days: action === 'SNOOZE' ? 30 : undefined,
        }),
      });
      appToast.success(`Updated ${res.updatedCount} alert(s)`);
      setSelectedIds(new Set());
      setBulkAssigneeId('');
      await loadUnifiedAlerts();
    } catch (err: any) {
      appToast.error(err.message || 'Bulk action failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const handleExport = (format: 'csv' | 'xlsx') => {
    setExportMenuOpen(false);
    const params = buildQueryParams(false);
    const ext = format === 'xlsx' ? 'xlsx' : 'csv';
    const url = `/api/alerts/unified/export.${ext}?${params.toString()}`;
    const filename = `InAsset_Unified_Alerts_${activeTab}_${asOfDate}.${ext}`;
    downloadAuthenticatedFile(url, filename).catch((err) => appToast.error(`Export failed: ${err.message}`));
  };

  const toggleSelectAllOnPage = () => {
    if (alerts.length === 0) return;
    if (selectedIds.size === alerts.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(alerts.map((a) => a.id)));
    }
  };

  const toggleSelectRow = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const triggerAssetDecommission = (assetId: number) => {
    const matched = assets.find((a) => a.id === assetId);
    if (matched && onOpenDisposalModal) onOpenDisposalModal(matched);
    else onSelectAsset(assetId);
  };

  const triggerAssetAmcRenewal = (assetId: number) => {
    const matched = assets.find((a) => a.id === assetId);
    if (matched && onOpenAmcRenewalModal) onOpenAmcRenewalModal(matched);
    else onSelectAsset(assetId);
  };

  const getContractTypeIcon = (contractType?: string) => {
    if (contractType === 'WAN_LINK') return Wifi;
    if (contractType === 'CLOUD_IAAS') return Cloud;
    if (contractType === 'LEASE') return Repeat;
    if (contractType === 'AMC') return ShieldCheck;
    return FileText;
  };

  const statusBadgeClass = (st: string) => {
    switch (st) {
      case 'ACKNOWLEDGED':
        return 'bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800';
      case 'IN_PROGRESS':
        return 'bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800';
      case 'SNOOZED':
        return 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700';
      case 'RESOLVED':
      case 'AUTO_RESOLVED':
        return 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
      default:
        return 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800';
    }
  };

  const tabs: Array<{ id: ConsoleTab; label: string; count: number; accent?: string }> = [
    { id: 'ALL', label: 'All Active', count: summary.activeTotal },
    { id: 'CONTRACT', label: 'Contracts & Leases', count: summary.byCategory.CONTRACT },
    { id: 'LIFECYCLE', label: 'End-of-Life (EOL)', count: summary.byCategory.LIFECYCLE },
    { id: 'AMC_WARRANTY', label: 'Standalone AMC & Warranty', count: summary.byCategory.AMC_WARRANTY },
    { id: 'MAINTENANCE', label: 'Maintenance & PM', count: summary.byCategory.MAINTENANCE },
    { id: 'COMPLIANCE', label: 'IT / Safety Compliance', count: summary.byCategory.COMPLIANCE },
    { id: 'SNOOZED', label: 'Snoozed', count: summary.snoozedCount },
    { id: 'RESOLVED', label: 'Resolved', count: summary.resolvedCount },
  ];

  const primaryCurrency = alerts[0]?.currency_code || 'INR';

  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
      {/* Unified Executive Header */}
      <div className="p-5 sm:p-6 border-b border-slate-200 dark:border-slate-800 bg-linear-to-r from-slate-900 via-indigo-950 to-slate-900 text-white">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2.5 flex-wrap">
              <div className="w-8 h-8 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-300">
                <ShieldAlert className="w-4 h-4" />
              </div>
              <h2 className="text-base font-bold tracking-tight text-white">
                Unified Alerts, Contracts &amp; SLA Operations Console
              </h2>
              {scheduler?.enabled && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/30 text-emerald-200">
                  <Activity className="w-3 h-3" />
                  Auto-Eval Every {scheduler.intervalMinutes}m · Last {formatShortTime(scheduler.lastRun?.created_at || scheduler.lastRun?.completedAt)}
                </span>
              )}
              {summary.deduplicatedAmcCount > 0 && (
                <span
                  className="inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-500/25 border border-indigo-400/35 text-indigo-200"
                  title="Per-asset AMC alerts covered by a Master AMC contract are automatically consolidated into the Master Contract alert"
                >
                  <Layers className="w-3 h-3" />
                  {summary.deduplicatedAmcCount} AMC Deduped
                </span>
              )}
            </div>
            <p className="text-xs text-slate-300 max-w-3xl">
              Single persistent queue uniting Master Contracts (WAN, Cloud, Lease Return/Renewal, Master AMC), Asset EOL, Standalone AMC/Warranty, Preventive Maintenance, and Endpoint Compliance with SLA tracking and audit trails.
            </p>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap shrink-0">
            {onOpenContracts && (
              <button
                type="button"
                onClick={onOpenContracts}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800/90 hover:bg-slate-700 border border-slate-700 rounded-lg text-xs font-semibold text-slate-200 transition cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5 text-indigo-300" />
                <span>Manage Contracts</span>
              </button>
            )}

            {canMutate && (
              <button
                type="button"
                onClick={handleManualEvaluate}
                disabled={evaluating}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800/90 hover:bg-slate-700 border border-slate-700 rounded-lg text-xs font-semibold text-slate-200 transition cursor-pointer disabled:opacity-50"
                title="Run immediate policy evaluation and SLA escalation sweep"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${evaluating ? 'animate-spin text-indigo-400' : ''}`} />
                <span>{evaluating ? 'Evaluating...' : 'Evaluate Now'}</span>
              </button>
            )}

            {/* WYSIWYG Export Dropdown */}
            <div className="relative" ref={exportMenuRef}>
              <button
                type="button"
                onClick={() => setExportMenuOpen((prev) => !prev)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-xs transition cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export View</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-80" />
              </button>
              {exportMenuOpen && (
                <div className="absolute right-0 mt-1.5 w-52 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl z-30 py-1.5 text-xs text-slate-700 dark:text-slate-200">
                  <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Matches Current Filters ({totalItems})
                  </div>
                  <button
                    type="button"
                    onClick={() => handleExport('csv')}
                    className="w-full text-left px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-between cursor-pointer"
                  >
                    <span>Download CSV</span>
                    <span className="font-mono text-[10px] text-slate-400">.csv</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExport('xlsx')}
                    className="w-full text-left px-3 py-2 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-between cursor-pointer"
                  >
                    <span>Download Excel Workbook</span>
                    <span className="font-mono text-[10px] text-slate-400">.xlsx</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 5-Card Executive KPI Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mt-5 pt-4 border-t border-slate-800/80">
          <div className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3">
            <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-400 block">
              Active Queue
            </span>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold font-mono text-white tabular-nums">{summary.activeTotal}</span>
              <span className="text-[10px] text-slate-400 font-mono">
                {summary.acknowledgedCount + summary.inProgressCount} triaged
              </span>
            </div>
          </div>

          <div className="bg-rose-950/40 border border-rose-800/60 rounded-xl p-3">
            <span className="text-[10px] uppercase tracking-wider font-semibold text-rose-300 block">
              Critical Urgency
            </span>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold font-mono text-rose-400 tabular-nums">{summary.criticalCount}</span>
              <span className="text-[10px] text-rose-300/80 font-mono">{summary.warningCount} warn</span>
            </div>
          </div>

          <div className="bg-amber-950/35 border border-amber-800/60 rounded-xl p-3">
            <span className="text-[10px] uppercase tracking-wider font-semibold text-amber-300 block">
              SLA Breached / Esc
            </span>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold font-mono text-amber-400 tabular-nums">
                {summary.slaBreachedCount}
              </span>
              <span className="text-[10px] text-amber-300/80 font-mono">{summary.escalatedCount} escalated</span>
            </div>
          </div>

          <div className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3">
            <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-400 block">
              Unassigned
            </span>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold font-mono text-sky-300 tabular-nums">{summary.unassignedCount}</span>
              <span className="text-[10px] text-slate-400 font-mono">needs owner</span>
            </div>
          </div>

          <div className="bg-indigo-950/45 border border-indigo-800/60 rounded-xl p-3 col-span-2 lg:col-span-1">
            <span className="text-[10px] uppercase tracking-wider font-semibold text-indigo-300 block">
              Contract Value at Risk
            </span>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-base font-bold font-mono text-white tabular-nums truncate">
                {formatCurrency(summary.contractAnnualValueAtRisk, primaryCurrency)}
              </span>
              <span className="text-[10px] text-indigo-300 font-mono shrink-0 ml-1">
                {summary.byCategory.CONTRACT} cnt
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Category Tabs */}
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 flex items-center gap-1.5 overflow-x-auto">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setPage(1);
              }}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 shrink-0 cursor-pointer ${
                active
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`text-[10px] px-1.5 py-0.2 rounded font-mono ${
                  active
                    ? 'bg-indigo-700 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Filters Toolbar */}
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5 text-xs">
        <div className="flex items-center gap-2 flex-wrap flex-1">
          <div className="relative flex-1 min-w-[210px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search asset, contract, vendor, custodian..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              className="w-full pl-8 pr-3 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
            />
          </div>

          <select
            value={severityFilter}
            onChange={(e) => {
              setSeverityFilter(e.target.value);
              setPage(1);
            }}
            className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200"
          >
            <option value="ALL">All Severities</option>
            <option value="CRITICAL">Critical</option>
            <option value="WARNING">Warning</option>
            <option value="UPCOMING">Upcoming</option>
          </select>

          {activeTab !== 'SNOOZED' && activeTab !== 'RESOLVED' && (
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200"
            >
              <option value="ACTIVE_ALL">All Active States</option>
              <option value="OPEN">Open (Unacknowledged)</option>
              <option value="ACKNOWLEDGED">Acknowledged</option>
              <option value="IN_PROGRESS">In Progress</option>
            </select>
          )}

          <select
            value={assigneeFilter}
            onChange={(e) => {
              setAssigneeFilter(e.target.value);
              setPage(1);
            }}
            className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200"
          >
            <option value="ALL">All Owners</option>
            <option value="UNASSIGNED">Unassigned</option>
            <option value="ME">Assigned to Me</option>
            {assignableUsers.map((u) => (
              <option key={u.id} value={u.id}>
                {u.display_name}
              </option>
            ))}
          </select>

          <select
            value={slaFilter}
            onChange={(e) => {
              setSlaFilter(e.target.value);
              setPage(1);
            }}
            className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200"
          >
            <option value="ALL">All SLA States</option>
            <option value="BREACHED">SLA Breached</option>
            <option value="ESCALATED">Escalated Only</option>
            <option value="ON_TRACK">Within SLA</option>
          </select>
        </div>

        {canMutate && alerts.length > 0 && (
          <button
            type="button"
            onClick={toggleSelectAllOnPage}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            {selectedIds.size === alerts.length ? (
              <CheckSquare className="w-3.5 h-3.5 text-indigo-600" />
            ) : (
              <Square className="w-3.5 h-3.5 text-slate-400" />
            )}
            <span>Select Page ({alerts.length})</span>
          </button>
        )}
      </div>

      {/* Bulk Triage Bar */}
      {canMutate && selectedIds.size > 0 && (
        <div className="px-4 py-2.5 bg-indigo-50 dark:bg-indigo-950/50 border-b border-indigo-200 dark:border-indigo-800 flex items-center justify-between gap-3 flex-wrap text-xs">
          <div className="font-semibold text-indigo-900 dark:text-indigo-200 flex items-center gap-2">
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>{selectedIds.size} alert(s) selected</span>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => handleBulkAction('ACKNOWLEDGE')}
              className="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              Acknowledge
            </button>
            <div className="flex items-center gap-1">
              <select
                value={bulkAssigneeId}
                onChange={(e) => setBulkAssigneeId(e.target.value)}
                className="px-2 py-1 rounded-md border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-slate-900 text-xs"
              >
                <option value="">Assign owner...</option>
                {assignableUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.display_name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={bulkBusy || !bulkAssigneeId}
                onClick={() => handleBulkAction('ASSIGN')}
                className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-white font-semibold cursor-pointer disabled:opacity-40"
              >
                Assign
              </button>
            </div>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => handleBulkAction('SNOOZE')}
              className="px-2.5 py-1 rounded-md bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold cursor-pointer"
            >
              Snooze 30d
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => handleBulkAction('RESOLVE')}
              className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold cursor-pointer"
            >
              Resolve
            </button>
            {(activeTab === 'SNOOZED' || activeTab === 'RESOLVED') && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => handleBulkAction('REOPEN')}
                className="px-2.5 py-1 rounded-md bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer"
              >
                Reopen
              </button>
            )}
          </div>
        </div>
      )}

      {/* Main Alerts List */}
      <div className="p-4 sm:p-5">
        {loading ? (
          <div className="py-16 flex flex-col items-center justify-center text-slate-400 text-xs">
            <Clock className="w-6 h-6 animate-spin text-indigo-600 dark:text-indigo-400 mb-2" />
            <span>Loading persistent alerts and SLA statuses...</span>
          </div>
        ) : error ? (
          <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        ) : alerts.length === 0 ? (
          <div className="py-12 text-center border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/50 dark:bg-slate-950/30">
            <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2" />
            <h4 className="text-sm font-bold text-slate-800 dark:text-slate-200">No Alerts Match Current Filters</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto mt-1">
              {activeTab === 'SNOOZED'
                ? 'No alerts are currently snoozed.'
                : activeTab === 'RESOLVED'
                ? 'No resolved alerts recorded for this scope.'
                : 'All contracts, assets, and endpoints in this view are within policy thresholds.'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {alerts.map((alert) => {
              const isCritical = alert.severity === 'CRITICAL';
              const isWarning = alert.severity === 'WARNING';
              const isContract = alert.source_type === 'CONTRACT';
              const meta = alert.metadata || {};
              const ContractIcon = isContract ? getContractTypeIcon(meta.contract_type) : null;
              const isSelected = selectedIds.has(alert.id);

              return (
                <div
                  key={alert.id}
                  className={`rounded-xl border p-4 transition-all ${
                    isSelected
                      ? 'border-indigo-400 dark:border-indigo-500 bg-indigo-50/30 dark:bg-indigo-950/20'
                      : isCritical
                      ? 'border-rose-200 dark:border-rose-900/70 bg-rose-50/15 dark:bg-rose-950/20 hover:bg-rose-50/35'
                      : isWarning
                      ? 'border-amber-200 dark:border-amber-900/60 bg-amber-50/15 dark:bg-amber-950/15 hover:bg-amber-50/30'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
                    {/* Left: Checkbox + Metadata + Title/Description */}
                    <div className="flex items-start gap-3 flex-1 min-w-0">
                      {canMutate && (
                        <button
                          type="button"
                          onClick={() => toggleSelectRow(alert.id)}
                          className="mt-1 text-slate-400 hover:text-indigo-600 shrink-0 cursor-pointer"
                          aria-label={`Select alert ${alert.id}`}
                        >
                          {isSelected ? (
                            <CheckSquare className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                          ) : (
                            <Square className="w-4 h-4" />
                          )}
                        </button>
                      )}

                      <div className="space-y-1.5 flex-1 min-w-0">
                        {/* Badges Line */}
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                              isCritical
                                ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-800'
                                : isWarning
                                ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                                : 'bg-sky-100 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-300 dark:border-sky-800'
                            }`}
                          >
                            {alert.severity}
                          </span>

                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${statusBadgeClass(
                              alert.workflow_status
                            )}`}
                          >
                            {alert.workflow_status.replace('_', ' ')}
                          </span>

                          <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-semibold">
                            {isContract ? `MASTER ${meta.contract_type || 'CONTRACT'}` : alert.category_group.replace('_', ' ')}
                          </span>

                          <span className="font-mono text-[11px] font-bold text-slate-800 dark:text-slate-200">
                            {meta.contract_number || meta.asset_number || `ALT-${alert.id}`}
                          </span>

                          {alert.sla_breached && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] font-bold">
                              <Flame className="w-2.5 h-2.5" />
                              SLA BREACHED
                            </span>
                          )}

                          {alert.escalation_level > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-600 text-white text-[10px] font-bold">
                              ESC L{alert.escalation_level}
                            </span>
                          )}

                          {alert.workflow_status === 'SNOOZED' && alert.snoozed_until && (
                            <span className="text-[10px] font-mono text-slate-500">
                              Snoozed until {alert.snoozed_until}
                            </span>
                          )}
                        </div>

                        {/* Title */}
                        <div className="flex items-center gap-2">
                          {ContractIcon && <ContractIcon className="w-4 h-4 text-indigo-500 shrink-0" />}
                          <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                            {alert.title}
                          </h4>
                        </div>

                        {/* Description */}
                        <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                          {alert.description}
                        </p>

                        {/* Context Strip: Site, Owner, Custodian, Deduplication, Audit Notes */}
                        <div className="flex items-center gap-3 flex-wrap text-[11px] text-slate-500 dark:text-slate-400 pt-0.5">
                          <span className="font-mono font-semibold text-slate-600 dark:text-slate-300">
                            {alert.company_code}
                          </span>
                          {meta.site_name && (
                            <span className="flex items-center gap-1">
                              <Building className="w-3 h-3 text-slate-400" />
                              {meta.site_name}
                            </span>
                          )}
                          {meta.custodian_name && (
                            <span>
                              Custodian: <strong className="text-slate-700 dark:text-slate-200">{meta.custodian_name}</strong>
                            </span>
                          )}
                          {isContract && Number(meta.annual_value) > 0 && (
                            <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                              {formatCurrency(meta.annual_value, alert.currency_code)}/yr
                            </span>
                          )}
                          {isContract && Number(meta.linked_assets_count) > 0 && (
                            <span className="inline-flex items-center gap-1 text-indigo-700 dark:text-indigo-300 font-semibold">
                              <Layers className="w-3 h-3" />
                              {meta.linked_assets_count} covered asset(s)
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1">
                            <UserCheck className="w-3 h-3 text-indigo-500" />
                            {alert.assigned_to_name ? (
                              <strong className="text-slate-700 dark:text-slate-200">{alert.assigned_to_name}</strong>
                            ) : (
                              <span className="italic text-slate-400">Unassigned</span>
                            )}
                          </span>
                          {!alert.sla_breached && alert.sla_hours_remaining !== null && alert.workflow_status !== 'RESOLVED' && alert.workflow_status !== 'AUTO_RESOLVED' && (
                            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-slate-500">
                              <CalendarClock className="w-3 h-3 text-slate-400" />
                              SLA {Math.max(0, alert.sla_hours_remaining)}h left
                            </span>
                          )}
                          {alert.audit_notes_count > 0 && (
                            <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300">
                              <MessageSquare className="w-3 h-3" />
                              {alert.audit_notes_count} note(s)
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Right: Metric + Quick Actions */}
                    <div className="flex flex-col sm:flex-row xl:flex-col items-start xl:items-end justify-between gap-2.5 xl:min-w-60 shrink-0 border-t xl:border-t-0 pt-3 xl:pt-0 border-slate-200 dark:border-slate-800">
                      <div className="text-left xl:text-right">
                        <span className="text-[10px] uppercase font-bold tracking-wider text-slate-400 block">
                          {alert.metric_label || 'Metric'}
                        </span>
                        <span
                          className={`font-mono text-sm font-extrabold ${
                            isCritical
                              ? 'text-rose-700 dark:text-rose-300'
                              : isWarning
                              ? 'text-amber-700 dark:text-amber-300'
                              : 'text-slate-800 dark:text-slate-200'
                          }`}
                        >
                          {alert.metric_value}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {canMutate && alert.workflow_status === 'OPEN' && (
                          <button
                            type="button"
                            disabled={quickBusyId === alert.id}
                            onClick={() => handleQuickAcknowledge(alert)}
                            className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
                          >
                            Acknowledge
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => setActiveAlert(alert)}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-slate-200 text-white dark:text-slate-900 text-xs font-semibold transition cursor-pointer"
                        >
                          Triage &amp; Audit
                        </button>

                        {/* Contextual Domain Shortcut */}
                        {isContract && onOpenContracts ? (
                          <button
                            type="button"
                            onClick={onOpenContracts}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-medium flex items-center gap-1 cursor-pointer"
                            title="Open Contract Workspace"
                          >
                            <FileText className="w-3.5 h-3.5 text-indigo-500" />
                            <span>Contracts</span>
                          </button>
                        ) : alert.asset_id && alert.action_type === 'DECOMMISSION' ? (
                          <button
                            type="button"
                            onClick={() => triggerAssetDecommission(alert.asset_id!)}
                            className="p-1.5 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 hover:bg-rose-100 cursor-pointer"
                            title="Initiate Decommission / Scrap"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ) : alert.asset_id && alert.action_type === 'RENEW_AMC' ? (
                          <button
                            type="button"
                            onClick={() => triggerAssetAmcRenewal(alert.asset_id!)}
                            className="p-1.5 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 hover:bg-amber-100 cursor-pointer"
                            title="Renew Standalone AMC"
                          >
                            <Wrench className="w-3.5 h-3.5" />
                          </button>
                        ) : null}

                        {!isContract && alert.asset_id && (
                          <button
                            type="button"
                            onClick={() => onSelectAsset(alert.asset_id!)}
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            title="Open Asset Detail"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {canMutate && alert.workflow_status !== 'RESOLVED' && alert.workflow_status !== 'AUTO_RESOLVED' && (
                          <button
                            type="button"
                            disabled={quickBusyId === alert.id}
                            onClick={() => handleQuickSnooze(alert)}
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                            title={alert.workflow_status === 'SNOOZED' ? 'Unsnooze alert' : 'Snooze for 30 days'}
                          >
                            <BellOff className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Server Pagination Footer */}
      <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 flex items-center justify-between gap-3 flex-wrap text-xs text-slate-600 dark:text-slate-400">
        <div>
          Showing{' '}
          <strong className="font-mono text-slate-900 dark:text-slate-100">
            {totalItems === 0 ? 0 : (page - 1) * pageSize + 1}–{Math.min(page * pageSize, totalItems)}
          </strong>{' '}
          of <strong className="font-mono text-slate-900 dark:text-slate-100">{totalItems}</strong> alert(s)
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span>Rows:</span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(1);
              }}
              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value={15}>15</option>
              <option value={20}>20</option>
              <option value={50}>50</option>
            </select>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="px-2 font-mono">
              {page} / {totalPages}
            </span>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="p-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Triage & Audit Slide-Over Drawer */}
      <AlertTriageDrawer
        alert={activeAlert}
        assignableUsers={assignableUsers}
        canMutate={canMutate}
        onClose={() => setActiveAlert(null)}
        onUpdated={() => {
          loadUnifiedAlerts();
        }}
        onOpenAsset={onSelectAsset}
        onOpenContracts={onOpenContracts}
        onTriggerDecommission={triggerAssetDecommission}
        onTriggerAmcRenewal={triggerAssetAmcRenewal}
      />
    </section>
  );
};
