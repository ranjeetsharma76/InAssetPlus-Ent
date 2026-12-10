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
} from 'recharts';
import { CalendarClock } from 'lucide-react';
import { VendorContract } from '../../types/itamEam.ts';

interface ContractRenewalTimelineProps {
  contracts: VendorContract[];
  asOfDate?: string;
}

function formatCompactINR(val: number): string {
  const num = Number(val) || 0;
  if (Math.abs(num) >= 1e7) return `₹${(num / 1e7).toFixed(1)}Cr`;
  if (Math.abs(num) >= 1e5) return `₹${(num / 1e5).toFixed(1)}L`;
  if (Math.abs(num) >= 1e3) return `₹${(num / 1e3).toFixed(0)}K`;
  return `₹${Math.round(num)}`;
}

export const ContractRenewalTimeline: React.FC<ContractRenewalTimelineProps> = ({
  contracts,
  asOfDate,
}) => {
  const { timelineData, upcomingCount, noticeWindowCount } = useMemo(() => {
    const baseStr = (asOfDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const baseDt = new Date(`${baseStr}T00:00:00Z`);
    const baseYear = Number.isNaN(baseDt.getTime()) ? new Date().getUTCFullYear() : baseDt.getUTCFullYear();
    const baseMonth = Number.isNaN(baseDt.getTime()) ? new Date().getUTCMonth() : baseDt.getUTCMonth();

    const months: Array<{
      ym: string;
      label: string;
      leaseValue: number;
      amcValue: number;
      wanCloudValue: number;
      otherValue: number;
      expiringCount: number;
      noticeCount: number;
    }> = [];
    const monthIndexMap = new Map<string, number>();

    for (let i = 0; i < 12; i++) {
      const d = new Date(Date.UTC(baseYear, baseMonth + i, 1));
      const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
      monthIndexMap.set(ym, i);
      months.push({
        ym,
        label,
        leaseValue: 0,
        amcValue: 0,
        wanCloudValue: 0,
        otherValue: 0,
        expiringCount: 0,
        noticeCount: 0,
      });
    }

    let expiringTotal = 0;
    let noticeTotal = 0;

    for (const c of contracts || []) {
      const endYm = String(c.end_date || '').slice(0, 7);
      const noticeYm = String(c.notice_deadline_date || '').slice(0, 7);
      const val = Number(c.annual_value) || 0;

      const idx = monthIndexMap.get(endYm);
      if (idx !== undefined) {
        expiringTotal += 1;
        months[idx].expiringCount += 1;
        if (c.contract_type === 'LEASE') months[idx].leaseValue += val;
        else if (c.contract_type === 'AMC') months[idx].amcValue += val;
        else if (c.contract_type === 'WAN_LINK' || c.contract_type === 'CLOUD_IAAS') months[idx].wanCloudValue += val;
        else months[idx].otherValue += val;
      }

      const nIdx = monthIndexMap.get(noticeYm);
      if (nIdx !== undefined) {
        noticeTotal += 1;
        months[nIdx].noticeCount += 1;
      }
    }

    return {
      timelineData: months.map((m) => ({
        ...m,
        leaseValue: Math.round(m.leaseValue),
        amcValue: Math.round(m.amcValue),
        wanCloudValue: Math.round(m.wanCloudValue),
        otherValue: Math.round(m.otherValue),
      })),
      upcomingCount: expiringTotal,
      noticeWindowCount: noticeTotal,
    };
  }, [contracts, asOfDate]);

  if (!contracts || contracts.length === 0) return null;

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <CalendarClock className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              12-Month Contract, AMC &amp; Lease Renewal Timeline
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Annualized contract value maturing by month with cancellation notice milestones
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums">
          <span className="px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 font-semibold">
            {upcomingCount} Expiring (12M)
          </span>
          <span className="px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 font-semibold">
            {noticeWindowCount} Notice Deadlines
          </span>
        </div>
      </div>

      <div className="h-[205px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={timelineData} margin={{ top: 6, right: 12, left: 0, bottom: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
            <YAxis tickFormatter={formatCompactINR} tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} width={56} />
            <Tooltip
              cursor={{ fill: 'rgba(99, 102, 241, 0.08)' }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const row = payload[0].payload;
                const total = row.leaseValue + row.amcValue + row.wanCloudValue + row.otherValue;
                return (
                  <div className="bg-slate-900 border border-slate-700 text-white rounded-lg px-3 py-2 text-xs shadow-xl min-w-[205px]">
                    <div className="font-semibold text-slate-100 pb-1 mb-1 border-b border-slate-700 flex justify-between">
                      <span>{row.label}</span>
                      <span className="font-mono text-emerald-300">{formatCompactINR(total)}</span>
                    </div>
                    <div className="space-y-0.5 font-mono tabular-nums">
                      <div>Expiring Contracts: {row.expiringCount}</div>
                      <div className="text-amber-300">Notice Deadlines: {row.noticeCount}</div>
                      {row.leaseValue > 0 && <div className="text-violet-300">Leases: {formatCompactINR(row.leaseValue)}</div>}
                      {row.amcValue > 0 && <div className="text-emerald-300">Master AMCs: {formatCompactINR(row.amcValue)}</div>}
                      {row.wanCloudValue > 0 && <div className="text-sky-300">WAN / Cloud: {formatCompactINR(row.wanCloudValue)}</div>}
                    </div>
                  </div>
                );
              }}
            />
            <Legend wrapperStyle={{ fontSize: 10 }} />
            <Bar dataKey="leaseValue" name="Equipment Leases" stackId="ren" fill="#8b5cf6" maxBarSize={30} />
            <Bar dataKey="amcValue" name="Master AMCs" stackId="ren" fill="#10b981" maxBarSize={30} />
            <Bar dataKey="wanCloudValue" name="WAN / Cloud IaaS" stackId="ren" fill="#0ea5e9" maxBarSize={30} />
            <Bar dataKey="otherValue" name="EA / SLA / Warranty" stackId="ren" fill="#f59e0b" radius={[3, 3, 0, 0]} maxBarSize={30} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};
