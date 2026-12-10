import React, { useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  ComposedChart,
  Line,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ReferenceLine,
} from 'recharts';
import { BarChart3, TrendingUp } from 'lucide-react';

export interface TaxBlockChartRow {
  block_id: number;
  block_code: string;
  block_name: string;
  statutory_rate: number;
  statutory_rate_percent: string;
  asset_count: number;
  opening_wdv?: number;
  additions_gt_180?: number;
  additions_lt_180?: number;
  total_tax_depreciation: number;
  closing_tax_wdv: number;
  total_book_nbv: number;
  book_vs_tax_diff: number;
}

interface TaxAnalyticsChartsProps {
  blocks: TaxBlockChartRow[];
  fiscalYear: string;
  onSelectBlock?: (blockId: number) => void;
}

function formatCompactINR(val: number): string {
  const num = Number(val) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(1)}Cr`;
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(0)}K`;
  return `${sign}₹${Math.round(abs)}`;
}

function formatFullINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

export const TaxAnalyticsCharts: React.FC<TaxAnalyticsChartsProps> = ({
  blocks,
  fiscalYear,
  onSelectBlock,
}) => {
  const [viewMode, setViewMode] = useState<'wdv' | 'timing'>('wdv');

  const blockBarData = useMemo(() => {
    return (blocks || [])
      .map((b) => {
        const shortName =
          b.block_name.length > 20 ? `${b.block_name.slice(0, 19)}…` : b.block_name;
        return {
          block_id: b.block_id,
          name: shortName,
          fullName: b.block_name,
          block_code: b.block_code,
          rateLabel: b.statutory_rate_percent,
          bookNbv: Math.round(Number(b.total_book_nbv) || 0),
          taxWdv: Math.round(Number(b.closing_tax_wdv) || 0),
          taxDep: Math.round(Number(b.total_tax_depreciation) || 0),
          timingDiff: Math.round(Number(b.book_vs_tax_diff) || 0),
          dtl: Math.round((Number(b.book_vs_tax_diff) || 0) * 0.2517),
        };
      })
      .filter((b) => b.bookNbv > 0 || b.taxWdv > 0 || b.taxDep > 0);
  }, [blocks]);

  // 6-Year WDV vs Book NBV divergence curve using each block's statutory IT rate vs blended SLM/Book decay
  const projectionCurve = useMemo(() => {
    if (!blocks || blocks.length === 0) return [];
    const startYearMatch = /^(\d{4})/.exec(String(fiscalYear || '2026'));
    const baseYear = startYearMatch ? Number(startYearMatch[1]) : 2026;

    // Initialize state per block from current FY closing balances
    let state = blocks.map((b) => {
      const taxWdv = Math.max(0, Number(b.closing_tax_wdv) || 0);
      const bookNbv = Math.max(0, Number(b.total_book_nbv) || 0);
      const rate = Math.min(0.6, Math.max(0.05, Number(b.statutory_rate) || 0.15));
      // Conservative straight-line book runoff rate based on typical Schedule II useful life vs IT rate
      const estBookAnnualRunoff = bookNbv * Math.min(0.25, Math.max(0.08, rate * 0.65));
      return {
        taxWdv,
        bookNbv,
        rate,
        estBookAnnualRunoff,
      };
    });

    const points: Array<{
      fy: string;
      bookNbv: number;
      taxWdv: number;
      timingDiff: number;
      deferredTax: number;
    }> = [];

    for (let i = 0; i < 6; i++) {
      const fyLabel = `FY ${baseYear + i}-${String((baseYear + i + 1) % 100).padStart(2, '0')}`;
      const sumBook = state.reduce((s, x) => s + x.bookNbv, 0);
      const sumTax = state.reduce((s, x) => s + x.taxWdv, 0);
      const diff = sumBook - sumTax;
      points.push({
        fy: fyLabel,
        bookNbv: Math.round(sumBook),
        taxWdv: Math.round(sumTax),
        timingDiff: Math.round(diff),
        deferredTax: Math.round(diff * 0.2517),
      });

      state = state.map((x) => ({
        ...x,
        taxWdv: Math.max(0, x.taxWdv * (1 - x.rate)),
        bookNbv: Math.max(x.bookNbv * 0.05, x.bookNbv - x.estBookAnnualRunoff),
      }));
    }

    return points;
  }, [blocks, fiscalYear]);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
      {/* Left: Book NBV vs Tax WDV by Block */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs flex flex-col">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <BarChart3 className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Book NBV vs. Tax WDV by Block
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Compare Companies Act carrying value vs IT Act Sec 32 closing WDV (click bar to drill)
              </p>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 bg-slate-50 dark:bg-slate-800/70 text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => setViewMode('wdv')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                viewMode === 'wdv'
                  ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Book vs Tax
            </button>
            <button
              type="button"
              onClick={() => setViewMode('timing')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                viewMode === 'timing'
                  ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Timing Diff
            </button>
          </div>
        </div>

        {blockBarData.length === 0 ? (
          <div className="h-[245px] flex items-center justify-center text-xs text-slate-400">
            No taxable asset block balances available for visualization.
          </div>
        ) : (
          <div className="h-[245px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={blockBarData}
                margin={{ top: 8, right: 10, left: 0, bottom: 4 }}
                onClick={(state: any) => {
                  const payload = state?.activePayload?.[0]?.payload;
                  if (payload?.block_id && onSelectBlock) {
                    onSelectBlock(payload.block_id);
                  }
                }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 10, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  interval={0}
                  angle={blockBarData.length > 4 ? -12 : 0}
                  textAnchor={blockBarData.length > 4 ? 'end' : 'middle'}
                  height={blockBarData.length > 4 ? 42 : 24}
                />
                <YAxis
                  tickFormatter={formatCompactINR}
                  tick={{ fontSize: 10, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  width={56}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(99, 102, 241, 0.08)' }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2.5 shadow-xl text-xs min-w-[220px]">
                        <div className="font-semibold text-slate-100">
                          {row.fullName} ({row.rateLabel})
                        </div>
                        <div className="mt-1.5 space-y-1 font-mono tabular-nums">
                          <div className="flex justify-between gap-4">
                            <span className="text-emerald-300">Book NBV (Sch II):</span>
                            <span>{formatFullINR(row.bookNbv)}</span>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="text-indigo-300">Closing Tax WDV:</span>
                            <span>{formatFullINR(row.taxWdv)}</span>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="text-sky-300">Allowable Tax Dep:</span>
                            <span>{formatFullINR(row.taxDep)}</span>
                          </div>
                          <div className="flex justify-between gap-4 pt-1 border-t border-slate-700">
                            <span className="text-amber-300">
                              {row.timingDiff >= 0 ? 'Taxable Diff (DTL):' : 'Deductible Diff (DTA):'}
                            </span>
                            <span>{formatFullINR(Math.abs(row.dtl))}</span>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                />
                {viewMode === 'wdv' ? (
                  <>
                    <Bar dataKey="bookNbv" name="Book NBV (Sch II)" fill="#10b981" radius={[4, 4, 0, 0]} maxBarSize={24} className="cursor-pointer" />
                    <Bar dataKey="taxWdv" name="Closing Tax WDV" fill="#6366f1" radius={[4, 4, 0, 0]} maxBarSize={24} className="cursor-pointer" />
                    <Bar dataKey="taxDep" name="Tax Depreciation" fill="#0ea5e9" radius={[4, 4, 0, 0]} maxBarSize={24} className="cursor-pointer" />
                  </>
                ) : (
                  <>
                    <ReferenceLine y={0} stroke="#64748b" strokeDasharray="3 3" />
                    <Bar dataKey="timingDiff" name="Timing Difference (Book - Tax)" fill="#f59e0b" radius={[4, 4, 0, 0]} maxBarSize={28} className="cursor-pointer" />
                    <Bar dataKey="dtl" name="Est. DTL / (DTA) @ 25.17%" fill="#6366f1" radius={[4, 4, 0, 0]} maxBarSize={28} className="cursor-pointer" />
                  </>
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Right: 6-Year Book vs Tax Divergence & Deferred Tax Curve */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs flex flex-col">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <TrendingUp className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                6-Year WDV Divergence &amp; Deferred Tax Curve
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Projected convergence of Companies Act Book NBV vs IT Act WDV &amp; Ind AS 12 timing reversal
              </p>
            </div>
          </div>
        </div>

        {projectionCurve.length === 0 ? (
          <div className="h-[245px] flex items-center justify-center text-xs text-slate-400">
            Insufficient block data to model divergence curve.
          </div>
        ) : (
          <div className="h-[245px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={projectionCurve} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                <defs>
                  <linearGradient id="taxBookNbvGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.22} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                <XAxis dataKey="fy" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis
                  tickFormatter={formatCompactINR}
                  tick={{ fontSize: 10, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                  width={56}
                />
                <Tooltip
                  content={({ active, payload, label }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2.5 shadow-xl text-xs min-w-[215px]">
                        <div className="font-semibold text-slate-100 mb-1.5">{label} Projection</div>
                        <div className="space-y-1 font-mono tabular-nums">
                          <div className="flex justify-between gap-4">
                            <span className="text-emerald-300">Book NBV:</span>
                            <span>{formatFullINR(row.bookNbv)}</span>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="text-indigo-300">Tax WDV:</span>
                            <span>{formatFullINR(row.taxWdv)}</span>
                          </div>
                          <div className="flex justify-between gap-4 pt-1 border-t border-slate-700">
                            <span className="text-amber-300">
                              {row.deferredTax >= 0 ? 'Est. DTL:' : 'Est. DTA:'}
                            </span>
                            <span>{formatFullINR(Math.abs(row.deferredTax))}</span>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Area
                  type="monotone"
                  dataKey="bookNbv"
                  name="Book NBV"
                  stroke="#10b981"
                  strokeWidth={2}
                  fill="url(#taxBookNbvGrad)"
                />
                <Line
                  type="monotone"
                  dataKey="taxWdv"
                  name="Tax WDV (Sec 32)"
                  stroke="#6366f1"
                  strokeWidth={2.5}
                  dot={{ r: 3 }}
                />
                <Bar
                  dataKey="deferredTax"
                  name="Est. DTL / (DTA)"
                  fill="#f59e0b"
                  fillOpacity={0.7}
                  radius={[3, 3, 0, 0]}
                  maxBarSize={18}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
};
