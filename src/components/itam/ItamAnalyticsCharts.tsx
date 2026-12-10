/**
 * ITAM Interactive Analytics Charts — Recharts Visualizations tailored specifically to HAM & SAM
 * Chart 1: IT Fleet Composition & Telemetry (Donut with Category / OS Mix / Compliance toggle)
 * Chart 2: Software License Utilization & Annual Spend by Pool (BarChart with Seats / Spend toggle)
 */
import React, { useState, useMemo } from 'react';
import {
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Tooltip as RechartsTooltip,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Legend,
} from 'recharts';
import { Laptop, KeyRound, ChevronRight } from 'lucide-react';
import { ItamSoftwareLicense, ItamYoyProcurementResponse } from '../../types/itamEam.ts';
import { ItamYoyProcurementChart } from './ItamYoyProcurementChart.tsx';

export interface ItamEnrichedEndpoint {
  id: number;
  asset_number: string;
  name: string;
  category: string;
  site: string;
  status: string;
  os_name?: string | null;
  mdm_enrolled?: number;
  compliance_status: 'COMPLIANT' | 'DRIFT' | 'NON_COMPLIANT' | 'UNKNOWN';
  acquisition: number;
  nbv: number;
}

interface ItamAnalyticsChartsProps {
  endpoints: ItamEnrichedEndpoint[];
  licenses: ItamSoftwareLicense[];
  yoyProcurement?: ItamYoyProcurementResponse | null;
  onNavigateTab: (tab: string) => void;
  onOpenBudget?: () => void;
}

