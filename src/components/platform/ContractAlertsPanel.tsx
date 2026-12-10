/**
 * ContractAlertsPanel — Proactive Alerts for WAN Links, Cloud IaaS, Master AMCs, Software EAs & Leased IT Equipment
 * Surfaces expiry windows, notice-period deadlines, and explicit "Lease Return / Renewal" reminders.
 */
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { ContractAlertItem, AssetDomain } from '../../types/itamEam.ts';
import {
  FileWarning,
  Wifi,
  Cloud,
  ShieldCheck,
  Repeat,
  FileText,
  ArrowRight,
  Clock,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';

interface ContractAlertsPanelProps {
  selectedCompanyId?: number | null;
  domain?: AssetDomain | 'ALL';
  refreshTrigger?: number;
  onOpenContracts?: () => void;
}

function formatINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

export const ContractAlertsPanel: React.FC<ContractAlertsPanelProps> = ({
  selectedCompanyId,
  domain = 'ALL',
  refreshTrigger = 0,
  onOpenContracts,
}) => {
  const [alerts, setAlerts] = useState<ContractAlertItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterType, setFilterType] = useState<'ALL' | 'LEASE' | 'WAN_LINK' | 'CLOUD_IAAS' | 'AMC'>('ALL');

  const loadAlerts = useCallback(async () => {
    try {
      setLoading(true);
      const params: string[] = [];
      if (selectedCompanyId) params.push(`company_id=${selectedCompanyId}`);
      if (domain && domain !== 'ALL') params.push(`domain=${domain}`);
      const qs = params.length ? `?${params.join('&')}` : '';
      const rows = await fetchJson<ContractAlertItem[]>(`/api/platform/contracts/alerts${qs}`);
      setAlerts(rows || []);
    } catch {
      setAlerts([]);
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, domain]);

  useEffect(() => {
    loadAlerts();
  }, [loadAlerts, refreshTrigger]);

  const summary = useMemo(() => {
    const critical = alerts.filter((a) => a.severity === 'CRITICAL').length;
    const leaseReturns = alerts.filter((a) => a.alert_category === 'LEASE_RETURN_RENEWAL').length;
    const noticeUrgent = alerts.filter((a) => a.days_to_notice_deadline <= 15).length;
    const annualValueAtRisk = alerts.reduce((s, a) => s + (Number(a.annual_value) || 0), 0);
    return { critical, leaseReturns, noticeUrgent, annualValueAtRisk };
  }, [alerts]);

  const filtered = useMemo(() => {
    if (filterType === 'ALL') return alerts;
    return alerts.filter((a) => a.contract_type === filterType);
  }, [alerts, filterType]);

  const getTypeIcon = (type: ContractAlertItem['contract_type']) => {
    if (type === 'WAN_LINK') return Wifi;
    if (type === 'CLOUD_IAAS') return Cloud;
    if (type === 'LEASE') return Repeat;
    if (type === 'AMC') return ShieldCheck;
    return FileText;
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs overflow-hidden">
      {/* Header */}
      <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
            <FileWarning className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              Contracts, WAN Links, Cloud &amp; Lease Return Alerts
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Tracks contract expiries (&le;60d), vendor cancellation notice deadlines, and Lease Return / Renewal windows
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={loadAlerts}
            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            title="Refresh Contract Alerts"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {onOpenContracts && (
            <button
              type="button"
              onClick={onOpenContracts}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold cursor-pointer"
            >
              <span>Manage Contracts</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Mini KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800 border-b border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 text-xs">
        <div className="px-4 py-3">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Active Contract Alerts
          </div>
          <div className="font-mono text-lg font-extrabold text-slate-900 dark:text-slate-100 mt-0.5">
            {alerts.length}{' '}
            <span className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
              ({summary.critical} Critical)
            </span>
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Lease Return / Renewal
          </div>
          <div className="font-mono text-lg font-extrabold text-amber-600 dark:text-amber-400 mt-0.5">
            {summary.leaseReturns}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Notice Deadlines (&le;15d)
          </div>
          <div className="font-mono text-lg font-extrabold text-indigo-600 dark:text-indigo-400 mt-0.5">
            {summary.noticeUrgent}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Annualized Value at Risk
          </div>
          <div className="font-mono text-lg font-extrabold text-slate-900 dark:text-slate-100 mt-0.5">
            {formatINR(summary.annualValueAtRisk)}
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="px-5 py-2.5 border-b border-slate-100 dark:border-slate-800 flex items-center gap-1.5 flex-wrap text-xs">
        {(
          [
            { id: 'ALL', label: `All (${alerts.length})` },
            {
              id: 'LEASE',
              label: `Lease Return / Renewal (${alerts.filter((a) => a.contract_type === 'LEASE').length})`,
            },
            {
              id: 'WAN_LINK',
              label: `WAN / ISP Links (${alerts.filter((a) => a.contract_type === 'WAN_LINK').length})`,
            },
            {
              id: 'CLOUD_IAAS',
              label: `Cloud IaaS (${alerts.filter((a) => a.contract_type === 'CLOUD_IAAS').length})`,
            },
            {
              id: 'AMC',
              label: `Master AMCs (${alerts.filter((a) => a.contract_type === 'AMC').length})`,
            },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilterType(tab.id)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
              filterType === tab.id
                ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Alerts List */}
      {loading && alerts.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-400">Checking contract notice deadlines...</div>
      ) : filtered.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
          All contracts in this filter are healthy with no upcoming expiry or notice deadlines in the next 60 days.
        </div>
      ) : (
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {filtered.map((item) => {
            const Icon = getTypeIcon(item.contract_type);
            const isLease = item.alert_category === 'LEASE_RETURN_RENEWAL';
            return (
              <div
                key={item.id}
                className="px-5 py-3.5 flex items-start justify-between gap-4 hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div
                    className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
                      item.severity === 'CRITICAL'
                        ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-800'
                        : 'bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-800'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-[11px] font-bold text-slate-500">
                        {item.contract_number}
                      </span>
                      <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        {item.title}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          isLease
                            ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border-amber-300 dark:border-amber-800'
                            : item.severity === 'CRITICAL'
                            ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                            : 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                        }`}
                      >
                        {item.severity === 'CRITICAL' ? (
                          <AlertTriangle className="w-2.5 h-2.5" />
                        ) : (
                          <Clock className="w-2.5 h-2.5" />
                        )}
                        <span>{item.action_label}</span>
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">{item.summary}</p>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 flex items-center gap-2 flex-wrap">
                      <span>{item.provider_name || item.vendor_name || 'Vendor'}</span>
                      {item.bandwidth && (
                        <>
                          <span>·</span>
                          <span className="font-mono">
                            {item.bandwidth} ({item.link_role || 'PRIMARY'})
                          </span>
                        </>
                      )}
                      {item.site_name && (
                        <>
                          <span>·</span>
                          <span>
                            {item.site_name}
                            {item.location_number ? ` (${item.location_number})` : ''}
                          </span>
                        </>
                      )}
                      {item.linked_assets_count > 0 && (
                        <>
                          <span>·</span>
                          <span className="font-semibold text-slate-700 dark:text-slate-300">
                            {item.linked_assets_count} covered asset(s)
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
                <div className="text-right font-mono shrink-0">
                  <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                    {formatINR(item.annual_value)}
                    <span className="text-[10px] font-normal text-slate-400"> / yr</span>
                  </div>
                  <div className="text-[10px] text-slate-500 mt-0.5">
                    Ends {item.end_date}
                  </div>
                  <div
                    className={`text-[10px] font-semibold mt-0.5 ${
                      item.days_to_notice_deadline <= 15
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-slate-500'
                    }`}
                  >
                    Notice: {item.notice_deadline_date}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
