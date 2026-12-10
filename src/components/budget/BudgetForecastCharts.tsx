import React, { useMemo } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  ComposedChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  PieChart,
  Pie,
  Cell,
} from 'recharts';
import {
  BudgetCategoryBreakdownItem,
  BudgetDomainFilter,
  BudgetForecastResponse,
  BudgetMonthlyCashflowPoint,
  BudgetRefreshItem,
} from '../../types/itamEam.ts';
import { Laptop, Factory, TrendingUp, PieChart as PieIcon, CalendarRange } from 'lucide-react';

interface BudgetForecastChartsProps {
  monthlyCashflow: BudgetMonthlyCashflowPoint[];
  categoryBreakdown: BudgetCategoryBreakdownItem[];
  domain: BudgetDomainFilter;
  domainRollup: {
    itam: { capex: number; opex: number; total: number };
    eam: { capex: number; opex: number; total: number };
  };
  fiscalYear: string;
  refreshPipeline?: BudgetRefreshItem[];
  financeReconciliation?: BudgetForecastResponse['finance_reconciliation'];
  escalationPct?: number;
}

export function formatBudgetINR(val: number, compact = false): string {
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (compact) {
    if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(2)} Cr`;
    if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(2)} L`;
    if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(1)} K`;
  }
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(num);
}

const CashflowTooltip = ({ active, payload, label }: any) => {
  if (!active || !payload || !payload.length) return null;
  const nonZero = payload.filter((p: any) => Number(p.value) > 0);
  const total = nonZero.reduce((s: number, p: any) => s + (Number(p.value) || 0), 0);
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-lg p-3 text-xs min-w-[230px]">
      <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-slate-100 dark:border-slate-800">
        <span className="font-bold text-slate-900 dark:text-slate-100">{label}</span>
        <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400 tabular-nums">
          {formatBudgetINR(total, true)}
        </span>
      </div>
      <div className="space-y-1">
        {nonZero.map((entry: any) => (
          <div key={entry.dataKey} className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300 truncate">
              <span
                className="w-2.5 h-2.5 rounded-xs shrink-0"
                style={{ backgroundColor: entry.color }}
              />
              <span className="truncate">{entry.name}</span>
            </span>
            <span className="font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200">
              {formatBudgetINR(Number(entry.value), true)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

export const BudgetForecastCharts: React.FC<BudgetForecastChartsProps> = ({
  monthlyCashflow,
  categoryBreakdown,
  domain,
  domainRollup,
  fiscalYear,
  refreshPipeline = [],
  financeReconciliation,
  escalationPct = 7,
}) => {
  const totalMix = categoryBreakdown.reduce((s, c) => s + c.amount, 0) || 1;
  const showItamStreams = domain === 'ALL' || domain === 'ITAM';
  const showEamStreams = domain === 'ALL' || domain === 'EAM';

  // Quarterly rollup derived from monthly series
  const quarters = ['Q1', 'Q2', 'Q3', 'Q4'].map((q) => {
    const rows = monthlyCashflow.filter((m) => m.quarter === q);
    const capex = rows.reduce((s, r) => s + r.total_capex, 0);
    const opex = rows.reduce((s, r) => s + r.total_opex, 0);
    return {
      quarter: q,
      months: rows.map((r) => r.label.split(' ')[0]).join('–'),
      capex,
      opex,
      total: capex + opex,
    };
  });

  const combinedTotal = domainRollup.itam.total + domainRollup.eam.total || 1;
  const itamSharePct = Math.round((domainRollup.itam.total / combinedTotal) * 100);
  const eamSharePct = 100 - itamSharePct;

  // 5-Year CapEx Replacement Cliff vs Depreciation Run-Rate Forecast
  const fiveYearCliff = useMemo(() => {
    const startYearMatch = /^(\d{4})/.exec(String(fiscalYear || '2026'));
    const baseFyStart = startYearMatch ? Number(startYearMatch[1]) : 2026;
    const annualDepBase = Number(financeReconciliation?.annualized_depreciation) || 0;
    const baseCapexYear0 = monthlyCashflow.reduce((s, m) => s + (Number(m.total_capex) || 0), 0);
    const escRate = Math.max(0, Number(escalationPct) || 0) / 100;

    if (annualDepBase <= 0 && refreshPipeline.length === 0 && baseCapexYear0 <= 0) return [];

    const buckets = Array.from({ length: 5 }, (_, offset) => {
      const y = baseFyStart + offset;
      return {
        fy: `FY ${y}-${String((y + 1) % 100).padStart(2, '0')}`,
        offset,
        overdueCapex: 0,
        scheduledCapex: 0,
        depreciationRunRate: Math.round(annualDepBase * Math.pow(0.84, offset)),
      };
    });

    // Place refresh pipeline items in matching FY bucket or Year 0 if overdue/earlier
    for (const item of refreshPipeline) {
      const dueStr = String(item.refresh_due_date || '').slice(0, 10);
      const dueYear = Number(dueStr.slice(0, 4));
      const dueMonth = Number(dueStr.slice(5, 7));
      const dueFyStart = !Number.isNaN(dueYear) && !Number.isNaN(dueMonth)
        ? dueMonth >= 4 ? dueYear : dueYear - 1
        : baseFyStart;
      const offset = Math.min(4, Math.max(0, dueFyStart - baseFyStart));
      const cost = Number(item.replacement_cost) || Number(item.original_cost) || 0;
      const escalatedCost = cost * Math.pow(1 + escRate, offset);
      if (item.priority === 'OVERDUE_BACKLOG' && offset === 0) {
        buckets[0].overdueCapex += escalatedCost;
      } else {
        buckets[offset].scheduledCapex += escalatedCost;
      }
    }

    // Ensure Year 0 includes custom CapEx & new-hire CapEx baseline if not covered by pipeline
    const year0PipelineSum = buckets[0].overdueCapex + buckets[0].scheduledCapex;
    if (baseCapexYear0 > year0PipelineSum) {
      buckets[0].scheduledCapex += baseCapexYear0 - year0PipelineSum;
    }

    return buckets.map((b) => ({
      ...b,
      overdueCapex: Math.round(b.overdueCapex),
      scheduledCapex: Math.round(b.scheduledCapex),
      totalCapex: Math.round(b.overdueCapex + b.scheduledCapex),
    }));
  }, [fiscalYear, refreshPipeline, financeReconciliation, monthlyCashflow, escalationPct]);

  return (
    <div className="space-y-5">
      {/* Main Charts Row */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
        {/* 12-Month True Cash-Flow Chart */}
        <div className="xl:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>FY {fiscalYear} Monthly Cash-Flow Schedule (CapEx + True Recurring OpEx)</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Reflects exact Monthly (WAN/Cloud/Lease), Quarterly (Master AMC/MRO), and Annual (EA/Refresh) billing outflows.
              </p>
            </div>
            <span className="text-[11px] font-mono font-semibold px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 self-start sm:self-center">
              Apr – Mar Cash Basis
            </span>
          </div>

          <div className="h-[320px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyCashflow} margin={{ top: 8, right: 8, left: 4, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148, 163, 184, 0.2)" vertical={false} />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={{ stroke: 'rgba(148,163,184,0.25)' }}
                  tickLine={false}
                />
                <YAxis
                  tickFormatter={(v) => formatBudgetINR(Number(v), true)}
                  tick={{ fontSize: 11, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  width={72}
                />
                <Tooltip content={<CashflowTooltip />} />
                <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />

                <Bar dataKey="hw_refresh_capex" name="Refresh CapEx" stackId="outflow" fill="#4f46e5" radius={[0, 0, 0, 0]} />
                {showItamStreams && (
                  <Bar dataKey="new_hire_capex" name="New Hire CapEx" stackId="outflow" fill="#818cf8" />
                )}
                <Bar dataKey="custom_capex" name="Planned CapEx Projects" stackId="outflow" fill="#10b981" />
                {showItamStreams && (
                  <Bar dataKey="cloud_iaas_opex" name="Cloud IaaS OpEx" stackId="outflow" fill="#0ea5e9" />
                )}
                {showItamStreams && (
                  <Bar dataKey="saas_sam_opex" name="SaaS / SAM OpEx" stackId="outflow" fill="#3b82f6" />
                )}
                {showItamStreams && (
                  <Bar dataKey="wan_links_opex" name="WAN / ISP Links" stackId="outflow" fill="#14b8a6" />
                )}
                <Bar dataKey="master_amc_opex" name="Master AMCs & SLAs" stackId="outflow" fill="#f59e0b" />
                <Bar dataKey="equipment_lease_opex" name="Equipment Leases" stackId="outflow" fill="#8b5cf6" />
                {showEamStreams && (
                  <Bar dataKey="eam_mro_opex" name="EAM MRO & Spares" stackId="outflow" fill="#ea580c" />
                )}
                <Bar dataKey="custom_opex" name="Planned OpEx Initiatives" stackId="outflow" fill="#ec4899" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Category Spend Mix Donut */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs flex flex-col">
          <div className="mb-3">
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <PieIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Spend Composition by Stream</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Clean separation between CapEx, SaaS (SAM), Cloud IaaS, WAN, Master AMCs & Leases.
            </p>
          </div>

          {categoryBreakdown.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-xs text-slate-400 py-10">
              No forecast spend for this filter.
            </div>
          ) : (
            <>
              <div className="h-[185px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={categoryBreakdown}
                      dataKey="amount"
                      nameKey="label"
                      cx="50%"
                      cy="50%"
                      innerRadius={50}
                      outerRadius={78}
                      paddingAngle={2}
                    >
                      {categoryBreakdown.map((item) => (
                        <Cell key={item.key} fill={item.color} />
                      ))}
                    </Pie>
                    <Tooltip
                      formatter={(val: any) => formatBudgetINR(Number(val), false)}
                      contentStyle={{
                        borderRadius: '10px',
                        fontSize: '12px',
                        borderColor: '#cbd5e1',
                      }}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>

              <div className="mt-2 space-y-1.5 flex-1 overflow-y-auto max-h-[160px] pr-1">
                {categoryBreakdown.map((item) => {
                  const pct = Math.round((item.amount / totalMix) * 1000) / 10;
                  return (
                    <div key={item.key} className="flex items-center justify-between text-xs gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-2.5 rounded-xs shrink-0"
                          style={{ backgroundColor: item.color }}
                        />
                        <span className="text-slate-700 dark:text-slate-300 truncate">{item.label}</span>
                        <span
                          className={`text-[9px] font-bold px-1.5 py-0.2 rounded uppercase ${
                            item.type === 'CAPEX'
                              ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {item.type}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 font-mono tabular-nums">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {formatBudgetINR(item.amount, true)}
                        </span>
                        <span className="text-[11px] text-slate-400 w-10 text-right">{pct}%</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Bottom Row: Quarterly Cash-Flow Summary + Consolidated Domain Split (when ALL) */}
      <div className={`grid grid-cols-1 ${domain === 'ALL' ? 'lg:grid-cols-2' : ''} gap-5`}>
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-3">
            Quarterly Outflow Summary (FY {fiscalYear})
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {quarters.map((q) => (
              <div
                key={q.quarter}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-3"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900 dark:text-slate-100">{q.quarter}</span>
                  <span className="text-[10px] font-medium text-slate-400">{q.months}</span>
                </div>
                <div className="mt-2 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {formatBudgetINR(q.total, true)}
                </div>
                <div className="mt-1.5 space-y-0.5 text-[11px] font-mono tabular-nums">
                  <div className="flex justify-between text-indigo-600 dark:text-indigo-400">
                    <span>CapEx</span>
                    <span>{formatBudgetINR(q.capex, true)}</span>
                  </div>
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>OpEx</span>
                    <span>{formatBudgetINR(q.opex, true)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {domain === 'ALL' && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs flex flex-col justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-1">
                ITAM vs. EAM Consolidated Budget Split
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
                Side-by-side domain allocation across IT infrastructure & enterprise physical plant assets.
              </p>

              {/* Stacked share bar */}
              <div className="w-full h-3 rounded-full overflow-hidden flex bg-slate-100 dark:bg-slate-800 mb-4">
                <div
                  className="bg-blue-600 h-full transition-all"
                  style={{ width: `${itamSharePct}%` }}
                  title={`ITAM ${itamSharePct}%`}
                />
                <div
                  className="bg-amber-500 h-full transition-all"
                  style={{ width: `${eamSharePct}%` }}
                  title={`EAM ${eamSharePct}%`}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-blue-200/80 dark:border-blue-900/60 bg-blue-50/50 dark:bg-blue-950/30 p-3">
                <div className="flex items-center justify-between text-xs font-bold text-blue-700 dark:text-blue-300">
                  <span className="flex items-center gap-1.5">
                    <Laptop className="w-3.5 h-3.5" />
                    ITAM Domain
                  </span>
                  <span className="font-mono">{itamSharePct}%</span>
                </div>
                <div className="mt-1.5 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {formatBudgetINR(domainRollup.itam.total, true)}
                </div>
                <div className="mt-1 text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                  CapEx {formatBudgetINR(domainRollup.itam.capex, true)} · OpEx {formatBudgetINR(domainRollup.itam.opex, true)}
                </div>
              </div>

              <div className="rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/30 p-3">
                <div className="flex items-center justify-between text-xs font-bold text-amber-800 dark:text-amber-300">
                  <span className="flex items-center gap-1.5">
                    <Factory className="w-3.5 h-3.5" />
                    EAM Domain
                  </span>
                  <span className="font-mono">{eamSharePct}%</span>
                </div>
                <div className="mt-1.5 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {formatBudgetINR(domainRollup.eam.total, true)}
                </div>
                <div className="mt-1 text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                  CapEx {formatBudgetINR(domainRollup.eam.capex, true)} · OpEx {formatBudgetINR(domainRollup.eam.opex, true)}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 5-Year CapEx Replacement Cliff vs Depreciation Run-Rate Forecast */}
      {fiveYearCliff.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                <CalendarRange className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  5-Year Replacement CapEx Cliff vs. Depreciation Run-Rate
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Compares overdue/scheduled asset refresh CapEx waves ({escalationPct}% escalation) against declining existing-fleet depreciation
                </p>
              </div>
            </div>
          </div>

          <div className="h-[225px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={fiveYearCliff} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148, 163, 184, 0.2)" vertical={false} />
                <XAxis dataKey="fy" tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={(v) => formatBudgetINR(Number(v), true)} tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} width={72} />
                <Tooltip
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2 text-xs shadow-xl min-w-[215px]">
                        <div className="font-semibold text-slate-100 mb-1">{label} Outlook</div>
                        <div className="space-y-0.5 font-mono tabular-nums">
                          {row.overdueCapex > 0 && <div className="text-rose-300">Overdue Refresh Backlog: {formatBudgetINR(row.overdueCapex, true)}</div>}
                          <div className="text-indigo-300">Scheduled Replacement CapEx: {formatBudgetINR(row.scheduledCapex, true)}</div>
                          <div className="text-emerald-300">Existing Depreciation Shield: {formatBudgetINR(row.depreciationRunRate, true)}</div>
                        </div>
                      </div>
                    );
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="overdueCapex" name="Overdue Backlog CapEx" stackId="cliff" fill="#ef4444" maxBarSize={38} />
                <Bar dataKey="scheduledCapex" name="Scheduled Refresh CapEx" stackId="cliff" fill="#4f46e5" radius={[3, 3, 0, 0]} maxBarSize={38} />
                <Line type="monotone" dataKey="depreciationRunRate" name="Book Depreciation Run-Rate" stroke="#10b981" strokeWidth={2.5} dot={{ r: 3.5 }} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
};
