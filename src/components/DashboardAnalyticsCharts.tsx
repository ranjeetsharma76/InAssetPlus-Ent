import React, { useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Tooltip,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
} from 'recharts';
import { Asset } from '../types/inasset.ts';
import { PieChart as PieChartIcon, BarChart3, ChevronRight } from 'lucide-react';

interface DashboardAnalyticsChartsProps {
  assets: Asset[];
  asOfDate: string;
  onNavigateTab: (tab: string) => void;
}

const CATEGORY_PALETTE = [
  '#4f46e5', // Indigo
  '#0ea5e9', // Sky
  '#10b981', // Emerald
  '#f59e0b', // Amber
  '#8b5cf6', // Violet
  '#f43f5e', // Rose
  '#14b8a6', // Teal
  '#64748b', // Slate
];

type ValueMetricMode = 'nbv' | 'cost';
type LifecycleAxisMode = 'status' | 'vintage';

interface CategorySlice {
  name: string;
  value: number;
  acquisitionCost: number;
  netBookValue: number;
  count: number;
  percentage: number;
  color: string;
}

interface LifecycleBarDatum {
  key: string;
  stage: string;
  shortLabel: string;
  count: number;
  percentage: number;
  acquisitionCost: number;
  netBookValue: number;
  color: string;
}

