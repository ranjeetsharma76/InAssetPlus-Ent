/**
 * Unified Executive Dashboard Rollup Strip — Rolls up Total Asset Value, Lifecycle Status,
 * and Compliance across both ITAM (IT Assets) and EAM (Enterprise Assets)
 */
import React, { useEffect, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { InAssetAppId } from '../../types/inasset.ts';
import { ExecutiveRollupData } from '../../types/itamEam.ts';
import {
  Cpu,
  Factory,
  ShieldCheck,
  Layers,
  Wrench,
  FileWarning,
  ArrowUpRight,
  Package,
} from 'lucide-react';

export interface HubPortfolioFinancials {
  grossCost: number;
  totalNbv: number;
  totalDep: number;
  depRatio: number;
  hasData: boolean;
}

interface ExecutiveRollupStripProps {
  selectedCompanyId: number | null;
  allowedApps: InAssetAppId[];
  onOpenApp: (appId: InAssetAppId, targetTab?: string) => void;
  onRollupLoaded?: (data: ExecutiveRollupData | null) => void;
  portfolioFinancials?: HubPortfolioFinancials;
  userDeviceRatioText?: string;
  criticalAlertsCount?: number;
  expiringCount?: number;
  pendingCloseCount?: number;
}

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

export const ExecutiveRollupStrip: React.FC<ExecutiveRollupStripProps> = ({
  selectedCompanyId,
  allowedApps,
  onOpenApp,
  onRollupLoaded,
  portfolioFinancials,
  userDeviceRatioText,
  criticalAlertsCount = 0,
  expiringCount = 0,
  pendingCloseCount = 0,
}) => {
  const [rollup, setRollup] = useState<ExecutiveRollupData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        setLoading(true);
        const q = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
        const data = await fetchJson<ExecutiveRollupData>(`/api/platform/executive-rollup${q}`);
        if (active) {
          setRollup(data);
          onRollupLoaded?.(data);
        }
      } catch (err) {
        console.warn('Executive rollup unavailable', err);
        if (active) {
          setRollup(null);
          onRollupLoaded?.(null);
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    load();
    return () => {
      active = false;
    };
  }, [selectedCompanyId]);

  if (loading && !rollup) {
    return (
      <section className="ap-surface border rounded-2xl p-6 animate-pulse">
        <div className="h-4 w-56 bg-slate-200 dark:bg-slate-800 rounded mb-4" />
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className="h-20 bg-slate-100 dark:bg-slate-800/60 rounded-xl" />
          <div className="h-20 bg-slate-100 dark:bg-slate-800/60 rounded-xl" />
          <div className="h-20 bg-slate-100 dark:bg-slate-800/60 rounded-xl" />
          <div className="h-20 bg-slate-100 dark:bg-slate-800/60 rounded-xl" />
        </div>
      </section>
    );
  }

  if (!rollup) return null;

  const totalVal = Math.max(rollup.totals.totalAssetValue, 1);
  const itamPct = Math.round((rollup.totals.itamValue / totalVal) * 100);
  const eamPct = Math.max(0, 100 - itamPct);

  const lifecycleTotal =
    rollup.lifecycleCounts.IN_STOCK +
    rollup.lifecycleCounts.IN_USE +
    rollup.lifecycleCounts.IN_REPAIR +
    rollup.lifecycleCounts.PENDING_DISPOSAL +
    rollup.lifecycleCounts.DISPOSED;

  const canOpenItam = allowedApps.includes('itam');
  const canOpenEam = allowedApps.includes('eam');
  const canOpenOps = allowedApps.includes('operations');
  const canOpenFinance = allowedApps.includes('finance');

  const showNbv = Boolean(portfolioFinancials?.hasData);
  const pmSafetyOverdue = rollup.eam.pmOverdue + rollup.eam.safetyOverdue;

  return (
    <section className="ap-surface border rounded-2xl p-4 sm:p-6 space-y-4 sm:space-y-5 shadow-2xs">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
        <div>
          <div className="text-[11px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
            Unified Executive Dashboard · Single Source of Truth
          </div>
          <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-slate-100 tracking-tight mt-0.5">
            {canOpenEam
              ? 'Cross-Domain Enterprise Portfolio Rollup (ITAM + EAM)'
              : 'Enterprise Asset & IT Portfolio Rollup'}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {canOpenItam && (
            <button
              type="button"
              onClick={() => onOpenApp('itam', 'itam-overview')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white transition cursor-pointer whitespace-nowrap"
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>ITAM (IT Assets)</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          )}
          {canOpenEam && (
            <button
              type="button"
              onClick={() => onOpenApp('eam', 'eam-overview')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white transition cursor-pointer whitespace-nowrap"
            >
              <Factory className="w-3.5 h-3.5" />
              <span>EAM (Enterprise)</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          )}
          {canOpenOps && (
            <button
              type="button"
              onClick={() => onOpenApp('operations', 'platform-shared')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer whitespace-nowrap"
            >
              <Package className="w-3.5 h-3.5 text-indigo-500" />
              <span>Contracts &amp; AMCs</span>
            </button>
          )}
        </div>
      </div>

      {/* Primary Rollup Cards */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 ${canOpenEam ? 'xl:grid-cols-4' : 'xl:grid-cols-3'} gap-3.5`}>
        {/* Portfolio Value & Net Book Value */}
        <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-4 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
            <span className="truncate">{showNbv ? 'Portfolio Value & NBV' : 'Unified Asset Value'}</span>
            <Layers className="w-4 h-4 text-indigo-500 shrink-0" />
          </div>
          {showNbv && portfolioFinancials ? (
            <>
              <div
                className="mt-2 text-xl sm:text-2xl font-bold font-mono tabular-nums text-emerald-600 dark:text-emerald-400 whitespace-nowrap"
                title={`Accumulated Depreciation: ${formatCompactINR(portfolioFinancials.totalDep)}`}
              >
                {formatCompactINR(portfolioFinancials.totalNbv)}{' '}
                <span className="text-xs font-normal text-slate-500">NBV</span>
              </div>
              <div className="mt-2 flex items-center justify-between flex-wrap gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                <span
                  className="whitespace-nowrap"
                  title={`Accumulated Depreciation: ${formatCompactINR(portfolioFinancials.totalDep)}`}
                >
                  Gross {formatCompactINR(portfolioFinancials.grossCost)} · {portfolioFinancials.depRatio}% dep.
                </span>
                <span className="whitespace-nowrap">SAM {formatCompactINR(rollup.totals.softwareAnnualSpend)}/yr</span>
              </div>
            </>
          ) : (
            <>
              <div className="mt-2 text-xl sm:text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 whitespace-nowrap">
                {formatCompactINR(rollup.totals.totalAssetValue)}
              </div>
              <div className="mt-2 flex items-center justify-between flex-wrap gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                <span className="whitespace-nowrap">{rollup.totals.totalActiveAssets} active units</span>
                <span className="whitespace-nowrap">SAM {formatCompactINR(rollup.totals.softwareAnnualSpend)}/yr</span>
              </div>
            </>
          )}
        </div>

        {/* Compliance & Safety */}
        <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-4 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
            <span className="truncate">Compliance &amp; Safety</span>
            <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0" />
          </div>
          <div
            className={`mt-2 text-xl sm:text-2xl font-bold font-mono tabular-nums whitespace-nowrap ${
              rollup.totals.overallCompliancePct >= 85
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-amber-600 dark:text-amber-400'
            }`}
          >
            {rollup.totals.overallCompliancePct}%
          </div>
          <div className="mt-2 flex items-center justify-between flex-wrap gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span className="whitespace-nowrap">ITAM {rollup.itam.hardwareCompliant}/{rollup.itam.hardwareTotal}</span>
            {canOpenEam && (
              <span className="whitespace-nowrap">EAM Safe {rollup.eam.safetyCertified}/{rollup.eam.totalAssets}</span>
            )}
          </div>
        </div>

        {/* ITAM Health */}
        <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-4 min-w-0">
          <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
            <span className="truncate">ITAM Portfolio</span>
            <Cpu className="w-4 h-4 text-blue-500 shrink-0" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2 flex-wrap">
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-blue-600 dark:text-blue-400 whitespace-nowrap">
              {rollup.totals.itamCount} <span className="text-xs font-normal text-slate-500">IT units</span>
            </div>
            {userDeviceRatioText && userDeviceRatioText !== '—' && (
              <span
                className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-cyan-50 dark:bg-cyan-950/50 border border-cyan-200 dark:border-cyan-800/70 text-cyan-700 dark:text-cyan-300 whitespace-nowrap"
                title="Active employees to end-user compute devices ratio"
              >
                User : Device {userDeviceRatioText}
              </span>
            )}
          </div>
          <div className="mt-2 flex items-center justify-between flex-wrap gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span className="whitespace-nowrap">{rollup.itam.allocatedSeats}/{rollup.itam.totalSeats} SAM seats</span>
            <span className="whitespace-nowrap">Reclaim {formatCompactINR(rollup.itam.reclaimableSavings)}</span>
          </div>
        </div>

        {/* EAM Health (only shown when EAM is enabled for the active edition/user) */}
        {canOpenEam && (
          <div className="rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-4 min-w-0">
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
              <span className="truncate">EAM Physical Fleet</span>
              <Wrench className="w-4 h-4 text-amber-500 shrink-0" />
            </div>
            <div className="mt-2 text-xl sm:text-2xl font-bold font-mono tabular-nums text-amber-600 dark:text-amber-400 whitespace-nowrap">
              {rollup.totals.eamCount} <span className="text-xs font-normal text-slate-500">EAM units</span>
            </div>
            <div className="mt-2 flex items-center justify-between flex-wrap gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
              <span className="whitespace-nowrap">{pmSafetyOverdue} PM/safety due</span>
              <span className="whitespace-nowrap">{rollup.eam.lowStockParts} low-stock parts</span>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Split: Domain Capital Split Bar + Lifecycle Distribution & Governance Signals */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-1">
        {/* ITAM vs EAM Portfolio Value Split */}
        <div className="lg:col-span-5 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-300">
              {canOpenEam ? 'Capital Allocation: ITAM vs. EAM' : 'IT Portfolio Share'}
            </span>
            <span className="font-mono tabular-nums text-[11px] text-slate-500">
              {canOpenEam ? `${itamPct}% ITAM · ${eamPct}% EAM` : `${itamPct}% ITAM`}
            </span>
          </div>
          <div className="w-full h-2.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden flex">
            <div
              className="h-full bg-blue-600 transition-all"
              style={{ width: `${itamPct}%` }}
              title={`ITAM: ${formatCompactINR(rollup.totals.itamValue)}`}
            />
            {canOpenEam && (
              <div
                className="h-full bg-amber-500 transition-all"
                style={{ width: `${eamPct}%` }}
                title={`EAM: ${formatCompactINR(rollup.totals.eamValue)}`}
              />
            )}
          </div>
          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
            <span className="text-blue-600 dark:text-blue-400 font-medium">
              ITAM {formatCompactINR(rollup.totals.itamValue)} ({rollup.totals.itamCount})
            </span>
            {canOpenEam && (
              <span className="text-amber-600 dark:text-amber-400 font-medium">
                EAM {formatCompactINR(rollup.totals.eamValue)} ({rollup.totals.eamCount})
              </span>
            )}
          </div>
        </div>

        {/* Lifecycle Status Rollup */}
        <div className="lg:col-span-4 border-t lg:border-t-0 lg:border-l border-slate-100 dark:border-slate-800 pt-3 lg:pt-0 lg:pl-5">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
            Unified Lifecycle Status ({rollup.totals.totalActiveAssets} active · {lifecycleTotal} total)
          </div>
          <div className="grid grid-cols-4 gap-2 text-center font-mono tabular-nums">
            <div className="rounded-lg bg-slate-50 dark:bg-slate-800/50 py-1.5 px-1">
              <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                {rollup.lifecycleCounts.IN_STOCK}
              </div>
              <div className="text-[10px] text-slate-500">In Stock</div>
            </div>
            <div className="rounded-lg bg-slate-50 dark:bg-slate-800/50 py-1.5 px-1">
              <div className="text-sm font-bold text-emerald-600 dark:text-emerald-400">
                {rollup.lifecycleCounts.IN_USE}
              </div>
              <div className="text-[10px] text-slate-500">In Use</div>
            </div>
            <div className="rounded-lg bg-slate-50 dark:bg-slate-800/50 py-1.5 px-1">
              <div className="text-sm font-bold text-amber-600 dark:text-amber-400">
                {rollup.lifecycleCounts.IN_REPAIR}
              </div>
              <div className="text-[10px] text-slate-500">Maint.</div>
            </div>
            <div className="rounded-lg bg-slate-50 dark:bg-slate-800/50 py-1.5 px-1">
              <div className="text-sm font-bold text-slate-500 dark:text-slate-400">
                {rollup.lifecycleCounts.PENDING_DISPOSAL + rollup.lifecycleCounts.DISPOSED}
              </div>
              <div className="text-[10px] text-slate-500">Retired</div>
            </div>
          </div>
        </div>

        {/* Shared Platform Governance & Alerts */}
        <div className="lg:col-span-3 border-t lg:border-t-0 lg:border-l border-slate-100 dark:border-slate-800 pt-3 lg:pt-0 lg:pl-5 flex flex-col justify-between">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
            <FileWarning className="w-3.5 h-3.5 text-amber-500" />
            <span>Governance &amp; Alerts</span>
          </div>
          <div className="mt-1.5 space-y-1 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
            <button
              type="button"
              onClick={() => canOpenOps && onOpenApp('operations', 'action-centre')}
              disabled={!canOpenOps}
              title={expiringCount > 0 ? `${expiringCount} additional items expiring in 30 days` : 'Open Action Centre'}
              className="w-full flex justify-between items-center text-left hover:text-slate-900 dark:hover:text-slate-100 disabled:cursor-default cursor-pointer transition"
            >
              <span>
                Critical Alerts{expiringCount > 0 ? ` (${expiringCount} in 30d)` : ''}
              </span>
              <span className={criticalAlertsCount > 0 ? 'font-bold text-rose-600 dark:text-rose-400' : 'font-semibold'}>
                {criticalAlertsCount}
              </span>
            </button>
            {canOpenFinance && (
              <button
                type="button"
                onClick={() => onOpenApp('finance', 'fin-close')}
                className="w-full flex justify-between items-center text-left hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer transition"
              >
                <span>Pending FY Closes</span>
                <span className={pendingCloseCount > 0 ? 'font-bold text-amber-600 dark:text-amber-400' : 'font-semibold'}>
                  {pendingCloseCount}
                </span>
              </button>
            )}
            <div className="flex justify-between">
              <span>Expiring Contracts · Open POs</span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                <span className={rollup.shared.expiringContracts > 0 ? 'text-amber-600 dark:text-amber-400 font-bold' : ''}>
                  {rollup.shared.expiringContracts}
                </span>
                {' / '}
                {rollup.shared.openProcurement}
              </span>
            </div>
            {canOpenEam && (
              <button
                type="button"
                onClick={() => onOpenApp('eam', 'eam-meters')}
                className="w-full flex justify-between items-center text-left hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer transition"
              >
                <span>PM / Safety Overdue</span>
                <span className={pmSafetyOverdue > 0 ? 'font-bold text-rose-600 dark:text-rose-400' : 'font-semibold'}>
                  {pmSafetyOverdue}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};

