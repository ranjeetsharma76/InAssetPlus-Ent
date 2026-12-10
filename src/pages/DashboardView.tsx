import React, { useMemo } from 'react';
import { Asset, InAssetAppId, User } from '../types/inasset.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { DashboardAnalyticsCharts } from '../components/DashboardAnalyticsCharts.tsx';
import {
  Boxes,
  AlertTriangle,
  Clock,
  PlusCircle,
  BarChart3,
  CheckCircle2,
  ShieldCheck,
  ChevronRight,
  Hourglass,
  Layers,
  ArrowRight,
  UserCheck,
  Laptop,
  Factory,
} from 'lucide-react';

interface DashboardViewProps {
  assets: Asset[];
  summaryData: any;
  currentUser: User | null;
  onNavigateTab: (tab: string) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset: (assetId: number) => void;
  onOpenRegisterModal: () => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  selectedCompanyId?: number | null;
  asOfDate: string;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  assets,
  currentUser,
  onNavigateTab,
  onOpenApp,
  onSelectAsset,
  onOpenRegisterModal,
  asOfDate,
}) => {
  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  // Active fleet (excluding disposed)
  const activeFleet = useMemo(() => assets.filter((a) => a.status !== 'DISPOSED'), [assets]);
  const inUseCount = useMemo(() => activeFleet.filter((a) => a.status === 'IN_USE').length, [activeFleet]);
  const inStockCount = useMemo(() => activeFleet.filter((a) => a.status === 'IN_STOCK').length, [activeFleet]);
  const inRepairCount = useMemo(() => activeFleet.filter((a) => a.status === 'IN_REPAIR').length, [activeFleet]);

  // Warranties & AMCs expiring in 30 days
  const warrantyExpiring = useMemo(
    () => activeFleet.filter((a) => typeof a.warrantyDaysRemaining === 'number' && a.warrantyDaysRemaining >= 0 && a.warrantyDaysRemaining <= 30),
    [activeFleet]
  );
  const amcExpiring = useMemo(
    () => activeFleet.filter((a) => typeof a.amcDaysRemaining === 'number' && a.amcDaysRemaining >= 0 && a.amcDaysRemaining <= 30),
    [activeFleet]
  );

  // Distinct Categories
  const distinctCategories = useMemo(() => {
    const map = new Map<number, string>();
    activeFleet.forEach((a) => {
      if (a.category_id && a.category_name) map.set(a.category_id, a.category_name);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [activeFleet]);

  // Compute 4 Age Cohorts for Summarized View
  const ageData = useMemo(() => {
    const asOfTime = new Date(asOfDate).getTime();
    const c1 = { id: 'UNDER_1', label: 'Less than 1 Year', color: '#10b981', count: 0, cost: 0 };
    const c2 = { id: '1_TO_3', label: '1 – 3 Years', color: '#3b82f6', count: 0, cost: 0 };
    const c3 = { id: '3_TO_5', label: '3 – 5 Years', color: '#f59e0b', count: 0, cost: 0 };
    const c4 = { id: 'OVER_5', label: 'More than 5 Years', color: '#ef4444', count: 0, cost: 0 };

    let totalCost = 0;
    for (const a of activeFleet) {
      const acqDate = a.acquisition_date || '2023-01-01';
      const ageDays = Math.max(0, Math.floor((asOfTime - new Date(acqDate).getTime()) / (1000 * 60 * 60 * 24)));
      const ageYears = ageDays / 365.25;
      const cost = Number(a.acquisition_cost) || 0;
      totalCost += cost;

      if (ageYears < 1) {
        c1.count++;
        c1.cost += cost;
      } else if (ageYears < 3) {
        c2.count++;
        c2.cost += cost;
      } else if (ageYears < 5) {
        c3.count++;
        c3.cost += cost;
      } else {
        c4.count++;
        c4.cost += cost;
      }
    }

    const total = activeFleet.length;
    const primeCount = c1.count + c2.count;
    const primePct = total > 0 ? Math.round((primeCount / total) * 100) : 0;

    return {
      totalCost,
      kpis: {
        totalAssets: total,
        activeAssets: inUseCount,
        primePct,
        agingAssets: c3.count,
        eolCandidates: c4.count,
      },
      cohorts: [
        { ...c1, percentage: total > 0 ? Math.round((c1.count / total) * 100) : 0 },
        { ...c2, percentage: total > 0 ? Math.round((c2.count / total) * 100) : 0 },
        { ...c3, percentage: total > 0 ? Math.round((c3.count / total) * 100) : 0 },
        { ...c4, percentage: total > 0 ? Math.round((c4.count / total) * 100) : 0 },
      ],
    };
  }, [activeFleet, asOfDate, inUseCount]);

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Executive Fleet & Asset Dashboard"
        badge={{ label: 'Executive Overview', tone: 'indigo' }}
        description="Operational fleet readiness, age-wise lifecycle distribution, and real-time portfolio valuation."
        asOfDate={asOfDate}
        actions={
          <>
            <button
              onClick={() => onNavigateTab('catalog')}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Asset Catalog</span>
            </button>

            <button
              onClick={() => onNavigateTab('reports')}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <BarChart3 className="w-4 h-4 text-slate-600 dark:text-slate-400" />
              <span>Reports Centre</span>
            </button>

            {currentUser?.role_code !== 'Viewer' && (
              <button
                onClick={onOpenRegisterModal}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition font-semibold text-xs shadow-xs cursor-pointer"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Register New Asset</span>
              </button>
            )}
          </>
        }
      />

      {/* ========================================================= */}
      {/* ROW 1: 5 EXECUTIVE KPI CARDS                              */}
      {/* ========================================================= */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3.5">
        {/* Total Assets */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-w-0">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 truncate">Total Assets</span>
            <div className="w-7 h-7 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <Boxes className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">{ageData.kpis.totalAssets}</div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">Total registered fleet</div>
          </div>
        </div>

        {/* Active Assets */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-w-0">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 truncate">Active Assets</span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <UserCheck className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono">{ageData.kpis.activeAssets}</div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">{inStockCount} in storage pool</div>
          </div>
        </div>

        {/* Prime Operational % */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-w-0">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 truncate">Prime Operational</span>
            <div className="w-7 h-7 rounded-lg bg-blue-50 dark:bg-blue-950/45 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-blue-600 dark:text-blue-400 font-mono">{ageData.kpis.primePct}%</div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">Aged &lt; 3 years</div>
          </div>
        </div>

        {/* Aging Assets */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-w-0">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 truncate">Aging Assets</span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 dark:bg-amber-950/45 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <Clock className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 font-mono">{ageData.kpis.agingAssets}</div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">3–5 year vintage bracket</div>
          </div>
        </div>

        {/* EOL Candidates */}
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between min-w-0 sm:col-span-2 md:col-span-1">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 truncate">EOL Candidates</span>
            <div className="w-7 h-7 rounded-lg bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-rose-600 dark:text-rose-400 font-mono">{ageData.kpis.eolCandidates}</div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">&gt; 5 years vintage</div>
          </div>
        </div>
      </div>

      {/* ========================================================= */}
      {/* DOMAIN ROLLUP STRIP: ITAM vs. EAM SPECIALIZED MODULES     */}
      {/* ========================================================= */}
      {onOpenApp && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          {(() => {
            const itamFleet = activeFleet.filter((a) => (a.asset_domain || 'ITAM') === 'ITAM');
            const eamFleet = activeFleet.filter((a) => a.asset_domain === 'EAM');
            const itamCost = itamFleet.reduce((s, a) => s + (Number(a.acquisition_cost) || 0), 0);
            const eamCost = eamFleet.reduce((s, a) => s + (Number(a.acquisition_cost) || 0), 0);
            return (
              <>
                <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 px-4 py-3.5 flex items-center justify-between gap-3 flex-wrap shadow-xs">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                      <Laptop className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                        ITAM — IT Hardware &amp; Software
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
                        {itamFleet.length} active endpoints · {formatINR(itamCost)} gross value
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => onOpenApp('itam', 'itam-software')}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer"
                    >
                      SAM Licenses
                    </button>
                    <button
                      onClick={() => onOpenApp('itam', 'itam-overview')}
                      className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold transition cursor-pointer"
                    >
                      <span>Open ITAM</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 px-4 py-3.5 flex items-center justify-between gap-3 flex-wrap shadow-xs">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                      <Factory className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                        EAM — Facilities, Machinery &amp; Plant
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
                        {eamFleet.length} physical assets · {formatINR(eamCost)} gross value
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => onOpenApp('eam', 'eam-meters')}
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer"
                    >
                      PM &amp; Safety
                    </button>
                    <button
                      onClick={() => onOpenApp('eam', 'eam-overview')}
                      className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold transition cursor-pointer"
                    >
                      <span>Open EAM</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </>
            );
          })()}
        </div>
      )}

      {/* ========================================================= */}
      {/* ROW 2: INTERACTIVE PORTFOLIO VISUALIZATIONS (RECHARTS)    */}
      {/* ========================================================= */}
      <DashboardAnalyticsCharts
        assets={assets}
        asOfDate={asOfDate}
        onNavigateTab={onNavigateTab}
      />

      {/* ========================================================= */}
      {/* ROW 3: ASSET AGE & LIFECYCLE (Summarized Cohorts + Meter) */}
      {/* ========================================================= */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-4 sm:p-6 space-y-4 min-w-0">
        <div className="flex items-center justify-between flex-wrap gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <Hourglass className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">
                  Asset Age & Lifecycle Overview
                </h3>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold font-mono">
                  {activeFleet.length} Units
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Summary of active hardware lifecycle cohorts and vintage maturity
              </p>
            </div>
          </div>

          {/* Action linking to dedicated Asset Age & Lifecycle dashboard */}
          <button
            onClick={() => onNavigateTab('age-lifecycle')}
            className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 rounded-lg text-xs font-semibold border border-indigo-200 dark:border-indigo-800/70 transition cursor-pointer shadow-2xs shrink-0"
          >
            <span>View Detailed Analysis</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* 4 Summarized Cohorts Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {ageData.cohorts.map((cohort) => (
            <div
              key={cohort.id}
              onClick={() => onNavigateTab('age-lifecycle')}
              className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-slate-900 dark:text-slate-100 text-xs">{cohort.label}</span>
                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: cohort.color }}></span>
                </div>
                <div className="text-xl font-black text-slate-900 dark:text-slate-100 font-mono">
                  {cohort.count} <span className="text-xs font-semibold text-slate-400">({cohort.percentage}%)</span>
                </div>
                {/* Progress bar */}
                <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full my-2 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{ width: `${cohort.percentage}%`, backgroundColor: cohort.color }}
                  ></div>
                </div>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono pt-1 border-t border-slate-200/60 dark:border-slate-800 flex justify-between">
                <span>Capital Value:</span>
                <span className="font-bold text-slate-800 dark:text-slate-200">{formatINR(cohort.cost)}</span>
              </div>
            </div>
          ))}
        </div>

        {/* Simplified Fleet Vintage Composition Meter */}
        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-100 dark:border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 font-semibold">
            <span>Fleet Vintage Composition</span>
            <span className="font-mono text-slate-500 dark:text-slate-400 text-[11px]">
              Total Fleet Capital Spend: {formatINR(ageData.totalCost)}
            </span>
          </div>
          <div className="w-full h-2.5 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden flex">
            {ageData.cohorts.map((c) => {
              if (c.percentage === 0) return null;
              return (
                <div
                  key={c.id}
                  style={{ width: `${c.percentage}%`, backgroundColor: c.color }}
                  title={`${c.label}: ${c.count} units (${c.percentage}%)`}
                  className="h-full first:rounded-l-full last:rounded-r-full transition-all"
                ></div>
              );
            })}
          </div>
          <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 pt-0.5 flex-wrap gap-2">
            {ageData.cohorts.map((c) => (
              <div key={c.id} className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: c.color }}></span>
                <span>{c.label}: <strong>{c.count}</strong> ({c.percentage}%)</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ========================================================= */}
      {/* ROW 3: CATEGORY DISTRIBUTION & 30-DAY URGENCY ALERTS      */}
      {/* ========================================================= */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch min-w-0">
        {/* Left Section: High-Level Category Distribution */}
        <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight">Category Distribution</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">Category-wise breakdown and contribution</p>
              </div>
              <button
                onClick={() => onNavigateTab('assets')}
                className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 flex items-center gap-1 cursor-pointer"
              >
                <span>Asset Register</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="space-y-3 pt-2 max-h-72 overflow-y-auto pr-1">
              {distinctCategories.length === 0 ? (
                <div className="py-8 text-center text-slate-400 text-xs">No active categories found.</div>
              ) : (
                distinctCategories.map((cat) => {
                  const catAssets = activeFleet.filter((a) => a.category_id === cat.id);
                  const catCost = catAssets.reduce((sum, a) => sum + (Number(a.acquisition_cost) || 0), 0);
                  const pct = activeFleet.length > 0 ? Math.round((catAssets.length / activeFleet.length) * 100) : 0;

                  return (
                    <div key={cat.id} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">{cat.name}</span>
                        <span className="font-mono text-slate-500 dark:text-slate-400 text-[11px]">
                          {catAssets.length} Units ({pct}%) • {formatINR(catCost)}
                        </span>
                      </div>
                      <div className="w-full bg-slate-100 dark:bg-slate-800 h-2 rounded-full overflow-hidden">
                        <div
                          className="bg-indigo-600 h-2 rounded-full transition-all duration-300"
                          style={{ width: `${pct}%` }}
                        ></div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Total Categories: <strong className="text-slate-800 dark:text-slate-200">{distinctCategories.length}</strong></span>
            <button
              onClick={() => onNavigateTab('catalog')}
              className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium text-xs"
            >
              Hardware Catalog &rarr;
            </button>
          </div>
        </div>

        {/* Right Section: 30-Day Urgency Alerts */}
        <div className="bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                  <span>30-Day Urgency Alerts</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">Critical EOL notifications, PM due, and contract expiries</p>
              </div>
              <span className="text-xs font-bold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/45 px-2.5 py-0.5 rounded-full border border-amber-200 dark:border-amber-800/70">
                {warrantyExpiring.length + amcExpiring.length} Due Soon
              </span>
            </div>

            {warrantyExpiring.length === 0 && amcExpiring.length === 0 ? (
              <div className="py-12 text-center text-slate-400 text-xs">
                <CheckCircle2 className="w-6 h-6 text-emerald-500 mx-auto mb-2" />
                All warranties, PM cycles, and service contracts are in good standing.
              </div>
            ) : (
              <div className="space-y-2 max-h-72 overflow-y-auto pr-1 pt-2">
                {warrantyExpiring.slice(0, 4).map((a) => (
                  <div
                    key={a.id}
                    onClick={() => onSelectAsset(a.id)}
                    className="p-3 bg-amber-50/60 dark:bg-amber-950/40 hover:bg-amber-100/70 border border-amber-200 dark:border-amber-800/70 rounded-xl cursor-pointer transition flex items-center justify-between"
                  >
                    <div>
                      <div className="font-semibold text-xs text-slate-900 dark:text-slate-100">{a.name}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                        {a.asset_tag || a.asset_number} • Warranty expires in {a.warrantyDaysRemaining} days
                      </div>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-200 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200 shrink-0">
                      Warranty
                    </span>
                  </div>
                ))}

                {amcExpiring.slice(0, 4).map((a) => (
                  <div
                    key={`amc-${a.id}`}
                    onClick={() => onSelectAsset(a.id)}
                    className="p-3 bg-blue-50/60 dark:bg-blue-950/40 hover:bg-blue-100/70 border border-blue-200 dark:border-blue-800/70 rounded-xl cursor-pointer transition flex items-center justify-between"
                  >
                    <div>
                      <div className="font-semibold text-xs text-slate-900 dark:text-slate-100">{a.name}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                        {a.asset_tag || a.asset_number} • AMC expires in {a.amcDaysRemaining} days
                      </div>
                    </div>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-200 dark:bg-blue-900/60 text-blue-900 dark:text-blue-200 shrink-0">
                      AMC Contract
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
            <span className="text-slate-500 dark:text-slate-400">Need immediate action?</span>
            <button
              onClick={() => onNavigateTab('alerts-reminders')}
              className="text-indigo-600 dark:text-indigo-400 font-bold hover:underline flex items-center gap-1 cursor-pointer"
            >
              <span>Central Alerts Console &rarr;</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
