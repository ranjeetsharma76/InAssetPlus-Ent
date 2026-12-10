/**
 * EAM Executive Dashboard — Domain-Relevant Enterprise Physical Asset Control Center
 * Unified 1:1 visual language with Operations Dashboard & InAsset Finance:
 * - InAssetPageHeader with Equipment Catalog, EAM Reports, CSV Export & EAM Register actions
 * - 5 EAM Executive KPI Cards (Physical Fleet, Safety & Calibration %, PM Schedules Due, MRO Spare Alerts, Aging/Critical Vintage)
 * - 2 Interactive Recharts Visualizations (Class/Site Capitalization & Safety/Criticality Risk)
 * - Plant & Equipment Useful-Life Cohorts Strip (links directly to eam-age)
 * - 2-Column Actionable Split: PM & Calibration Readiness Queue + MRO Reorder Radar & Plant Alerts
 */
import React, { useMemo } from 'react';
import { Asset, InAssetAppId, User } from '../../types/inasset.ts';
import { EamAssetRecord, EamSparePart } from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { EamAnalyticsCharts, EamEnrichedAsset } from './EamAnalyticsCharts.tsx';
import { exportToCsv } from '../../lib/exportService.ts';
import {
  Factory,
  ShieldCheck,
  CalendarClock,
  Package,
  Clock,
  Hourglass,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Layers,
  BarChart3,
  Download,
  Network,
  Gauge,
  TrendingUp,
} from 'lucide-react';

interface EamOverviewTabProps {
  baseAssets: Asset[];
  assets: EamAssetRecord[];
  spareParts: EamSparePart[];
  currentUser: User;
  asOfDate: string;
  onNavigateTab: (tab: string) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset: (assetId: number) => void;
}

const formatINR = (val: number | string | undefined) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);

