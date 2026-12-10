import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Flame,
  Inbox,
  RefreshCw,
  Search,
  ShieldAlert,
  Wrench,
} from 'lucide-react';
import { fetchJson } from '../lib/api.ts';
import { Asset, InAssetAppId, User } from '../types/inasset.ts';
import { EditionProfile } from '../../shared/editionProfile.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import {
  EnterpriseButton,
  EnterpriseEmptyState,
  EnterpriseErrorState,
  EnterpriseLoadingState,
  EnterpriseSurface,
  EnterpriseTabs,
} from '../components/ui/EnterprisePrimitives.tsx';
import { UnifiedAlertsConsole } from '../components/alerts/UnifiedAlertsConsole.tsx';
import { AutomationIntegrationsPanel } from '../components/automation/AutomationIntegrationsPanel.tsx';

export type ActionCentreCategory = 'ALL' | 'APPROVALS' | 'ALERTS' | 'OPERATIONS' | 'COMPLIANCE';
export type ActionCentrePriority = 'ALL' | 'CRITICAL' | 'HIGH' | 'NORMAL';

interface ActionCentreItem {
  id: string;
  category: 'ALERTS' | 'APPROVALS' | 'OPERATIONS' | 'COMPLIANCE';
  sourceType: string;
  module: string;
  appId: InAssetAppId;
  targetTab: string;
  priority: 'CRITICAL' | 'HIGH' | 'NORMAL';
  status: string;
  title: string;
  subtitle: string;
  companyId: number | null;
  companyCode: string | null;
  assetId: number | null;
  dueDate: string | null;
  slaBreached: boolean;
  actionLabel: string;
  createdAt: string;
}

interface ActionCentreApiResponse {
  asOfDate: string;
  edition: EditionProfile;
  summary: {
    edition: string;
    editionLabel: string;
    totalOpenItems: number;
    pendingApprovalsCount: number;
    criticalAlertsCount: number;
    slaBreachedCount: number;
    operationsQueueCount: number;
    complianceQueueCount: number;
    byCategory: Record<'ALERTS' | 'APPROVALS' | 'OPERATIONS' | 'COMPLIANCE', number>;
    byModule: Array<{
      appId: InAssetAppId;
      label: string;
      count: number;
      criticalCount: number;
    }>;
  };
  items: ActionCentreItem[];
}

interface ActionCentreViewProps {
  assets: Asset[];
  currentUser: User | null;
  selectedCompanyId?: number | null;
  asOfDate: string;
  edition?: EditionProfile;
  refreshTrigger?: number;
  onSelectAsset: (assetId: number) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onNavigateTab: (tab: string) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenContracts?: () => void;
}

function getCategoryIcon(category: ActionCentreItem['category']) {
  switch (category) {
    case 'APPROVALS':
      return ClipboardCheck;
    case 'ALERTS':
      return BellRing;
    case 'OPERATIONS':
      return Wrench;
    case 'COMPLIANCE':
      return ShieldAlert;
    default:
      return Inbox;
  }
}

function getCategoryBadgeStyle(category: ActionCentreItem['category']): string {
  switch (category) {
    case 'APPROVALS':
      return 'bg-amber-100/80 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800';
    case 'ALERTS':
      return 'bg-rose-100/80 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 border-rose-200 dark:border-rose-800';
    case 'OPERATIONS':
      return 'bg-sky-100/80 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800';
    case 'COMPLIANCE':
      return 'bg-emerald-100/80 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
    default:
      return 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700';
  }
}