const formatINR = (val: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(val || 0);

const formatCompactINR = (val: number) => {
  const abs = Math.abs(val || 0);
  if (abs >= 10000000) return `₹${(val / 10000000).toFixed(2)} Cr`;
  if (abs >= 100000) return `₹${(val / 100000).toFixed(1)} L`;
  if (abs >= 1000) return `₹${(val / 1000).toFixed(0)}k`;
  return `₹${Math.round(val || 0)}`;
};

export const DashboardAnalyticsCharts: React.FC<DashboardAnalyticsChartsProps> = ({
  assets,
  asOfDate,
  onNavigateTab,
}) => {
  const [valueMetric, setValueMetric] = useState<ValueMetricMode>('nbv');
  const [lifecycleMode, setLifecycleMode] = useState<LifecycleAxisMode>('status');
  const [activeCategoryIdx, setActiveCategoryIdx] = useState<number | null>(null);
  const [activeStageKey, setActiveStageKey] = useState<string | null>(null);

  const activeFleet = useMemo(
    () => assets.filter((a) => a.status !== 'DISPOSED'),
    [assets]
  );

  // 1. Asset Value by Category (Active Fleet)
  const { categoryData, totalCategoryValue } = useMemo(() => {
    const grouped = new Map<
      string,
      { name: string; count: number; acquisitionCost: number; netBookValue: number }
    >();

    for (const asset of activeFleet) {
      const catName = asset.category_name?.trim() || 'Uncategorized';
      const cost = Number(asset.acquisition_cost) || 0;
      const nbv =
        asset.netBookValue !== undefined && asset.netBookValue !== null
          ? Number(asset.netBookValue) || 0
          : cost;

      const existing = grouped.get(catName);
      if (existing) {
        existing.count += 1;
        existing.acquisitionCost += cost;
        existing.netBookValue += nbv;
      } else {
        grouped.set(catName, {
          name: catName,
          count: 1,
          acquisitionCost: cost,
          netBookValue: nbv,
        });
      }
    }

    const sorted = Array.from(grouped.values()).sort((a, b) => {
      const valA = valueMetric === 'nbv' ? a.netBookValue : a.acquisitionCost;
      const valB = valueMetric === 'nbv' ? b.netBookValue : b.acquisitionCost;
      return valB - valA;
    });

    // Consolidate tail categories beyond top 7 into "Other Categories" so the pie remains clean
    const consolidated =
      sorted.length > 7
        ? [
            ...sorted.slice(0, 7),
            sorted.slice(7).reduce(
              (acc, item) => ({
                name: 'Other Categories',
                count: acc.count + item.count,
                acquisitionCost: acc.acquisitionCost + item.acquisitionCost,
                netBookValue: acc.netBookValue + item.netBookValue,
              }),
              { name: 'Other Categories', count: 0, acquisitionCost: 0, netBookValue: 0 }
            ),
          ]
        : sorted;

    const totalVal = consolidated.reduce(
      (sum, item) => sum + (valueMetric === 'nbv' ? item.netBookValue : item.acquisitionCost),
      0
    );

    const slices: CategorySlice[] = consolidated.map((item, idx) => {
      const val = valueMetric === 'nbv' ? item.netBookValue : item.acquisitionCost;
      return {
        ...item,
        value: val,
        percentage: totalVal > 0 ? Math.round((val / totalVal) * 1000) / 10 : 0,
        color: CATEGORY_PALETTE[idx % CATEGORY_PALETTE.length],
      };
    });

    return { categoryData: slices, totalCategoryValue: totalVal };
  }, [activeFleet, valueMetric]);

  // 2. Assets by Lifecycle Stage (Operational Status or Age Vintage)
  const lifecycleData = useMemo<LifecycleBarDatum[]>(() => {
    if (lifecycleMode === 'status') {
      const stages: Array<{
        key: string;
        stage: string;
        shortLabel: string;
        color: string;
        match: (a: Asset) => boolean;
      }> = [
        {
          key: 'IN_STOCK',
          stage: 'In Stock',
          shortLabel: 'In Stock',
          color: '#3b82f6',
          match: (a) => a.status === 'IN_STOCK',
        },
        {
          key: 'IN_USE',
          stage: 'In Use',
          shortLabel: 'In Use',
          color: '#10b981',
          match: (a) => a.status === 'IN_USE',
        },
        {
          key: 'IN_REPAIR',
          stage: 'In Repair',
          shortLabel: 'In Repair',
          color: '#f59e0b',
          match: (a) => a.status === 'IN_REPAIR',
        },
        {
          key: 'PENDING_DISPOSAL',
          stage: 'Pending Disposal',
          shortLabel: 'Pending Disp.',
          color: '#f97316',
          match: (a) => a.status === 'PENDING_DISPOSAL',
        },
        {
          key: 'DISPOSED',
          stage: 'Disposed / Retired',
          shortLabel: 'Disposed',
          color: '#ef4444',
          match: (a) => a.status === 'DISPOSED',
        },
      ];

      const totalCount = assets.length;
      return stages.map((st) => {
        const matched = assets.filter(st.match);
        const acquisitionCost = matched.reduce((s, a) => s + (Number(a.acquisition_cost) || 0), 0);
        const netBookValue = matched.reduce(
          (s, a) => s + (a.netBookValue !== undefined ? Number(a.netBookValue) || 0 : Number(a.acquisition_cost) || 0),
          0
        );
        return {
          key: st.key,
          stage: st.stage,
          shortLabel: st.shortLabel,
          count: matched.length,
          percentage: totalCount > 0 ? Math.round((matched.length / totalCount) * 1000) / 10 : 0,
          acquisitionCost,
          netBookValue,
          color: st.color,
        };
      });
    }

    // Age / Vintage Lifecycle Stages (Active Fleet)
    const asOfTime = new Date(asOfDate).getTime();
    const buckets: Array<{
      key: string;
      stage: string;
      shortLabel: string;
      color: string;
      count: number;
      acquisitionCost: number;
      netBookValue: number;
    }> = [
      { key: 'NEW', stage: 'New (< 1 Year)', shortLabel: '< 1 Yr', color: '#10b981', count: 0, acquisitionCost: 0, netBookValue: 0 },
      { key: 'PRIME', stage: 'Prime (1–3 Years)', shortLabel: '1–3 Yrs', color: '#3b82f6', count: 0, acquisitionCost: 0, netBookValue: 0 },
      { key: 'AGING', stage: 'Aging (3–5 Years)', shortLabel: '3–5 Yrs', color: '#f59e0b', count: 0, acquisitionCost: 0, netBookValue: 0 },
      { key: 'EOL', stage: 'End-of-Life (> 5 Years)', shortLabel: '> 5 Yrs', color: '#ef4444', count: 0, acquisitionCost: 0, netBookValue: 0 },
    ];

    for (const a of activeFleet) {
      const acqDate = a.acquisition_date || '2023-01-01';
      const ageDays = Math.max(0, Math.floor((asOfTime - new Date(acqDate).getTime()) / (1000 * 60 * 60 * 24)));
      const ageYears = ageDays / 365.25;
      const cost = Number(a.acquisition_cost) || 0;
      const nbv = a.netBookValue !== undefined ? Number(a.netBookValue) || 0 : cost;

      const idx = ageYears < 1 ? 0 : ageYears < 3 ? 1 : ageYears < 5 ? 2 : 3;
      buckets[idx].count += 1;
      buckets[idx].acquisitionCost += cost;
      buckets[idx].netBookValue += nbv;
    }

    const totalCount = activeFleet.length;
    return buckets.map((b) => ({
      ...b,
      percentage: totalCount > 0 ? Math.round((b.count / totalCount) * 1000) / 10 : 0,
    }));
  }, [assets, activeFleet, lifecycleMode, asOfDate]);

  const highlightedCategory =
    activeCategoryIdx !== null && categoryData[activeCategoryIdx]
      ? categoryData[activeCategoryIdx]
      : null;

  const highlightedStage = useMemo(
    () => lifecycleData.find((d) => d.key === activeStageKey) || null,
    [lifecycleData, activeStageKey]
  );

  const lifecycleTotalUnits = useMemo(
    () => lifecycleData.reduce((s, d) => s + d.count, 0),
    [lifecycleData]
  );

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch min-w-0">
      {/* ========================================================= */}
      {/* CHART 1: ASSET VALUE BY CATEGORY (INTERACTIVE PIE CHART)  */}
      {/* ========================================================= */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
        <div>
          {/* Card Header */}
          <div className="flex items-start sm:items-center justify-between gap-3 flex-wrap border-b border-slate-100 dark:border-slate-800 pb-3.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                <PieChartIcon className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight truncate">
                  Asset Value by Category
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  Active portfolio valuation share ({valueMetric === 'nbv' ? 'Net Book Value' : 'Acquisition Cost'})
                </p>
              </div>
            </div>

            {/* Interactive Metric Switcher */}
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setValueMetric('nbv');
                  setActiveCategoryIdx(null);
                }}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
                  valueMetric === 'nbv'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Net Book Value
              </button>
              <button
                type="button"
                onClick={() => {
                  setValueMetric('cost');
                  setActiveCategoryIdx(null);
                }}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
                  valueMetric === 'cost'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Acquisition Cost
              </button>
            </div>
          </div>

          {/* Chart Body */}
          {categoryData.length === 0 || totalCategoryValue <= 0 ? (
            <div className="h-64 flex flex-col items-center justify-center text-slate-400 text-xs">
              <PieChartIcon className="w-7 h-7 text-slate-300 dark:text-slate-700 mb-2" />
              <span>No active asset valuation data available.</span>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-center pt-4">
              {/* Donut / Pie Chart Canvas */}
              <div className="md:col-span-6 h-64 relative min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={categoryData}
                      dataKey="value"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      innerRadius={58}
                      outerRadius={92}
                      paddingAngle={2}
                      stroke="none"
                      onMouseEnter={(_, idx) => setActiveCategoryIdx(idx)}
                      onMouseLeave={() => setActiveCategoryIdx(null)}
                      onClick={(_, idx) =>
                        setActiveCategoryIdx((prev) => (prev === idx ? null : idx))
                      }
                      className="cursor-pointer focus:outline-none"
                    >
                      {categoryData.map((entry, idx) => {
                        const isDimmed = activeCategoryIdx !== null && activeCategoryIdx !== idx;
                        return (
                          <Cell
                            key={entry.name}
                            fill={entry.color}
                            fillOpacity={isDimmed ? 0.35 : 1}
                            style={{ transition: 'fill-opacity 180ms ease' }}
                          />
                        );
                      })}
                    </Pie>
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload || payload.length === 0) return null;
                        const item = payload[0].payload as CategorySlice;
                        return (
                          <div className="bg-slate-900 text-white p-3 rounded-xl shadow-xl border border-slate-700 text-xs min-w-[205px] space-y-1.5">
                            <div className="flex items-center gap-2 font-bold text-slate-100 border-b border-slate-700 pb-1.5">
                              <span
                                className="w-2.5 h-2.5 rounded-xs shrink-0"
                                style={{ backgroundColor: item.color }}
                              />
                              <span className="truncate">{item.name}</span>
                            </div>
                            <div className="space-y-1 font-mono tabular-nums text-[11px]">
                              <div className="flex justify-between gap-4 text-indigo-300">
                                <span>{valueMetric === 'nbv' ? 'Net Book Value:' : 'Acquisition Cost:'}</span>
                                <span className="font-bold">{formatINR(item.value)}</span>
                              </div>
                              <div className="flex justify-between gap-4 text-slate-300">
                                <span>Portfolio Share:</span>
                                <span className="font-semibold">{item.percentage}%</span>
                              </div>
                              <div className="flex justify-between gap-4 text-slate-400">
                                <span>Active Units:</span>
                                <span>{item.count}</span>
                              </div>
                              {valueMetric === 'nbv' && (
                                <div className="flex justify-between gap-4 text-slate-400 border-t border-slate-800 pt-1">
                                  <span>Gross Cost:</span>
                                  <span>{formatINR(item.acquisitionCost)}</span>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      }}
                    />
                  </PieChart>
                </ResponsiveContainer>

                {/* Center Summary Readout */}
                <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center px-4">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 truncate max-w-[112px]">
                    {highlightedCategory ? highlightedCategory.name : 'Total Value'}
                  </span>
                  <span className="text-base font-extrabold text-slate-900 dark:text-slate-100 font-mono tabular-nums mt-0.5">
                    {formatCompactINR(
                      highlightedCategory ? highlightedCategory.value : totalCategoryValue
                    )}
                  </span>
                  <span className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {highlightedCategory
                      ? `${highlightedCategory.percentage}% · ${highlightedCategory.count} units`
                      : `${activeFleet.length} active units`}
                  </span>
                </div>
              </div>

              {/* Interactive Breakdown List */}
              <div className="md:col-span-6 space-y-1.5 max-h-64 overflow-y-auto pr-1">
                {categoryData.map((slice, idx) => {
                  const isActive = activeCategoryIdx === idx;
                  return (
                    <button
                      key={slice.name}
                      type="button"
                      onMouseEnter={() => setActiveCategoryIdx(idx)}
                      onMouseLeave={() => setActiveCategoryIdx(null)}
                      onClick={() =>
                        setActiveCategoryIdx((prev) => (prev === idx ? null : idx))
                      }
                      className={`w-full text-left px-2.5 py-2 rounded-lg transition flex items-center justify-between gap-2 cursor-pointer ${
                        isActive
                          ? 'bg-slate-100 dark:bg-slate-800'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-2.5 rounded-xs shrink-0"
                          style={{ backgroundColor: slice.color }}
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
                            {slice.name}
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                            {slice.count} {slice.count === 1 ? 'unit' : 'units'} · {slice.percentage}%
                          </div>
                        </div>
                      </div>
                      <span className="text-xs font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 shrink-0">
                        {formatCompactINR(slice.value)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Card Footer */}
        <div className="pt-3 mt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span className="font-mono tabular-nums">
            Portfolio Total:{' '}
            <strong className="text-slate-800 dark:text-slate-200">
              {formatINR(totalCategoryValue)}
            </strong>
          </span>
          <button
            type="button"
            onClick={() => onNavigateTab('assets')}
            className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold flex items-center gap-0.5 cursor-pointer"
          >
            <span>Explore Register</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* ========================================================= */}
      {/* CHART 2: ASSETS BY LIFECYCLE STAGE (INTERACTIVE BAR CHART)*/}
      {/* ========================================================= */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
        <div>
          {/* Card Header */}
          <div className="flex items-start sm:items-center justify-between gap-3 flex-wrap border-b border-slate-100 dark:border-slate-800 pb-3.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                <BarChart3 className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 tracking-tight truncate">
                  Assets by Lifecycle Stage
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                  {lifecycleMode === 'status'
                    ? 'Fleet distribution from stock intake through retirement'
                    : 'Active hardware distribution by operational age bracket'}
                </p>
              </div>
            </div>

            {/* Interactive Lifecycle Dimension Switcher */}
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setLifecycleMode('status');
                  setActiveStageKey(null);
                }}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
                  lifecycleMode === 'status'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Operational Stage
              </button>
              <button
                type="button"
                onClick={() => {
                  setLifecycleMode('vintage');
                  setActiveStageKey(null);
                }}
                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
                  lifecycleMode === 'vintage'
                    ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Age Cohort
              </button>
            </div>
          </div>

          {/* Bar Chart Body */}
          {lifecycleTotalUnits === 0 ? (
            <div className="h-64 flex flex-col items-center justify-center text-slate-400 text-xs">
              <BarChart3 className="w-7 h-7 text-slate-300 dark:text-slate-700 mb-2" />
              <span>No lifecycle data available for the selected scope.</span>
            </div>
          ) : (
            <div className="pt-4">
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={lifecycleData}
                    margin={{ top: 10, right: 12, left: -12, bottom: 4 }}
                    barCategoryGap="24%"
                  >
                    <CartesianGrid
                      strokeDasharray="3 3"
                      stroke="#94a3b8"
                      strokeOpacity={0.22}
                      vertical={false}
                    />
                    <XAxis
                      dataKey="shortLabel"
                      tick={{ fontSize: 11, fill: '#94a3b8' }}
                      tickLine={false}
                      axisLine={{ stroke: '#94a3b8', strokeOpacity: 0.3 }}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 11, fill: '#94a3b8' }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: 'rgba(148, 163, 184, 0.12)' }}
                      content={({ active, payload }) => {
                        if (!active || !payload || payload.length === 0) return null;
                        const item = payload[0].payload as LifecycleBarDatum;
                        return (
                          <div className="bg-slate-900 text-white p-3 rounded-xl shadow-xl border border-slate-700 text-xs min-w-[205px] space-y-1.5">
                            <div className="flex items-center gap-2 font-bold text-slate-100 border-b border-slate-700 pb-1.5">
                              <span
                                className="w-2.5 h-2.5 rounded-xs shrink-0"
                                style={{ backgroundColor: item.color }}
                              />
                              <span>{item.stage}</span>
                            </div>
                            <div className="space-y-1 font-mono tabular-nums text-[11px]">
                              <div className="flex justify-between gap-4 text-emerald-300">
                                <span>Asset Count:</span>
                                <span className="font-bold">
                                  {item.count} ({item.percentage}%)
                                </span>
                              </div>
                              <div className="flex justify-between gap-4 text-slate-300">
                                <span>Net Book Value:</span>
                                <span className="font-semibold">{formatINR(item.netBookValue)}</span>
                              </div>
                              <div className="flex justify-between gap-4 text-slate-400">
                                <span>Acquisition Cost:</span>
                                <span>{formatINR(item.acquisitionCost)}</span>
                              </div>
                            </div>
                          </div>
                        );
                      }}
                    />
                    <Bar
                      dataKey="count"
                      name="Assets"
                      radius={[6, 6, 0, 0]}
                      maxBarSize={52}
                      onClick={(barData) => {
                        const clickedKey = (barData as unknown as LifecycleBarDatum)?.key;
                        if (clickedKey) {
                          setActiveStageKey((prev) => (prev === clickedKey ? null : clickedKey));
                        }
                      }}
                      className="cursor-pointer"
                    >
                      {lifecycleData.map((entry) => {
                        const isDimmed = activeStageKey !== null && activeStageKey !== entry.key;
                        return (
                          <Cell
                            key={entry.key}
                            fill={entry.color}
                            fillOpacity={isDimmed ? 0.35 : 0.92}
                            style={{ transition: 'fill-opacity 180ms ease' }}
                          />
                        );
                      })}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </div>

        {/* Card Footer */}
        <div className="pt-3 mt-4 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 flex-wrap">
          {highlightedStage ? (
            <div className="flex items-center gap-2 font-mono tabular-nums">
              <span
                className="w-2 h-2 rounded-xs shrink-0"
                style={{ backgroundColor: highlightedStage.color }}
              />
              <span className="text-slate-800 dark:text-slate-200 font-semibold font-sans">
                {highlightedStage.stage}:
              </span>
              <span>
                {highlightedStage.count} units ({highlightedStage.percentage}%) ·{' '}
                {formatCompactINR(highlightedStage.netBookValue)} NBV
              </span>
            </div>
          ) : (
            <span className="font-mono tabular-nums">
              Total Tracked:{' '}
              <strong className="text-slate-800 dark:text-slate-200">
                {lifecycleTotalUnits} units
              </strong>{' '}
              · Click a bar to inspect
            </span>
          )}

          <button
            type="button"
            onClick={() =>
              onNavigateTab(lifecycleMode === 'vintage' ? 'age-lifecycle' : 'lifecycle')
            }
            className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold flex items-center gap-0.5 cursor-pointer shrink-0"
          >
            <span>{lifecycleMode === 'vintage' ? 'Age Analysis' : 'Lifecycle Hub'}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