const PALETTE = ['#2563eb', '#06b6d4', '#6366f1', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

const formatCompactINR = (val: number) => {
  const num = Number(val) || 0;
  if (Math.abs(num) >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
  if (Math.abs(num) >= 1e5) return `₹${(num / 1e5).toFixed(1)} L`;
  if (Math.abs(num) >= 1e3) return `₹${(num / 1e3).toFixed(0)}k`;
  return `₹${Math.round(num)}`;
};

const formatFullINR = (val: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);

function normalizeOsFamily(osName?: string | null): string {
  const raw = (osName || '').toLowerCase();
  if (!raw) return 'Unclassified / Network';
  if (raw.includes('mac') || raw.includes('os x') || raw.includes('darwin')) return 'macOS';
  if (raw.includes('windows') || raw.includes('win')) return 'Windows';
  if (raw.includes('ubuntu') || raw.includes('linux') || raw.includes('rhel') || raw.includes('centos') || raw.includes('debian')) return 'Linux / Server OS';
  if (raw.includes('ios') || raw.includes('android')) return 'Mobile OS';
  if (raw.includes('cisco') || raw.includes('ios-xe') || raw.includes('forti') || raw.includes('firmware')) return 'Network Firmware';
  return osName || 'Other OS';
}

export const ItamAnalyticsCharts: React.FC<ItamAnalyticsChartsProps> = ({
  endpoints,
  licenses,
  yoyProcurement = null,
  onNavigateTab,
  onOpenBudget,
}) => {
  const [fleetMode, setFleetMode] = useState<'category' | 'os' | 'compliance' | 'yoy'>('category');
  const [samMode, setSamMode] = useState<'seats' | 'spend'>('seats');
  const [selectedSlice, setSelectedSlice] = useState<string | null>(null);

  const fleetSlices = useMemo(() => {
    const map = new Map<string, { name: string; count: number; value: number; color?: string }>();

    if (fleetMode === 'compliance') {
      const defs = [
        { key: 'COMPLIANT', name: 'Compliant & Managed', color: '#10b981' },
        { key: 'DRIFT', name: 'Config Drift', color: '#f59e0b' },
        { key: 'NON_COMPLIANT', name: 'Non-Compliant', color: '#ef4444' },
        { key: 'UNKNOWN', name: 'Unscanned / Unknown', color: '#94a3b8' },
      ];
      for (const d of defs) map.set(d.key, { name: d.name, count: 0, value: 0, color: d.color });
      for (const ep of endpoints) {
        const key = map.has(ep.compliance_status) ? ep.compliance_status : 'UNKNOWN';
        const cur = map.get(key)!;
        cur.count += 1;
        cur.value += ep.acquisition;
      }
      return Array.from(map.values()).filter((s) => s.count > 0);
    }

    for (const ep of endpoints) {
      const key = fleetMode === 'category' ? ep.category : normalizeOsFamily(ep.os_name);
      const cur = map.get(key) || { name: key, count: 0, value: 0 };
      cur.count += 1;
      cur.value += ep.acquisition;
      map.set(key, cur);
    }

    return Array.from(map.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 7)
      .map((item, idx) => ({ ...item, color: PALETTE[idx % PALETTE.length] }));
  }, [endpoints, fleetMode]);

  const totalUnits = endpoints.length;
  const inspectedSlice = fleetSlices.find((s) => s.name === selectedSlice) || null;

  const samPoolData = useMemo(() => {
    return [...licenses]
      .map((l) => {
        const total = Number(l.total_seats) || 0;
        const allocated = Number(l.allocated_seats) || 0;
        const available = Math.max(0, total - allocated);
        const over = Math.max(0, allocated - total);
        const annualSpend = total * (Number(l.unit_cost) || 0);
        const shortName =
          l.software_name.length > 18 ? `${l.software_name.slice(0, 17)}…` : l.software_name;
        return {
          name: shortName,
          fullName: l.software_name,
          publisher: l.publisher,
          allocated,
          available,
          over,
          total,
          utilizationPct: total > 0 ? Math.round((allocated / total) * 100) : 0,
          annualSpend,
        };
      })
      .sort((a, b) => (samMode === 'spend' ? b.annualSpend - a.annualSpend : b.total - a.total))
      .slice(0, 7);
  }, [licenses, samMode]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 min-w-0">
      {/* CHART 1: IT FLEET COMPOSITION & TELEMETRY */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <Laptop className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                {fleetMode === 'yoy'
                  ? 'Year-on-Year IT Asset Procurement (FY Apr–Mar)'
                  : 'IT Fleet Composition & Telemetry'}
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                {fleetMode === 'yoy'
                  ? 'Realized historical IT capital spend (incl. retired assets), open POs & units acquired per FY'
                  : 'Click any segment to inspect endpoint count & acquisition spend'}
              </p>
            </div>
          </div>

          <div className="inline-flex flex-wrap rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-0.5 text-[11px] font-semibold">
            {(
              [
                { id: 'category', label: 'Category' },
                { id: 'os', label: 'OS Mix' },
                { id: 'compliance', label: 'Compliance' },
                { id: 'yoy', label: 'YoY Spend' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => {
                  setFleetMode(opt.id);
                  setSelectedSlice(null);
                }}
                className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                  fleetMode === opt.id
                    ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-2xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {fleetMode === 'yoy' ? (
          <ItamYoyProcurementChart data={yoyProcurement} heightClass="h-56" />
        ) : fleetSlices.length === 0 ? (
          <div className="h-60 flex items-center justify-center text-xs text-slate-400">
            No active IT hardware endpoints in current scope.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
            <div className="sm:col-span-6 h-56 relative">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={fleetSlices}
                    dataKey="count"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={56}
                    outerRadius={84}
                    paddingAngle={2}
                    onClick={(entry) => {
                      const nextName = entry?.name ? String(entry.name) : null;
                      setSelectedSlice((prev) => (prev === nextName ? null : nextName));
                    }}
                    className="cursor-pointer outline-hidden"
                  >
                    {fleetSlices.map((entry) => (
                      <Cell
                        key={entry.name}
                        fill={entry.color}
                        opacity={!selectedSlice || selectedSlice === entry.name ? 1 : 0.35}
                        stroke="none"
                      />
                    ))}
                  </Pie>
                  <RechartsTooltip
                    formatter={(value: any, _name: any, props: any) => [
                      `${value} units (${formatFullINR(props?.payload?.value || 0)})`,
                      props?.payload?.name || '',
                    ]}
                    contentStyle={{
                      fontSize: '12px',
                      borderRadius: '10px',
                      border: '1px solid #cbd5e1',
                      backgroundColor: '#0f172a',
                      color: '#f8fafc',
                    }}
                    itemStyle={{ color: '#f8fafc' }}
                  />
                </PieChart>
              </ResponsiveContainer>

              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center px-4">
                <span className="text-xl font-extrabold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
                  {inspectedSlice ? inspectedSlice.count : totalUnits}
                </span>
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 truncate max-w-[110px]">
                  {inspectedSlice ? inspectedSlice.name : 'IT Endpoints'}
                </span>
                {inspectedSlice && (
                  <span className="text-[10px] font-mono font-bold text-blue-600 dark:text-blue-400 mt-0.5">
                    {formatCompactINR(inspectedSlice.value)}
                  </span>
                )}
              </div>
            </div>

            <div className="sm:col-span-6 space-y-2">
              {fleetSlices.map((s) => {
                const pct = totalUnits > 0 ? Math.round((s.count / totalUnits) * 100) : 0;
                const active = selectedSlice === s.name;
                return (
                  <button
                    key={s.name}
                    onClick={() => setSelectedSlice((prev) => (prev === s.name ? null : s.name))}
                    className={`w-full text-left p-2 rounded-lg border transition cursor-pointer ${
                      active
                        ? 'border-blue-300 dark:border-blue-700 bg-blue-50/60 dark:bg-blue-950/40'
                        : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs gap-2">
                      <span className="flex items-center gap-2 min-w-0 font-semibold text-slate-700 dark:text-slate-200 truncate">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: s.color }}
                        />
                        <span className="truncate">{s.name}</span>
                      </span>
                      <span className="font-mono tabular-nums text-[11px] font-bold text-slate-900 dark:text-slate-100 shrink-0">
                        {s.count} <span className="text-slate-400 font-normal">({pct}%)</span>
                      </span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full mt-1.5 overflow-hidden">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${pct}%`, backgroundColor: s.color }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          {fleetMode === 'yoy' && yoyProcurement ? (
            <span className="text-slate-500 dark:text-slate-400">
              Multi-FY IT Spend:{' '}
              <strong className="font-mono text-slate-800 dark:text-slate-200">
                {formatFullINR(yoyProcurement.total_realized_spend)}
              </strong>{' '}
              ({yoyProcurement.total_units_acquired} units
              {yoyProcurement.latest_yoy_spend_delta_pct !== null
                ? ` · ${yoyProcurement.latest_yoy_spend_delta_pct >= 0 ? '+' : ''}${yoyProcurement.latest_yoy_spend_delta_pct}% latest YoY`
                : ''}
              )
            </span>
          ) : (
            <span className="text-slate-500 dark:text-slate-400">
              Total Hardware Capitalized Value:{' '}
              <strong className="font-mono text-slate-800 dark:text-slate-200">
                {formatFullINR(endpoints.reduce((s, e) => s + e.acquisition, 0))}
              </strong>
            </span>
          )}
          <button
            onClick={() =>
              fleetMode === 'yoy' && onOpenBudget ? onOpenBudget() : onNavigateTab('itam-hardware')
            }
            className="text-blue-600 dark:text-blue-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
          >
            <span>{fleetMode === 'yoy' && onOpenBudget ? 'Open ITAM Budget' : 'Open HAM Register'}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* CHART 2: SOFTWARE LICENSE UTILIZATION & ANNUAL SPEND (SAM) */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                Software Seat Utilization &amp; Spend (SAM)
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Entitlement consumption vs. available buffer across licensed software pools
              </p>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-0.5 text-[11px] font-semibold">
            <button
              onClick={() => setSamMode('seats')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                samMode === 'seats'
                  ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Seat Usage
            </button>
            <button
              onClick={() => setSamMode('spend')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                samMode === 'spend'
                  ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Annual Spend
            </button>
          </div>
        </div>

        {samPoolData.length === 0 ? (
          <div className="h-60 flex items-center justify-center text-xs text-slate-400">
            No software license pools configured yet.
          </div>
        ) : (
          <div className="h-60 w-full">
            <ResponsiveContainer width="100%" height="100%">
              {samMode === 'seats' ? (
                <BarChart data={samPoolData} margin={{ top: 8, right: 12, left: -12, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" opacity={0.45} vertical={false} />
                  <XAxis
                    dataKey="name"
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    axisLine={false}
                    tickLine={false}
                    interval={0}
                    angle={-12}
                    textAnchor="end"
                    height={40}
                  />
                  <YAxis tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                  <RechartsTooltip
                    formatter={(val: any, name: any) => [`${val} seats`, name]}
                    labelFormatter={(_label, payload) => payload?.[0]?.payload?.fullName || _label}
                    contentStyle={{
                      fontSize: '12px',
                      borderRadius: '10px',
                      border: '1px solid #cbd5e1',
                      backgroundColor: '#0f172a',
                      color: '#f8fafc',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Bar dataKey="allocated" name="Allocated Seats" stackId="s" fill="#2563eb" radius={[0, 0, 0, 0]} maxBarSize={36} />
                  <Bar dataKey="available" name="Available Buffer" stackId="s" fill="#cbd5e1" radius={[4, 4, 0, 0]} maxBarSize={36} />
                </BarChart>
              ) : (
                <BarChart data={samPoolData} margin={{ top: 8, right: 12, left: 4, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" opacity={0.45} vertical={false} />
                  <XAxis
                    dataKey="name"
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    axisLine={false}
                    tickLine={false}
                    interval={0}
                    angle={-12}
                    textAnchor="end"
                    height={40}
                  />
                  <YAxis
                    tickFormatter={(v) => formatCompactINR(v)}
                    tick={{ fontSize: 10, fill: '#64748b' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <RechartsTooltip
                    formatter={(val: any) => [formatFullINR(Number(val)), 'Annual Entitlement Spend']}
                    labelFormatter={(_label, payload) => payload?.[0]?.payload?.fullName || _label}
                    contentStyle={{
                      fontSize: '12px',
                      borderRadius: '10px',
                      border: '1px solid #cbd5e1',
                      backgroundColor: '#0f172a',
                      color: '#f8fafc',
                    }}
                  />
                  <Bar dataKey="annualSpend" name="Annual Spend" fill="#4f46e5" radius={[6, 6, 0, 0]} maxBarSize={38} />
                </BarChart>
              )}
            </ResponsiveContainer>
          </div>
        )}

        <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-[11px]">
          <span className="text-slate-500 dark:text-slate-400">
            Total Annual SAM Spend:{' '}
            <strong className="font-mono text-slate-800 dark:text-slate-200">
              {formatFullINR(
                licenses.reduce((s, l) => s + (Number(l.total_seats) || 0) * (Number(l.unit_cost) || 0), 0)
              )}
            </strong>
          </span>
          <button
            onClick={() => onNavigateTab('itam-software')}
            className="text-blue-600 dark:text-blue-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
          >
            <span>Manage Software Pools</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