export const ActionCentreView: React.FC<ActionCentreViewProps> = ({
  assets,
  currentUser,
  selectedCompanyId,
  asOfDate,
  edition,
  refreshTrigger = 0,
  onSelectAsset,
  onOpenApp,
  onNavigateTab,
  onOpenDisposalModal,
  onOpenAmcRenewalModal,
  onOpenContracts,
}) => {
  const [viewMode, setViewMode] = useState<'inbox' | 'alerts-console' | 'automation'>('inbox');
  const [categoryFilter, setCategoryFilter] = useState<ActionCentreCategory>('ALL');
  const [priorityFilter, setPriorityFilter] = useState<ActionCentrePriority>('ALL');
  const [moduleFilter, setModuleFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [data, setData] = useState<ActionCentreApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadActionCentre = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (asOfDate) params.set('as_of_date', asOfDate);
      const payload = await fetchJson<ActionCentreApiResponse>(
        `/api/alerts/action-centre?${params.toString()}`
      );
      setData(payload);
    } catch (err: any) {
      setError(err?.message || 'Failed to load unified Action Centre feed.');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, asOfDate]);

  useEffect(() => {
    loadActionCentre();
  }, [loadActionCentre, refreshTrigger]);

  const filteredItems = useMemo(() => {
    const items = data?.items || [];
    const q = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (categoryFilter !== 'ALL' && item.category !== categoryFilter) return false;
      if (priorityFilter !== 'ALL' && item.priority !== priorityFilter) return false;
      if (moduleFilter !== 'ALL' && item.appId !== moduleFilter) return false;
      if (q) {
        const hay = `${item.title} ${item.subtitle} ${item.module} ${item.companyCode || ''} ${item.status}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, categoryFilter, priorityFilter, moduleFilter, searchQuery]);

  const openActionItem = (item: ActionCentreItem) => {
    if (onOpenApp) {
      onOpenApp(item.appId, item.targetTab);
      return;
    }
    if (item.appId === 'operations') {
      onNavigateTab(item.targetTab);
    } else if (item.assetId) {
      onSelectAsset(item.assetId);
    }
  };

  const summary = data?.summary;
  const activeEdition = data?.edition || edition;

  return (
    <div className="space-y-5 pb-10">
      <InAssetPageHeader
        title="Action Centre & Approvals"
        description="Centralized exception queue, Maker-Checker approvals, operational work queues, and SLA notifications filtered by your RBAC scope and edition."
        asOfDate={asOfDate}
        badge={
          summary
            ? {
                label: `${summary.totalOpenItems} Open Items`,
                tone: summary.slaBreachedCount > 0 ? 'rose' : summary.totalOpenItems > 0 ? 'amber' : 'emerald',
              }
            : undefined
        }
        actions={
          <div className="flex items-center gap-2">
            {activeEdition && (
              <span className="hidden sm:inline-flex items-center rounded-md border ap-divider px-2.5 py-1 text-[11px] font-semibold ap-text-muted">
                Edition: {activeEdition.name}
              </span>
            )}
            <EnterpriseButton
              variant="secondary"
              size="sm"
              icon={RefreshCw}
              loading={loading}
              onClick={loadActionCentre}
            >
              Refresh Queue
            </EnterpriseButton>
          </div>
        }
      />

      <EnterpriseTabs
        ariaLabel="Action Centre views"
        activeId={viewMode}
        onChange={(id) => setViewMode(id as 'inbox' | 'alerts-console' | 'automation')}
        items={[
          {
            id: 'inbox',
            label: 'Unified Inbox & Approvals',
            count: summary ? summary.totalOpenItems : undefined,
          },
          {
            id: 'alerts-console',
            label: 'Operational Alerts Console',
            count: summary ? summary.byCategory.ALERTS : undefined,
          },
          {
            id: 'automation',
            label: 'Notification Rules & Webhooks',
          },
        ]}
      />

      {viewMode === 'inbox' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs overflow-hidden">
          {/* Executive Slate Header + 5-Card KPI Strip (Aligned with Operational Alerts Console) */}
          <div className="bg-slate-900 dark:bg-slate-950 text-white px-5 py-4 border-b border-slate-800">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shrink-0">
                  <Inbox className="w-5 h-5 text-indigo-300" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-base font-bold tracking-tight">
                      Unified Inbox &amp; Approval Command Queue
                    </h3>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-indigo-500/25 text-indigo-200 border border-indigo-400/30">
                      {summary?.byModule.length ?? 0} Active Modules
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Live SLA-sorted queue spanning Maker-Checker closes, procurement PRs, ITAM/EAM workflows, expiring contracts, and compliance verifications.
                  </p>
                </div>
              </div>

              {(categoryFilter !== 'ALL' || priorityFilter !== 'ALL' || moduleFilter !== 'ALL' || searchQuery) && (
                <button
                  type="button"
                  onClick={() => {
                    setCategoryFilter('ALL');
                    setPriorityFilter('ALL');
                    setModuleFilter('ALL');
                    setSearchQuery('');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 cursor-pointer shrink-0"
                >
                  Reset Active Filters
                </button>
              )}
            </div>

            {/* 5-Card Executive KPI Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mt-4 pt-4 border-t border-slate-800/80">
              <button
                type="button"
                onClick={() => {
                  setCategoryFilter('ALL');
                  setPriorityFilter('ALL');
                }}
                className="text-left bg-slate-800/60 hover:bg-slate-800 border border-slate-700/60 rounded-xl p-3 transition cursor-pointer"
              >
                <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-400 block">
                  Total Open Queue
                </span>
                <div className="flex items-baseline justify-between mt-1">
                  <span className="text-xl font-bold font-mono text-white tabular-nums">
                    {summary?.totalOpenItems ?? 0}
                  </span>
                  <span className="text-[10px] text-slate-400 font-mono">
                    {filteredItems.length} shown
                  </span>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCategoryFilter(categoryFilter === 'APPROVALS' ? 'ALL' : 'APPROVALS')}
                className="text-left bg-amber-950/35 hover:bg-amber-950/50 border border-amber-800/60 rounded-xl p-3 transition cursor-pointer"
              >
                <span className="text-[10px] uppercase tracking-wider font-semibold text-amber-300 block">
                  Pending Approvals
                </span>
                <div className="flex items-baseline justify-between mt-1">
                  <span className="text-xl font-bold font-mono text-amber-400 tabular-nums">
                    {summary?.pendingApprovalsCount ?? 0}
                  </span>
                  <span className="text-[10px] text-amber-300/80 font-mono">sign-off</span>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setPriorityFilter(priorityFilter === 'CRITICAL' ? 'ALL' : 'CRITICAL')}
                className="text-left bg-rose-950/40 hover:bg-rose-950/55 border border-rose-800/60 rounded-xl p-3 transition cursor-pointer"
              >
                <span className="text-[10px] uppercase tracking-wider font-semibold text-rose-300 block">
                  Critical / SLA Breach
                </span>
                <div className="flex items-baseline justify-between mt-1">
                  <span className="text-xl font-bold font-mono text-rose-400 tabular-nums">
                    {summary?.criticalAlertsCount ?? 0}
                  </span>
                  <span className="text-[10px] text-rose-300/80 font-mono">
                    {summary?.slaBreachedCount ?? 0} overdue SLA
                  </span>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCategoryFilter(categoryFilter === 'OPERATIONS' ? 'ALL' : 'OPERATIONS')}
                className="text-left bg-sky-950/35 hover:bg-sky-950/50 border border-sky-800/60 rounded-xl p-3 transition cursor-pointer"
              >
                <span className="text-[10px] uppercase tracking-wider font-semibold text-sky-300 block">
                  Operations Queue
                </span>
                <div className="flex items-baseline justify-between mt-1">
                  <span className="text-xl font-bold font-mono text-sky-400 tabular-nums">
                    {summary?.operationsQueueCount ?? 0}
                  </span>
                  <span className="text-[10px] text-sky-300/80 font-mono">ITAM &amp; EAM</span>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCategoryFilter(categoryFilter === 'COMPLIANCE' ? 'ALL' : 'COMPLIANCE')}
                className="text-left bg-emerald-950/35 hover:bg-emerald-950/50 border border-emerald-800/60 rounded-xl p-3 transition cursor-pointer col-span-2 lg:col-span-1"
              >
                <span className="text-[10px] uppercase tracking-wider font-semibold text-emerald-300 block">
                  Compliance &amp; AMCs
                </span>
                <div className="flex items-baseline justify-between mt-1">
                  <span className="text-xl font-bold font-mono text-emerald-400 tabular-nums">
                    {summary?.complianceQueueCount ?? 0}
                  </span>
                  <span className="text-[10px] text-emerald-300/80 font-mono">audits &amp; expiry</span>
                </div>
              </button>
            </div>
          </div>

          {/* Category Tabs Bar */}
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 flex items-center gap-1.5 overflow-x-auto">
            {(
              [
                { id: 'ALL', label: 'All Actions', count: summary?.totalOpenItems ?? 0 },
                { id: 'APPROVALS', label: 'Approvals', count: summary?.byCategory.APPROVALS ?? 0 },
                { id: 'ALERTS', label: 'Lifecycle Alerts', count: summary?.byCategory.ALERTS ?? 0 },
                { id: 'OPERATIONS', label: 'Operations & Work Orders', count: summary?.byCategory.OPERATIONS ?? 0 },
                { id: 'COMPLIANCE', label: 'Compliance & Audits', count: summary?.byCategory.COMPLIANCE ?? 0 },
              ] as Array<{ id: ActionCentreCategory; label: string; count: number }>
            ).map((pill) => {
              const active = categoryFilter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setCategoryFilter(pill.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 shrink-0 cursor-pointer ${
                    active
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <span>{pill.label}</span>
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded font-mono ${
                      active
                        ? 'bg-indigo-700 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {pill.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Filters Toolbar */}
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex items-center gap-2 flex-wrap flex-1">
              <div className="relative flex-1 min-w-[220px] max-w-xs">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title, module, company, status..."
                  aria-label="Filter action centre items"
                  className="w-full pl-8 pr-3 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
                />
              </div>

              <select
                value={priorityFilter}
                onChange={(e) => setPriorityFilter(e.target.value as ActionCentrePriority)}
                aria-label="Filter by priority"
                className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200"
              >
                <option value="ALL">All Priorities</option>
                <option value="CRITICAL">Critical Only</option>
                <option value="HIGH">High Priority</option>
                <option value="NORMAL">Normal</option>
              </select>

              {summary?.byModule && summary.byModule.length > 0 && (
                <select
                  value={moduleFilter}
                  onChange={(e) => setModuleFilter(e.target.value)}
                  aria-label="Filter by module"
                  className="px-2.5 py-1.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg text-xs text-slate-700 dark:text-slate-200"
                >
                  <option value="ALL">All Modules ({summary.byModule.length})</option>
                  {summary.byModule.map((mod) => (
                    <option key={mod.appId} value={mod.appId}>
                      {mod.label} ({mod.count})
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              Showing {filteredItems.length} of {summary?.totalOpenItems ?? filteredItems.length} item(s)
            </div>
          </div>

          {/* Tinted Card Feed Body (matching Operational Alerts Console style) */}
          <div className="p-4 sm:p-5">
            {loading && !data ? (
              <EnterpriseLoadingState label="Aggregating cross-module action queue..." />
            ) : error ? (
              <EnterpriseErrorState
                title="Unable to load Action Centre"
                message={error}
                onRetry={loadActionCentre}
              />
            ) : filteredItems.length === 0 ? (
              <EnterpriseSurface subtle>
                <EnterpriseEmptyState
                  icon={CheckCircle2}
                  title="No pending actions match your filter"
                  description="All approvals, alerts, and operational exceptions in your authorized scope are clear."
                  action={
                    categoryFilter !== 'ALL' || priorityFilter !== 'ALL' || moduleFilter !== 'ALL' || searchQuery ? (
                      <EnterpriseButton
                        size="sm"
                        onClick={() => {
                          setCategoryFilter('ALL');
                          setPriorityFilter('ALL');
                          setModuleFilter('ALL');
                          setSearchQuery('');
                        }}
                      >
                        Clear Filters
                      </EnterpriseButton>
                    ) : undefined
                  }
                />
              </EnterpriseSurface>
            ) : (
              <div className="space-y-3">
                {filteredItems.map((item) => {
                  const Icon = getCategoryIcon(item.category);
                  const isCritical = item.priority === 'CRITICAL' || item.slaBreached;
                  const isHigh = !isCritical && (item.priority === 'HIGH' || item.category === 'APPROVALS');

                  return (
                    <div
                      key={item.id}
                      className={`rounded-xl border p-4 transition-all ${
                        isCritical
                          ? 'border-rose-200 dark:border-rose-900/70 bg-rose-50/15 dark:bg-rose-950/20 hover:bg-rose-50/35'
                          : isHigh
                          ? 'border-amber-200 dark:border-amber-900/60 bg-amber-50/15 dark:bg-amber-950/15 hover:bg-amber-50/30'
                          : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                      }`}
                    >
                      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3.5">
                        <div className="flex items-start gap-3 flex-1 min-w-0">
                          <div
                            className={`mt-0.5 p-2 rounded-lg border shrink-0 ${
                              isCritical
                                ? 'bg-rose-100/70 dark:bg-rose-950/60 border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400'
                                : isHigh
                                ? 'bg-amber-100/70 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800 text-amber-600 dark:text-amber-400'
                                : 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400'
                            }`}
                          >
                            <Icon className="w-4 h-4" />
                          </div>

                          <div className="space-y-1.5 flex-1 min-w-0">
                            {/* Badges Row */}
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                                  isCritical
                                    ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 border-rose-300 dark:border-rose-800'
                                    : item.priority === 'HIGH'
                                    ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                                    : 'bg-sky-100 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-300 dark:border-sky-800'
                                }`}
                              >
                                {item.priority}
                              </span>

                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${getCategoryBadgeStyle(
                                  item.category
                                )}`}
                              >
                                {item.category}
                              </span>

                              <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-semibold">
                                {item.module}
                              </span>

                              {item.companyCode && (
                                <span className="font-mono text-[10px] font-bold text-slate-600 dark:text-slate-300 px-1.5 py-0.5 rounded bg-slate-100/80 dark:bg-slate-800/80">
                                  {item.companyCode}
                                </span>
                              )}

                              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 text-[10px] font-mono uppercase">
                                {item.status.replace(/_/g, ' ')}
                              </span>

                              {item.slaBreached && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] font-bold">
                                  <Flame className="w-2.5 h-2.5" />
                                  SLA BREACHED
                                </span>
                              )}
                            </div>

                            {/* Title & Subtitle */}
                            <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                              {item.title}
                            </h4>
                            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed line-clamp-2">
                              {item.subtitle}
                            </p>

                            {/* Metadata Context Line */}
                            <div className="flex items-center gap-3 flex-wrap text-[11px] text-slate-500 dark:text-slate-400 pt-0.5">
                              {item.dueDate && (
                                <span className="inline-flex items-center gap-1 font-mono">
                                  <Clock className="w-3 h-3" />
                                  Due {item.dueDate}
                                </span>
                              )}
                              <span className="font-mono text-[10px] uppercase text-slate-400">
                                Source: {item.sourceType.replace(/_/g, ' ')}
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* Actions */}
                        <div className="flex items-center gap-2 shrink-0 xl:ml-4">
                          {item.assetId && (
                            <EnterpriseButton
                              size="sm"
                              variant="ghost"
                              onClick={() => onSelectAsset(item.assetId!)}
                            >
                              Asset 360
                            </EnterpriseButton>
                          )}
                          <button
                            type="button"
                            onClick={() => openActionItem(item)}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white shadow-xs transition cursor-pointer ${
                              isCritical
                                ? 'bg-rose-600 hover:bg-rose-700'
                                : isHigh
                                ? 'bg-amber-600 hover:bg-amber-700'
                                : 'bg-indigo-600 hover:bg-indigo-700'
                            }`}
                          >
                            <span>{item.actionLabel}</span>
                            <ArrowRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {viewMode === 'alerts-console' && (
        <UnifiedAlertsConsole
          asOfDate={asOfDate}
          selectedCompanyId={selectedCompanyId}
          domain="ALL"
          assets={assets}
          currentUser={currentUser}
          onSelectAsset={onSelectAsset}
          onOpenDisposalModal={onOpenDisposalModal}
          onOpenAmcRenewalModal={onOpenAmcRenewalModal}
          onOpenContracts={onOpenContracts}
          refreshTrigger={refreshTrigger}
        />
      )}

      {viewMode === 'automation' && (
        <AutomationIntegrationsPanel
          selectedCompanyId={selectedCompanyId}
          currentUser={currentUser}
          defaultSubTab="rules"
        />
      )}
    </div>
  );
};
