import React, { useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  PieChart,
  Pie,
  Cell,
} from 'recharts';
import { Asset } from '../types/inasset.ts';
import { BarChart3, PieChart as PieChartIcon, GitCommitHorizontal } from 'lucide-react';

interface FinanceAnalyticsChartsProps {
  summaryData: any;
  assets?: Asset[];
}

const formatCompactINR = (val: number) => {
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  if (abs >= 1e7) return `₹${(num / 1e7).toFixed(1)}Cr`;
  if (abs >= 1e5) return `₹${(num / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `₹${(num / 1e3).toFixed(0)}K`;
  return `₹${Math.round(num)}`;
};

const formatFullINR = (val: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);

const PIE_COLORS = ['#10b981', '#0ea5e9', '#6366f1', '#f59e0b', '#64748b'];

export const FinanceAnalyticsCharts: React.FC<FinanceAnalyticsChartsProps> = ({
  summaryData,
  assets = [],
}) => {
  const [barDimension, setBarDimension] = useState<'category' | 'site'>('category');
  const [pieMode, setPieMode] = useState<'method' | 'depreciation'>('method');

  // Grouped BarChart data: Gross Acquisition vs Accumulated Depreciation vs NBV
  const valuationData = useMemo(() => {
    const source =
      barDimension === 'category'
        ? summaryData?.categoryBreakdown || []
        : summaryData?.siteBreakdown || [];

    return [...source]
      .map((row: any) => ({
        name: barDimension === 'category' ? row.category || 'Other' : row.site || 'Unassigned',
        acquisition: Math.round(Number(row.acquisition) || 0),
        depreciation: Math.round(Number(row.depreciation) || 0),
        nbv: Math.round(Number(row.nbv) || 0),
      }))
      .sort((a, b) => b.acquisition - a.acquisition)
      .slice(0, 7);
  }, [summaryData, barDimension]);

  // Donut data: SLM vs WDV NBV composition OR Depreciating vs Fully Depreciated
  const compositionData = useMemo(() => {
    if (pieMode === 'method') {
      const slmNbv = Math.round(Number(summaryData?.totals?.slm?.netBookValue) || 0);
      const wdvNbv = Math.round(Number(summaryData?.totals?.wdv?.netBookValue) || 0);
      const slmDep = Math.round(Number(summaryData?.totals?.slm?.accumulatedDepreciation) || 0);
      const wdvDep = Math.round(Number(summaryData?.totals?.wdv?.accumulatedDepreciation) || 0);

      const items = [
        { name: 'SLM Net Book Value', value: slmNbv, color: '#10b981' },
        { name: 'WDV Net Book Value', value: wdvNbv, color: '#0ea5e9' },
        { name: 'SLM Acc. Depreciation', value: slmDep, color: '#f59e0b' },
        { name: 'WDV Acc. Depreciation', value: wdvDep, color: '#6366f1' },
      ].filter((item) => item.value > 0);

      if (items.length > 0) return items;
    }

    // Depreciating vs Fully Depreciated vs Disposed by Asset count/value
    const activeAssets = assets.filter((a) => a.status !== 'DISPOSED');
    let activeDepreciating = 0;
    let fullyDepreciated = 0;
    let nonDepreciating = 0;

    for (const a of activeAssets) {
      const cost = Number(a.acquisition_cost) || 0;
      const nbv = Number(a.netBookValue ?? cost) || 0;
      const residual = Number(a.residual_value ?? cost * 0.05) || 0;
      if (cost <= 0) {
        nonDepreciating += 1;
      } else if (a.isFullyDepreciated || nbv <= residual + 1) {
        fullyDepreciated += 1;
      } else {
        activeDepreciating += 1;
      }
    }

    const disposedCount = assets.filter((a) => a.status === 'DISPOSED').length;
    return [
      { name: 'Active Depreciating', value: activeDepreciating, color: '#10b981' },
      { name: 'At Residual / Fully Dep.', value: fullyDepreciated, color: '#f59e0b' },
      { name: 'Disposed / Retired', value: disposedCount, color: '#64748b' },
      { name: 'Zero-Cost / Tracked', value: nonDepreciating, color: '#6366f1' },
    ].filter((item) => item.value > 0);
  }, [summaryData, assets, pieMode]);

  const compositionTotal = useMemo(
    () => compositionData.reduce((sum, item) => sum + item.value, 0),
    [compositionData]
  );

  // Schedule III Gross-to-NBV Valuation Waterfall Bridge
  const waterfallData = useMemo(() => {
    const gross = Math.round(
      Number(summaryData?.totals?.grossAcquisitionCost ?? summaryData?.totals?.acquisitionValue ?? 0)
    );
    const slmDep = Math.round(Number(summaryData?.totals?.slm?.accumulatedDepreciation) || 0);
    const wdvDep = Math.round(Number(summaryData?.totals?.wdv?.accumulatedDepreciation) || 0);
    const totalDep = Math.round(Number(summaryData?.totals?.accumulatedDepreciation) || slmDep + wdvDep);
    const closingNbv = Math.round(
      Number(summaryData?.totals?.netBookValue ?? Math.max(0, gross - totalDep))
    );

    if (gross <= 0) return [];

    const hasSplit = slmDep > 0 && wdvDep > 0;
    const afterSlm = Math.max(0, gross - slmDep);

    if (hasSplit) {
      return [
        { step: 'Gross Block', base: 0, delta: gross, actual: gross, fill: '#6366f1', kind: 'TOTAL' },
        { step: 'Less: SLM Dep.', base: afterSlm, delta: slmDep, actual: -slmDep, fill: '#f59e0b', kind: 'DEDUCT' },
        { step: 'Less: WDV Dep.', base: closingNbv, delta: wdvDep, actual: -wdvDep, fill: '#fb923c', kind: 'DEDUCT' },
        { step: 'Closing NBV', base: 0, delta: closingNbv, actual: closingNbv, fill: '#10b981', kind: 'TOTAL' },
      ];
    }

    return [
      { step: 'Gross Block', base: 0, delta: gross, actual: gross, fill: '#6366f1', kind: 'TOTAL' },
      { step: 'Less: Acc. Dep.', base: closingNbv, delta: totalDep, actual: -totalDep, fill: '#f59e0b', kind: 'DEDUCT' },
      { step: 'Closing NBV', base: 0, delta: closingNbv, actual: closingNbv, fill: '#10b981', kind: 'TOTAL' },
    ];
  }, [summaryData]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
      {/* Left 7 Cols: Gross Cost vs Acc. Depreciation vs NBV */}
      <div className="xl:col-span-7 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0">
              <BarChart3 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                Capitalization vs. Book Value Breakdown
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Gross acquisition cost, accumulated depreciation & net book value
              </p>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 p-0.5 text-[11px] font-semibold shrink-0">
            <button
              type="button"
              onClick={() => setBarDimension('category')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer whitespace-nowrap ${
                barDimension === 'category'
                  ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              By Category
            </button>
            <button
              type="button"
              onClick={() => setBarDimension('site')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer whitespace-nowrap ${
                barDimension === 'site'
                  ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              By Site
            </button>
          </div>
        </div>

        {/* Clean inline legend */}
        <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-500 dark:text-slate-400 mb-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-slate-400 dark:bg-slate-500" />
            Gross Cost
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-amber-500" />
            Acc. Depreciation
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500" />
            Net Book Value
          </span>
        </div>

        {valuationData.length === 0 ? (
          <div className="flex-1 min-h-[240px] flex items-center justify-center text-xs text-slate-400">
            No financial valuation data available for this entity and date.
          </div>
        ) : (
          <div className="w-full h-[250px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={valuationData} margin={{ top: 8, right: 8, left: 0, bottom: 4 }} barGap={2}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#94a3b8" strokeOpacity={0.2} />
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  interval={0}
                  tickFormatter={(v: string) => (v.length > 12 ? `${v.slice(0, 11)}…` : v)}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  width={62}
                  tickFormatter={(val) => formatCompactINR(Number(val))}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(148, 163, 184, 0.08)' }}
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2.5 shadow-xl text-xs space-y-1">
                        <div className="font-bold text-slate-100 pb-1 border-b border-slate-800">{label}</div>
                        {payload.map((entry: any) => (
                          <div key={entry.dataKey} className="flex items-center justify-between gap-4 font-mono tabular-nums">
                            <span className="flex items-center gap-1.5 text-slate-300 font-sans">
                              <span className="w-2 h-2 rounded-xs" style={{ backgroundColor: entry.color }} />
                              {entry.name}
                            </span>
                            <span className="font-semibold text-white">{formatFullINR(entry.value)}</span>
                          </div>
                        ))}
                      </div>
                    );
                  }}
                />
                <Bar dataKey="acquisition" name="Gross Cost" fill="#94a3b8" radius={[4, 4, 0, 0]} maxBarSize={22} />
                <Bar dataKey="depreciation" name="Acc. Depreciation" fill="#f59e0b" radius={[4, 4, 0, 0]} maxBarSize={22} />
                <Bar dataKey="nbv" name="Net Book Value" fill="#10b981" radius={[4, 4, 0, 0]} maxBarSize={22} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Right 5 Cols: Book Method & Depreciation Composition Donut */}
      <div className="xl:col-span-5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-sky-50 dark:bg-sky-950/50 border border-sky-200 dark:border-sky-800/70 flex items-center justify-center text-sky-600 dark:text-sky-400 shrink-0">
              <PieChartIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                Book Depreciation Composition
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {pieMode === 'method' ? 'SLM vs WDV book value split' : 'Fleet depreciation status mix'}
              </p>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 p-0.5 text-[11px] font-semibold shrink-0">
            <button
              type="button"
              onClick={() => setPieMode('method')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer whitespace-nowrap ${
                pieMode === 'method'
                  ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              SLM / WDV
            </button>
            <button
              type="button"
              onClick={() => setPieMode('depreciation')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer whitespace-nowrap ${
                pieMode === 'depreciation'
                  ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Runout Status
            </button>
          </div>
        </div>

        {compositionData.length === 0 ? (
          <div className="flex-1 min-h-[240px] flex items-center justify-center text-xs text-slate-400">
            No depreciation composition data available.
          </div>
        ) : (
          <div className="flex-1 flex flex-col sm:flex-row items-center gap-4">
            <div className="w-full sm:w-[195px] h-[210px] shrink-0 relative">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={compositionData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={56}
                    outerRadius={82}
                    paddingAngle={2}
                    strokeWidth={0}
                  >
                    {compositionData.map((entry, idx) => (
                      <Cell key={entry.name} fill={entry.color || PIE_COLORS[idx % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      const item = payload[0];
                      const val = Number(item.value) || 0;
                      const pct = compositionTotal > 0 ? ((val / compositionTotal) * 100).toFixed(1) : '0.0';
                      return (
                        <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2 shadow-xl text-xs">
                          <div className="font-semibold text-slate-100">{item.name}</div>
                          <div className="font-mono tabular-nums text-emerald-300 mt-0.5">
                            {pieMode === 'method' ? formatFullINR(val) : `${val} assets`} ({pct}%)
                          </div>
                        </div>
                      );
                    }}
                  />
                </PieChart>
              </ResponsiveContainer>
              <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
                  {pieMode === 'method' ? 'Total Basis' : 'Total Fleet'}
                </span>
                <span className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                  {pieMode === 'method' ? formatCompactINR(compositionTotal) : compositionTotal.toLocaleString('en-IN')}
                </span>
              </div>
            </div>

            <div className="flex-1 w-full space-y-2.5 min-w-0">
              {compositionData.map((item) => {
                const pct = compositionTotal > 0 ? Math.round((item.value / compositionTotal) * 100) : 0;
                return (
                  <div key={item.name} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="flex items-center gap-2 text-slate-700 dark:text-slate-300 truncate">
                        <span className="w-2.5 h-2.5 rounded-xs shrink-0" style={{ backgroundColor: item.color }} />
                        <span className="truncate">{item.name}</span>
                      </span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 shrink-0">
                        {pieMode === 'method' ? formatCompactINR(item.value) : item.value}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{ width: `${Math.max(pct, 2)}%`, backgroundColor: item.color }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Full Width Bottom Row: Gross-to-NBV Schedule III Bridge Waterfall */}
      {waterfallData.length > 0 && (
        <div className="xl:col-span-12 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
                <GitCommitHorizontal className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Gross Cost to Net Book Value Bridge (Waterfall)
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Schedule III carrying-amount reconciliation from Gross Acquisition Cost through Accumulated Depreciation
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3 text-[11px] font-medium text-slate-500 dark:text-slate-400">
              <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-xs bg-indigo-500" /> Gross Block</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-xs bg-amber-500" /> Acc. Depreciation</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-xs bg-emerald-500" /> Net Book Value</span>
            </div>
          </div>

          <div className="h-[195px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={waterfallData} margin={{ top: 8, right: 16, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                <XAxis dataKey="step" tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis
                  tickFormatter={(val) => formatCompactINR(Number(val))}
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  width={62}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(148, 163, 184, 0.08)' }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2 shadow-xl text-xs">
                        <div className="font-semibold text-slate-100">{row.step}</div>
                        <div className="font-mono tabular-nums text-emerald-300 mt-0.5">
                          {row.actual < 0 ? `-${formatFullINR(Math.abs(row.actual))}` : formatFullINR(row.actual)}
                        </div>
                      </div>
                    );
                  }}
                />
                <Bar dataKey="base" stackId="wf" fill="transparent" isAnimationActive={false} />
                <Bar dataKey="delta" stackId="wf" radius={[4, 4, 4, 4]} maxBarSize={52}>
                  {waterfallData.map((entry) => (
                    <Cell key={entry.step} fill={entry.fill} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
};