const formatCompactINR = (val: number) => {
  const num = Number(val) || 0;
  if (Math.abs(num) >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
  if (Math.abs(num) >= 1e5) return `₹${(num / 1e5).toFixed(2)} L`;
  return formatINR(num);
};

export const EamOverviewTab: React.FC<EamOverviewTabProps> = ({
  baseAssets,
  assets,
  spareParts,
  asOfDate,
  onNavigateTab,
  onOpenApp,
  onSelectAsset,
}) => {
  const today = new Date().toISOString().split('T')[0];

  const baseById = useMemo(() => {
    const map = new Map<number, Asset>();
    for (const a of baseAssets) map.set(a.id, a);
    return map;
  }, [baseAssets]);

  const activeEam = useMemo(() => {
    return assets
      .filter((e) => e.status !== 'DISPOSED')
      .map((e) => {
        const b = baseById.get(e.id);
        const acquisition = Number(b?.acquisition_cost ?? e.acquisition_cost) || 0;
        const nbv = Number(b?.netBookValue ?? acquisition) || 0;
        return {
          ...e,
          classLabel: e.eam_class.replace('_', ' '),
          site: b?.site_name || e.site_name || 'Plant Site',
          acquisition,
          nbv,
          warrantyDaysRemaining: b?.warrantyDaysRemaining ?? null,
          amcDaysRemaining: b?.amcDaysRemaining ?? null,
          acquisition_date: b?.acquisition_date || e.acquisition_date || '2022-01-01',
        };
      });
  }, [assets, baseById]);

  const chartAssets: EamEnrichedAsset[] = useMemo(
    () =>
      activeEam.map((a) => ({
        id: a.id,
        asset_number: a.asset_number,
        name: a.name,
        classLabel: a.classLabel,
        site: a.site,
        status: a.status,
        criticality: a.criticality,
        safety_compliance_status: a.safety_compliance_status,
        acquisition: a.acquisition,
        nbv: a.nbv,
      })),
    [activeEam]
  );

  const fleetMetrics = useMemo(() => {
    const total = activeEam.length;
    const grossValue = activeEam.reduce((s, a) => s + a.acquisition, 0);
    const criticalCount = activeEam.filter((a) => a.criticality === 'CRITICAL').length;
    const inRepairCount = activeEam.filter((a) => a.status === 'IN_REPAIR').length;
    const certifiedCount = activeEam.filter((a) => a.safety_compliance_status === 'CERTIFIED').length;
    const overdueSafety = activeEam.filter((a) => a.safety_compliance_status === 'OVERDUE').length;
    const dueSoonSafety = activeEam.filter((a) => a.safety_compliance_status === 'DUE_SOON').length;
    const safetyPct = total > 0 ? Math.round((certifiedCount / total) * 100) : 100;

    return {
      total,
      grossValue,
      criticalCount,
      inRepairCount,
      certifiedCount,
      overdueSafety,
      dueSoonSafety,
      safetyPct,
    };
  }, [activeEam]);

  const pmAndMro = useMemo(() => {
    const in30Days = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const pmScheduled = activeEam
      .filter((a) => a.next_pm_due_date)
      .sort((a, b) => (a.next_pm_due_date || '').localeCompare(b.next_pm_due_date || ''));
    const pmOverdue = pmScheduled.filter((a) => (a.next_pm_due_date || '') <= today);
    const pmDueSoon = pmScheduled.filter(
      (a) => (a.next_pm_due_date || '') > today && (a.next_pm_due_date || '') <= in30Days
    );

    const lowStock = spareParts.filter((p) => p.quantity_on_hand <= p.reorder_point);
    const sparePartsValue = spareParts.reduce(
      (sum, p) => sum + (Number(p.quantity_on_hand) || 0) * (Number(p.unit_cost) || 0),
      0
    );

    const amcExpiring = activeEam.filter(
      (a) => typeof a.amcDaysRemaining === 'number' && a.amcDaysRemaining >= 0 && a.amcDaysRemaining <= 30
    );
    const warrantyExpiring = activeEam.filter(
      (a) => typeof a.warrantyDaysRemaining === 'number' && a.warrantyDaysRemaining >= 0 && a.warrantyDaysRemaining <= 30
    );

    return {
      pmScheduled,
      pmOverdue,
      pmDueSoon,
      lowStock,
      sparePartsValue,
      amcExpiring,
      warrantyExpiring,
    };
  }, [activeEam, spareParts, today]);

  // Equipment Useful-Life Vintage Cohorts (matching Operations & ITAM Dashboard rhythm)
  const ageData = useMemo(() => {
    const asOfTime = new Date(asOfDate).getTime();
    const c1 = { id: 'UNDER_1', label: '< 1 Year (New)', color: '#10b981', count: 0, cost: 0 };
    const c2 = { id: '1_TO_3', label: '1 – 3 Years (Prime)', color: '#3b82f6', count: 0, cost: 0 };
    const c3 = { id: '3_TO_5', label: '3 – 5 Years (Mid-Life)', color: '#f59e0b', count: 0, cost: 0 };
    const c4 = { id: 'OVER_5', label: '> 5 Years (Overhaul / Capex)', color: '#ef4444', count: 0, cost: 0 };

    let totalCost = 0;
    for (const eq of activeEam) {
      const ageDays = Math.max(
        0,
        Math.floor((asOfTime - new Date(eq.acquisition_date).getTime()) / (1000 * 60 * 60 * 24))
      );
      const ageYears = ageDays / 365.25;
      totalCost += eq.acquisition;

      if (ageYears < 1) {
        c1.count++;
        c1.cost += eq.acquisition;
      } else if (ageYears < 3) {
        c2.count++;
        c2.cost += eq.acquisition;
      } else if (ageYears < 5) {
        c3.count++;
        c3.cost += eq.acquisition;
      } else {
        c4.count++;
        c4.cost += eq.acquisition;
      }
    }

    const total = activeEam.length;
    return {
      totalCost,
      overhaulCount: c4.count,
      cohorts: [
        { ...c1, percentage: total > 0 ? Math.round((c1.count / total) * 100) : 0 },
        { ...c2, percentage: total > 0 ? Math.round((c2.count / total) * 100) : 0 },
        { ...c3, percentage: total > 0 ? Math.round((c3.count / total) * 100) : 0 },
        { ...c4, percentage: total > 0 ? Math.round((c4.count / total) * 100) : 0 },
      ],
    };
  }, [activeEam, asOfDate]);

  const handleExportSummary = () => {
    exportToCsv(
      `EAM_Plant_Fleet_Summary_${asOfDate}`,
      [
        { label: 'Asset Number', getValue: (a) => a.asset_number },
        { label: 'Equipment Name', getValue: (a) => a.name },
        { label: 'EAM Class', getValue: (a) => a.classLabel },
        { label: 'Site / Plant', getValue: (a) => a.site },
        { label: 'Criticality', getValue: (a) => a.criticality },
        { label: 'Safety Status', getValue: (a) => a.safety_compliance_status },
        { label: 'Next PM Due', getValue: (a) => a.next_pm_due_date || 'N/A' },
        { label: 'Meter Reading', getValue: (a) => `${a.current_meter_reading} ${a.meter_unit || ''}`.trim() },
        { label: 'Acquisition Cost (INR)', getValue: (a) => a.acquisition },
        { label: 'Net Book Value (INR)', getValue: (a) => a.nbv },
      ],
      activeEam
    );
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="EAM Executive Dashboard"
        badge={{ label: 'Plant, PM & Safety Telemetry', tone: 'amber' }}
        description="Physical facility & equipment readiness, preventive maintenance due queues, safety calibration posture, and MRO spare stock."
        asOfDate={asOfDate}
        actions={
          <>
            <button
              onClick={() => onNavigateTab('eam-catalog')}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <Layers className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <span>Equipment Catalog</span>
            </button>

            {onOpenApp && (
              <button
                onClick={() => onOpenApp('operations', 'budget-forecast-eam')}
                className="flex items-center gap-1.5 px-3 py-2 bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 rounded-lg hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition font-semibold text-xs shadow-2xs cursor-pointer"
              >
                <TrendingUp className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>EAM Budget</span>
              </button>
            )}

            <button
              onClick={() => onNavigateTab('eam-reports')}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <BarChart3 className="w-4 h-4 text-slate-600 dark:text-slate-400" />
              <span>EAM Reports</span>
            </button>

            <button
              onClick={handleExportSummary}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <Download className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Export CSV</span>
            </button>

            <button
              onClick={() => onNavigateTab('eam-hierarchy')}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition font-semibold text-xs shadow-xs cursor-pointer"
            >
              <Network className="w-4 h-4" />
              <span>EAM Register &amp; Tree</span>
            </button>
          </>
        }
      />

      {/* ========================================================= */}
      {/* ROW 1: 5 EAM EXECUTIVE KPI CARDS                          */}
      {/* ========================================================= */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3.5">
        {/* 1. Physical EAM Fleet */}
        <button
          onClick={() => onNavigateTab('eam-hierarchy')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-amber-300 dark:hover:border-amber-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Physical Fleet</span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <Factory className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
              {fleetMetrics.total}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {fleetMetrics.criticalCount} critical tier · {formatCompactINR(fleetMetrics.grossValue)}
            </div>
          </div>
        </button>

        {/* 2. Safety & Calibration Posture */}
        <button
          onClick={() => onNavigateTab('eam-meters')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Safety Certified</span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono tabular-nums">
              {fleetMetrics.safetyPct}%
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {fleetMetrics.overdueSafety} overdue · {fleetMetrics.dueSoonSafety} due soon
            </div>
          </div>
        </button>

        {/* 3. PM Schedules Due */}
        <button
          onClick={() => onNavigateTab('eam-meters')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-blue-300 dark:hover:border-blue-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">PM Due / Overdue</span>
            <div className="w-7 h-7 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <CalendarClock className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div
              className={`text-2xl font-extrabold font-mono tabular-nums ${
                pmAndMro.pmOverdue.length > 0
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-blue-600 dark:text-blue-400'
              }`}
            >
              {pmAndMro.pmOverdue.length + pmAndMro.pmDueSoon.length}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {pmAndMro.pmOverdue.length} overdue · {pmAndMro.pmScheduled.length} on PM cycles
            </div>
          </div>
        </button>

        {/* 4. MRO Spare Parts Alerts */}
        <button
          onClick={() => onNavigateTab('eam-spare-parts')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-amber-300 dark:hover:border-amber-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">MRO Low-Stock</span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 dark:bg-amber-950/45 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <Package className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 font-mono tabular-nums">
              {pmAndMro.lowStock.length}
              <span className="text-sm font-semibold text-slate-400">/{spareParts.length}</span>
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              MRO stock: {formatCompactINR(pmAndMro.sparePartsValue)}
            </div>
          </div>
        </button>

        {/* 5. Aging / Overhaul Vintage */}
        <button
          onClick={() => onNavigateTab('eam-age')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-rose-300 dark:hover:border-rose-700 shadow-xs transition flex flex-col justify-between min-w-0 sm:col-span-2 md:col-span-1 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Overhaul / Repair</span>
            <div className="w-7 h-7 rounded-lg bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <Clock className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-rose-600 dark:text-rose-400 font-mono tabular-nums">
              {ageData.overhaulCount + fleetMetrics.inRepairCount}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {ageData.overhaulCount} &gt;5 yrs · {fleetMetrics.inRepairCount} in workshop
            </div>
          </div>
        </button>
      </div>

      {/* ========================================================= */}
      {/* ROW 2: INTERACTIVE EAM ANALYTICS CHARTS (RECHARTS)        */}
      {/* ========================================================= */}
      <EamAnalyticsCharts assets={chartAssets} onNavigateTab={onNavigateTab} />

      {/* ========================================================= */}
      {/* ROW 3: PLANT & EQUIPMENT USEFUL-LIFE COHORTS              */}
      {/* ========================================================= */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-4 sm:p-6 space-y-4 min-w-0">
        <div className="flex items-center justify-between flex-wrap gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <Hourglass className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">
                  Plant &amp; Equipment Useful-Life Cohorts
                </h3>
                <span className="text-[11px] font-mono font-semibold text-slate-500 dark:text-slate-400">
                  · {activeEam.length} Physical Assets
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Machinery, HVAC, vehicle, and facility vintage profile supporting capex &amp; overhaul planning
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => onNavigateTab('eam-verification')}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 transition cursor-pointer shrink-0"
            >
              <span>Site Verification</span>
            </button>
            <button
              onClick={() => onNavigateTab('eam-age')}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-amber-50 dark:bg-amber-950/50 hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-700 dark:text-amber-300 rounded-lg text-xs font-semibold border border-amber-200 dark:border-amber-800/70 transition cursor-pointer shadow-2xs shrink-0"
            >
              <span>Lifecycle Analysis</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {ageData.cohorts.map((cohort) => (
            <div
              key={cohort.id}
              onClick={() => onNavigateTab('eam-age')}
              className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-slate-900 dark:text-slate-100 text-xs">{cohort.label}</span>
                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: cohort.color }} />
                </div>
                <div className="text-xl font-black text-slate-900 dark:text-slate-100 font-mono tabular-nums">
                  {cohort.count}{' '}
                  <span className="text-xs font-semibold text-slate-400">({cohort.percentage}%)</span>
                </div>
                <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full my-2 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{ width: `${cohort.percentage}%`, backgroundColor: cohort.color }}
                  />
                </div>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono pt-1 border-t border-slate-200/60 dark:border-slate-800 flex justify-between">
                <span>Capital Value:</span>
                <span className="font-bold text-slate-800 dark:text-slate-200">{formatINR(cohort.cost)}</span>
              </div>
            </div>
          ))}
        </div>

        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-100 dark:border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 font-semibold">
            <span>Physical Fleet Vintage Composition</span>
            <span className="font-mono text-slate-500 dark:text-slate-400 text-[11px]">
              Total EAM Capital Base: {formatINR(ageData.totalCost)}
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
                />
              );
            })}
          </div>
        </div>
      </div>

      {/* ========================================================= */}
      {/* ROW 4: PM / CALIBRATION QUEUE & MRO REORDER RADAR         */}
      {/* ========================================================= */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch min-w-0">
        {/* Left: Preventive Maintenance & Calibration Readiness Queue */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
          <div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800 mb-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                  <Gauge className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                    PM &amp; Calibration Readiness Queue
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    Sorted upcoming &amp; overdue preventive maintenance cycles with meter telemetry
                  </p>
                </div>
              </div>
              <span
                className={`text-[11px] font-mono font-bold shrink-0 ${
                  pmAndMro.pmOverdue.length > 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {pmAndMro.pmOverdue.length} Overdue
              </span>
            </div>

            {pmAndMro.pmScheduled.length === 0 ? (
              <div className="py-12 text-center space-y-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
                <div className="text-sm font-bold text-slate-800 dark:text-slate-200">
                  No Pending Preventive Schedules
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Configure recurring PM intervals in the PM, Meters &amp; Safety tab.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {pmAndMro.pmScheduled.slice(0, 5).map((eq) => {
                  const isOverdue = (eq.next_pm_due_date || '') <= today;
                  return (
                    <button
                      key={eq.id}
                      onClick={() => onSelectAsset(eq.id)}
                      className={`w-full text-left p-3 rounded-xl border transition flex items-center justify-between gap-3 cursor-pointer ${
                        isOverdue
                          ? 'border-rose-200/80 dark:border-rose-900/50 bg-rose-50/40 dark:bg-rose-950/20 hover:bg-rose-50 dark:hover:bg-rose-950/40'
                          : 'border-slate-200/80 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/35 hover:bg-slate-50 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                          {isOverdue && <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0" />}
                          <span className="truncate">{eq.name}</span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate mt-0.5">
                          {eq.asset_number} · {eq.site} · {eq.criticality}
                          {eq.meter_type !== 'NONE' && ` · ${eq.current_meter_reading} ${eq.meter_unit}`}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div
                          className={`text-xs font-mono font-bold ${
                            isOverdue
                              ? 'text-rose-600 dark:text-rose-400'
                              : 'text-slate-800 dark:text-slate-200'
                          }`}
                        >
                          {eq.next_pm_due_date}
                        </div>
                        <span className="text-[10px] font-semibold uppercase text-slate-400">
                          {isOverdue ? 'Overdue' : 'Scheduled'}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
            <span className="text-slate-500 dark:text-slate-400">
              {pmAndMro.pmScheduled.length} assets on active PM cycles
            </span>
            <button
              onClick={() => onNavigateTab('eam-meters')}
              className="text-amber-600 dark:text-amber-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
            >
              <span>Log Meters &amp; Calibration</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Right: MRO Spare Parts Reorder Radar & Plant Alerts */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
          <div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800 mb-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                  <Package className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                    MRO Reorder Radar &amp; Plant Alerts
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    Spare parts below reorder threshold &amp; 30-day AMC / warranty renewals
                  </p>
                </div>
              </div>
              <span
                className={`text-[11px] font-mono font-bold shrink-0 ${
                  pmAndMro.lowStock.length + pmAndMro.amcExpiring.length + pmAndMro.warrantyExpiring.length > 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {pmAndMro.lowStock.length} Low-Stock
              </span>
            </div>

            {pmAndMro.lowStock.length === 0 &&
            pmAndMro.amcExpiring.length === 0 &&
            pmAndMro.warrantyExpiring.length === 0 ? (
              <div className="py-12 text-center space-y-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
                <div className="text-sm font-bold text-slate-800 dark:text-slate-200">
                  MRO Inventory &amp; Plant Contracts Healthy
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  All spare parts are above reorder points and no EAM AMCs expire within 30 days.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {pmAndMro.lowStock.slice(0, 4).map((part) => (
                  <button
                    key={`sp-${part.id}`}
                    onClick={() => onNavigateTab('eam-spare-parts')}
                    className="w-full text-left p-3 rounded-xl border border-amber-200/80 dark:border-amber-900/50 bg-amber-50/40 dark:bg-amber-950/20 hover:bg-amber-50 dark:hover:bg-amber-950/40 transition flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        <span className="truncate">{part.name}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate mt-0.5">
                        {part.part_number} · {part.compatible_eam_class} · {part.stockroom_name || 'MRO Store'}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-xs font-mono font-bold text-rose-600 dark:text-rose-400">
                        {part.quantity_on_hand} / min {part.reorder_point}
                      </div>
                      <span className="text-[10px] text-slate-400">{part.unit_of_measure}</span>
                    </div>
                  </button>
                ))}

                {pmAndMro.amcExpiring.slice(0, 2).map((eq) => (
                  <button
                    key={`eam-amc-${eq.id}`}
                    onClick={() => onSelectAsset(eq.id)}
                    className="w-full text-left p-3 rounded-xl border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/40 dark:bg-rose-950/20 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        {eq.name}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate mt-0.5">
                        {eq.asset_number} · {eq.site} · AMC Renewal Expiring
                      </div>
                    </div>
                    <span className="text-[11px] font-mono font-bold text-rose-600 dark:text-rose-400 shrink-0">
                      {eq.amcDaysRemaining}d left
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs gap-2 flex-wrap">
            <button
              onClick={() => onNavigateTab('eam-alerts')}
              className="text-slate-600 dark:text-slate-300 font-semibold hover:underline cursor-pointer"
            >
              Plant AMC &amp; Alerts
            </button>
            <button
              onClick={() => onNavigateTab('eam-spare-parts')}
              className="text-amber-600 dark:text-amber-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
            >
              <span>Replenish Spare Parts</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
