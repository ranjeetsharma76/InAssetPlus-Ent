/**
 * EAM Interactive Analytics Charts — Recharts Visualizations tailored specifically to Enterprise Physical Assets
 * Chart 1: Physical Fleet by EAM Class & Plant/Site (BarChart comparing Gross Cost vs NBV with Class / Site toggle)
 * Chart 2: Safety Compliance & Criticality Posture (Donut with Safety / Criticality / Status toggle & click-to-inspect)
 */
import React, { useState, useMemo } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  Legend,
  PieChart,
  Pie,
  Cell,
} from 'recharts';
import { Factory, ShieldCheck, ChevronRight } from 'lucide-react';

export interface EamEnrichedAsset {
  id: number;
  asset_number: string;
  name: string;
  classLabel: string;
  site: string;
  status: string;
  criticality: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  safety_compliance_status: 'CERTIFIED' | 'DUE_SOON' | 'OVERDUE';
  acquisition: number;
  nbv: number;
}

interface EamAnalyticsChartsProps {
  assets: EamEnrichedAsset[];
  onNavigateTab: (tab: string) => void;
}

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

export const EamAnalyticsCharts: React.FC<EamAnalyticsChartsProps> = ({
  assets,
  onNavigateTab,
}) => {
  const [groupMode, setGroupMode] = useState<'class' | 'site'>('class');
  const [postureMode, setPostureMode] = useState<'safety' | 'criticality' | 'status'>('safety');
  const [selectedSlice, setSelectedSlice] = useState<string | null>(null);

  const barData = useMemo(() => {
    const map = new Map<string, { name: string; fullName: string; count: number; gross: number; nbv: number }>();
    for (const a of assets) {
      const fullName = groupMode === 'class' ? a.classLabel : a.site;
      const shortName = fullName.length > 16 ? `${fullName.slice(0, 15)}…` : fullName;
      const cur = map.get(fullName) || { name: shortName, fullName, count: 0, gross: 0, nbv: 0 };
      cur.count += 1;
      cur.gross += a.acquisition;
      cur.nbv += a.nbv;
      map.set(fullName, cur);
    }
    return Array.from(map.values())
      .sort((a, b) => b.gross - a.gross)
      .slice(0, 7);
  }, [assets, groupMode]);

  const postureSlices = useMemo(() => {
    const map = new Map<string, { name: string; count: number; value: number; color: string }>();

    if (postureMode === 'safety') {
      const defs = [
        { key: 'CERTIFIED', name: 'Safety Certified', color: '#10b981' },
        { key: 'DUE_SOON', name: 'Calibration Due Soon', color: '#f59e0b' },
        { key: 'OVERDUE', name: 'Overdue Inspection', color: '#ef4444' },
      ];
      for (const d of defs) map.set(d.key, { name: d.name, count: 0, value: 0, color: d.color });
      for (const a of assets) {
        const cur = map.get(a.safety_compliance_status) || map.get('CERTIFIED')!;
        cur.count += 1;
        cur.value += a.acquisition;
      }
      return Array.from(map.values()).filter((s) => s.count > 0);
    }

    if (postureMode === 'criticality') {
      const defs = [
        { key: 'CRITICAL', name: 'Critical Tier', color: '#ef4444' },
        { key: 'HIGH', name: 'High Priority', color: '#f59e0b' },
        { key: 'MEDIUM', name: 'Medium Priority', color: '#3b82f6' },
        { key: 'LOW', name: 'Low Priority', color: '#10b981' },
      ];
      for (const d of defs) map.set(d.key, { name: d.name, count: 0, value: 0, color: d.color });
      for (const a of assets) {
        const cur = map.get(a.criticality) || map.get('MEDIUM')!;
        cur.count += 1;
        cur.value += a.acquisition;
      }
      return Array.from(map.values()).filter((s) => s.count > 0);
    }

    const statusDefs = [
      { key: 'IN_USE', name: 'Operational (In Use)', color: '#10b981' },
      { key: 'IN_STOCK', name: 'Standby / Depot', color: '#3b82f6' },
      { key: 'IN_REPAIR', name: 'Under Maintenance', color: '#f59e0b' },
      { key: 'PENDING_DISPOSAL', name: 'Pending Decommission', color: '#ef4444' },
    ];
    for (const d of statusDefs) map.set(d.key, { name: d.name, count: 0, value: 0, color: d.color });
    for (const a of assets) {
      const cur = map.get(a.status);
      if (cur) {
        cur.count += 1;
        cur.value += a.acquisition;
      }
    }
    return Array.from(map.values()).filter((s) => s.count > 0);
  }, [assets, postureMode]);

  const totalUnits = assets.length;
  const inspectedSlice = postureSlices.find((s) => s.name === selectedSlice) || null;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 min-w-0">
      {/* CHART 1: PHYSICAL FLEET BY EAM CLASS & SITE */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <Factory className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                Physical Fleet Capitalization &amp; Sites
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Gross acquisition value vs. net book value by equipment class or plant location
              </p>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-0.5 text-[11px] font-semibold">
            <button
              onClick={() => setGroupMode('class')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                groupMode === 'class'
                  ? 'bg-white dark:bg-slate-900 text-amber-600 dark:text-amber-400 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              EAM Class
            </button>
            <button
              onClick={() => setGroupMode('site')}
              className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                groupMode === 'site'
                  ? 'bg-white dark:bg-slate-900 text-amber-600 dark:text-amber-400 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              Plant / Site
            </button>
          </div>
        </div>

        {barData.length === 0 ? (
          <div className="h-60 flex items-center justify-center text-xs text-slate-400">
            No active enterprise physical assets in current scope.
          </div>
        ) : (
          <div className="h-60 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={barData} margin={{ top: 8, right: 12, left: 4, bottom: 8 }}>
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
                  formatter={(val: any, name: any) => [formatFullINR(Number(val)), name]}
                  labelFormatter={(_label, payload) => {
                    const row = payload?.[0]?.payload;
                    return row ? `${row.fullName} (${row.count} units)` : _label;
                  }}
                  contentStyle={{
                    fontSize: '12px',
                    borderRadius: '10px',
                    border: '1px solid #cbd5e1',
                    backgroundColor: '#0f172a',
                    color: '#f8fafc',
                  }}
                />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
                <Bar dataKey="gross" name="Gross Acquisition" fill="#d97706" radius={[5, 5, 0, 0]} maxBarSize={28} />
                <Bar dataKey="nbv" name="Net Book Value" fill="#10b981" radius={[5, 5, 0, 0]} maxBarSize={28} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-[11px]">
          <span className="text-slate-500 dark:text-slate-400">
            Total Physical Plant Value:{' '}
            <strong className="font-mono text-slate-800 dark:text-slate-200">
              {formatFullINR(assets.reduce((s, a) => s + a.acquisition, 0))}
            </strong>
          </span>
          <button
            onClick={() => onNavigateTab('eam-hierarchy')}
            className="text-amber-600 dark:text-amber-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
          >
            <span>Open EAM Hierarchy</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* CHART 2: OPERATIONAL READINESS & SAFETY RISK MATRIX */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
        <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                Safety Compliance &amp; Risk Posture
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Click any segment to inspect statutory readiness &amp; criticality exposure
              </p>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-0.5 text-[11px] font-semibold">
            {(
              [
                { id: 'safety', label: 'Safety' },
                { id: 'criticality', label: 'Criticality' },
                { id: 'status', label: 'Status' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => {
                  setPostureMode(opt.id);
                  setSelectedSlice(null);
                }}
                className={`px-2.5 py-1 rounded-md transition cursor-pointer ${
                  postureMode === opt.id
                    ? 'bg-white dark:bg-slate-900 text-amber-600 dark:text-amber-400 shadow-2xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {postureSlices.length === 0 ? (
          <div className="h-60 flex items-center justify-center text-xs text-slate-400">
            No physical asset telemetry available.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
            <div className="sm:col-span-6 h-56 relative">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={postureSlices}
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
                    {postureSlices.map((entry) => (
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
                      `${value} assets (${formatFullINR(props?.payload?.value || 0)})`,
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
                  {inspectedSlice ? inspectedSlice.name : 'EAM Fleet'}
                </span>
                {inspectedSlice && (
                  <span className="text-[10px] font-mono font-bold text-amber-600 dark:text-amber-400 mt-0.5">
                    {formatCompactINR(inspectedSlice.value)}
                  </span>
                )}
              </div>
            </div>

            <div className="sm:col-span-6 space-y-2">
              {postureSlices.map((s) => {
                const pct = totalUnits > 0 ? Math.round((s.count / totalUnits) * 100) : 0;
                const active = selectedSlice === s.name;
                return (
                  <button
                    key={s.name}
                    onClick={() => setSelectedSlice((prev) => (prev === s.name ? null : s.name))}
                    className={`w-full text-left p-2 rounded-lg border transition cursor-pointer ${
                      active
                        ? 'border-amber-300 dark:border-amber-700 bg-amber-50/60 dark:bg-amber-950/40'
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

        <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-[11px]">
          <span className="text-slate-500 dark:text-slate-400">
            Net Plant Book Value:{' '}
            <strong className="font-mono text-emerald-600 dark:text-emerald-400">
              {formatFullINR(assets.reduce((s, a) => s + a.nbv, 0))}
            </strong>
          </span>
          <button
            onClick={() => onNavigateTab('eam-meters')}
            className="text-amber-600 dark:text-amber-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
          >
            <span>PM &amp; Safety Schedules</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
