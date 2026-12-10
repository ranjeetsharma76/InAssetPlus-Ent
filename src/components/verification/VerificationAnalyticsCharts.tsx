import React, { useMemo } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ReferenceLine,
  Cell,
} from 'recharts';
import { ClipboardCheck, ShieldAlert } from 'lucide-react';
import {
  Asset,
  VerificationCampaign,
  VerificationDiscrepancy,
} from '../../types/inasset.ts';

interface VerificationAnalyticsChartsProps {
  campaigns: VerificationCampaign[];
  discrepancies: VerificationDiscrepancy[];
  assets: Asset[];
  onSelectCampaign?: (campaign: VerificationCampaign) => void;
}

function formatCompactINR(val: number): string {
  const num = Number(val) || 0;
  if (Math.abs(num) >= 1e7) return `₹${(num / 1e7).toFixed(1)}Cr`;
  if (Math.abs(num) >= 1e5) return `₹${(num / 1e5).toFixed(1)}L`;
  if (Math.abs(num) >= 1e3) return `₹${(num / 1e3).toFixed(0)}K`;
  return `₹${Math.round(num)}`;
}

export const VerificationAnalyticsCharts: React.FC<VerificationAnalyticsChartsProps> = ({
  campaigns,
  discrepancies,
  assets,
  onSelectCampaign,
}) => {
  const campaignData = useMemo(() => {
    return (campaigns || []).slice(0, 6).map((c) => {
      const total = Number(c.total_assets) || 0;
      const verified = Number(c.verified_count) || 0;
      const disc = Number(c.discrepancies_count) || 0;
      const pending = Math.max(0, total - verified - disc);
      const shortTitle = c.title.length > 18 ? `${c.title.slice(0, 17)}…` : c.title;
      return {
        id: c.id,
        campaign: c,
        name: shortTitle,
        fullName: `${c.campaign_number} · ${c.title}`,
        verified,
        discrepancies: disc,
        pending,
        progressPct: total > 0 ? Math.round((verified / total) * 100) : 0,
      };
    });
  }, [campaigns]);

  // CARO 2020 Clause 3(i)(b): >= 10% aggregate value discrepancy materiality check per Asset Category/Class
  const caroMaterialityData = useMemo(() => {
    const assetMap = new Map<number, Asset>();
    const categoryGrossMap = new Map<string, number>();

    for (const a of assets || []) {
      if (a.status === 'DISPOSED') continue;
      assetMap.set(a.id, a);
      const cat = a.category_name || 'Unclassified';
      categoryGrossMap.set(cat, (categoryGrossMap.get(cat) || 0) + (Number(a.acquisition_cost) || 0));
    }

    const openDiscAssetsByCat = new Map<string, { assetIds: Set<number>; openTickets: number; totalTickets: number }>();
    for (const d of discrepancies || []) {
      const aid = Number(d.asset_id);
      if (!aid) continue;
      const asset = assetMap.get(aid);
      if (!asset) continue;
      const cat = asset.category_name || 'Unclassified';
      const entry = openDiscAssetsByCat.get(cat) || {
        assetIds: new Set<number>(),
        openTickets: 0,
        totalTickets: 0,
      };
      entry.totalTickets += 1;
      if (d.status !== 'RESOLVED') {
        entry.openTickets += 1;
        entry.assetIds.add(aid);
      }
      openDiscAssetsByCat.set(cat, entry);
    }

    const rows: Array<{
      category: string;
      fullCategory: string;
      variancePct: number;
      openValue: number;
      totalCategoryValue: number;
      openTickets: number;
      materialBreach: boolean;
    }> = [];

    for (const [cat, grossTotal] of categoryGrossMap.entries()) {
      const info = openDiscAssetsByCat.get(cat);
      let openValue = 0;
      if (info) {
        for (const aid of info.assetIds) {
          openValue += Number(assetMap.get(aid)?.acquisition_cost) || 0;
        }
      }
      if (openValue === 0 && (info?.openTickets || 0) === 0) continue;
      const variancePct = grossTotal > 0 ? Number(((openValue / grossTotal) * 100).toFixed(2)) : 0;
      rows.push({
        category: cat.length > 16 ? `${cat.slice(0, 15)}…` : cat,
        fullCategory: cat,
        variancePct,
        openValue: Math.round(openValue),
        totalCategoryValue: Math.round(grossTotal),
        openTickets: info?.openTickets || 0,
        materialBreach: variancePct >= 10,
      });
    }

    return rows.sort((a, b) => b.variancePct - a.variancePct).slice(0, 7);
  }, [assets, discrepancies]);

  if (campaignData.length === 0 && caroMaterialityData.length === 0) {
    return null;
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* Left: Campaign Verification Completion Funnel */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs flex flex-col">
        <div className="flex items-center gap-2.5 mb-3">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <ClipboardCheck className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              Campaign Audit Progress Breakdown
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Verified, discrepancy &amp; pending scan counts per active audit cycle
            </p>
          </div>
        </div>

        {campaignData.length === 0 ? (
          <div className="h-[205px] flex items-center justify-center text-xs text-slate-400">
            Launch a verification campaign to track wall-to-wall progress.
          </div>
        ) : (
          <div className="h-[205px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={campaignData}
                margin={{ top: 6, right: 10, left: -12, bottom: 4 }}
                onClick={(state: any) => {
                  const camp = state?.activePayload?.[0]?.payload?.campaign;
                  if (camp && onSelectCampaign) onSelectCampaign(camp);
                }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                <XAxis dataKey="name" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} allowDecimals={false} />
                <Tooltip
                  cursor={{ fill: 'rgba(99, 102, 241, 0.08)' }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2 text-xs shadow-xl">
                        <div className="font-semibold text-slate-100 mb-1">{row.fullName}</div>
                        <div className="space-y-0.5 font-mono tabular-nums">
                          <div className="text-emerald-300">Verified: {row.verified} ({row.progressPct}%)</div>
                          <div className="text-rose-300">Discrepancies: {row.discrepancies}</div>
                          <div className="text-slate-300">Pending Scan: {row.pending}</div>
                        </div>
                      </div>
                    );
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 10 }} />
                <Bar dataKey="verified" name="Verified" stackId="camp" fill="#10b981" maxBarSize={36} className="cursor-pointer" />
                <Bar dataKey="discrepancies" name="Discrepancies" stackId="camp" fill="#ef4444" maxBarSize={36} className="cursor-pointer" />
                <Bar dataKey="pending" name="Pending" stackId="camp" fill="#cbd5e1" radius={[3, 3, 0, 0]} maxBarSize={36} className="cursor-pointer" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Right: CARO 2020 10% Class Value Materiality Tracker */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs flex flex-col">
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                CARO 2020 Class Value Discrepancy (% of Cost)
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Open discrepancy exposure per asset class vs 10% statutory materiality threshold
              </p>
            </div>
          </div>
          <span className="px-2 py-0.5 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-[10px] font-bold text-rose-700 dark:text-rose-300 shrink-0">
            10% CARO Limit
          </span>
        </div>

        {caroMaterialityData.length === 0 ? (
          <div className="h-[205px] flex items-center justify-center text-xs text-emerald-600 dark:text-emerald-400 font-semibold">
            Zero open verification discrepancies across all asset classes (0.0% variance).
          </div>
        ) : (
          <div className="h-[205px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={caroMaterialityData} margin={{ top: 10, right: 12, left: -10, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
                <XAxis dataKey="category" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                <YAxis
                  tickFormatter={(v) => `${v}%`}
                  domain={[0, (max: number) => Math.max(12, Math.ceil(max + 2))]}
                  tick={{ fontSize: 10, fill: '#64748b' }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(245, 158, 11, 0.08)' }}
                  content={({ active, payload }) => {
                    if (!active || !payload?.length) return null;
                    const row = payload[0].payload;
                    return (
                      <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2 text-xs shadow-xl">
                        <div className="font-semibold text-slate-100 mb-1">{row.fullCategory}</div>
                        <div className="space-y-0.5 font-mono tabular-nums">
                          <div className={row.materialBreach ? 'text-rose-300 font-bold' : 'text-amber-300'}>
                            Value Variance: {row.variancePct}% {row.materialBreach ? '(>= 10% CARO Alert)' : '(Within 10%)'}
                          </div>
                          <div>Open Exposure: {formatCompactINR(row.openValue)} / {formatCompactINR(row.totalCategoryValue)}</div>
                          <div>Open Tickets: {row.openTickets}</div>
                        </div>
                      </div>
                    );
                  }}
                />
                <ReferenceLine y={10} stroke="#ef4444" strokeDasharray="4 4" label={{ value: '10% CARO', position: 'insideTopRight', fill: '#ef4444', fontSize: 10 }} />
                <Bar dataKey="variancePct" name="Discrepancy Value %" radius={[4, 4, 0, 0]} maxBarSize={36}>
                  {caroMaterialityData.map((entry) => (
                    <Cell key={entry.fullCategory} fill={entry.materialBreach ? '#ef4444' : '#f59e0b'} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
};
