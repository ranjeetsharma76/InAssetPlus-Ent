/**
 * ContractDetailDrawer — Deep Inspection for Contracts, WAN Links, Cloud IaaS, Master AMCs & Equipment Leases
 * Tabs:
 * 1. Commercial Summary & Recurring OpEx Cash-Flow Schedule (Monthly / Quarterly / Annual lines)
 * 2. Covered Assets (Multi-Asset Linking for Master AMC & Rented/Leased IT Equipment)
 * 3. In-Place Renewal & YoY Escalation History
 */
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { Asset } from '../../types/inasset.ts';
import {
  VendorContract,
  ContractDetailResponse,
  BillingCycle,
} from '../../types/itamEam.ts';
import {
  X,
  CalendarClock,
  Link2,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Plus,
  Unlink,
  Pencil,
  ShieldCheck,
  Repeat,
  ArrowUpRight,
  Search,
} from 'lucide-react';

interface ContractDetailDrawerProps {
  contractId: number | null;
  onClose: () => void;
  allAssets: Asset[];
  canMutate: boolean;
  onEditContract?: (contract: VendorContract) => void;
  onSelectAsset?: (assetId: number) => void;
  onMutated: () => void;
  initialTab?: 'schedule' | 'assets' | 'renew';
}

function formatINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

function addOneYearRange(endDate: string): { nextStart: string; nextEnd: string } {
  const d = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) {
    const today = new Date();
    const s = today.toISOString().slice(0, 10);
    today.setUTCFullYear(today.getUTCFullYear() + 1);
    return { nextStart: s, nextEnd: today.toISOString().slice(0, 10) };
  }
  const start = new Date(d.getTime());
  start.setUTCDate(start.getUTCDate() + 1);
  const end = new Date(start.getTime());
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  end.setUTCDate(end.getUTCDate() - 1);
  return {
    nextStart: start.toISOString().slice(0, 10),
    nextEnd: end.toISOString().slice(0, 10),
  };
}

function computeAnnual(cost: number, cycle: BillingCycle): number {
  const n = Math.max(0, Number(cost) || 0);
  if (cycle === 'MONTHLY') return n * 12;
  if (cycle === 'QUARTERLY') return n * 4;
  return n;
}

export const ContractDetailDrawer: React.FC<ContractDetailDrawerProps> = ({
  contractId,
  onClose,
  allAssets,
  canMutate,
  onEditContract,
  onSelectAsset,
  onMutated,
  initialTab = 'schedule',
}) => {
  const [detail, setDetail] = useState<ContractDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<'schedule' | 'assets' | 'renew'>(initialTab);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Asset linking picker state
  const [assetSearch, setAssetSearch] = useState('');
  const [selectedToAttach, setSelectedToAttach] = useState<number[]>([]);
  const [linkingBusy, setLinkingBusy] = useState(false);

  // Renewal form state
  const [renewStart, setRenewStart] = useState('');
  const [renewEnd, setRenewEnd] = useState('');
  const [renewCycle, setRenewCycle] = useState<BillingCycle>('ANNUAL');
  const [renewCost, setRenewCost] = useState('');
  const [renewPo, setRenewPo] = useState('');
  const [renewNotes, setRenewNotes] = useState('');
  const [renewBusy, setRenewBusy] = useState(false);

  const loadDetail = useCallback(async () => {
    if (!contractId) return;
    try {
      setLoading(true);
      const data = await fetchJson<ContractDetailResponse>(
        `/api/platform/contracts/${contractId}/details`
      );
      setDetail(data);
      const range = addOneYearRange(data.contract.end_date);
      setRenewStart(range.nextStart);
      setRenewEnd(range.nextEnd);
      setRenewCycle(data.contract.billing_cycle || 'ANNUAL');
      setRenewCost(String(data.contract.recurring_cost || data.contract.annual_value || 0));
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load contract details' });
    } finally {
      setLoading(false);
    }
  }, [contractId]);

  useEffect(() => {
    if (contractId) {
      setBanner(null);
      setActiveTab(initialTab);
      setSelectedToAttach([]);
      setAssetSearch('');
      loadDetail();
    }
  }, [contractId, initialTab, loadDetail]);

  useEffect(() => {
    if (!contractId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [contractId, onClose]);

  const linkedAssetIdSet = useMemo(
    () => new Set((detail?.linked_assets || []).map((a) => a.id)),
    [detail]
  );

  const candidateAssets = useMemo(() => {
    if (!detail) return [];
    const scope = detail.contract.domain_scope;
    const q = assetSearch.trim().toLowerCase();
    return allAssets
      .filter((a) => {
        if (a.status === 'DISPOSED') return false;
        if (linkedAssetIdSet.has(a.id)) return false;
        if (scope === 'ITAM' && (a.asset_domain || 'ITAM') !== 'ITAM') return false;
        if (scope === 'EAM' && a.asset_domain !== 'EAM') return false;
        if (!q) return true;
        return (
          a.asset_number.toLowerCase().includes(q) ||
          a.name.toLowerCase().includes(q) ||
          (a.serial_number || '').toLowerCase().includes(q) ||
          (a.site_name || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 30);
  }, [allAssets, detail, linkedAssetIdSet, assetSearch]);

  if (!contractId) return null;

  const contract = detail?.contract;
  const scheduleTotal = (detail?.schedule || []).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const newAnnualPreview = computeAnnual(Number(renewCost) || 0, renewCycle);
  const prevAnnual = contract ? Number(contract.annual_value) || 0 : 0;
  const escalationPreview =
    prevAnnual > 0 ? Math.round(((newAnnualPreview - prevAnnual) / prevAnnual) * 1000) / 10 : 0;

  const handleAttachAssets = async () => {
    if (!contract || selectedToAttach.length === 0) return;
    try {
      setLinkingBusy(true);
      await fetchJson(`/api/platform/contracts/${contract.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attach_asset_ids: selectedToAttach }),
      });
      setBanner({
        type: 'ok',
        text:
          contract.contract_type === 'LEASE'
            ? `Linked ${selectedToAttach.length} asset(s) and marked as Leased/Rented.`
            : contract.contract_type === 'AMC'
            ? `Linked ${selectedToAttach.length} asset(s) to Master AMC and synced AMC dates.`
            : `Linked ${selectedToAttach.length} asset(s) to contract.`,
      });
      setSelectedToAttach([]);
      await loadDetail();
      onMutated();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to attach assets' });
    } finally {
      setLinkingBusy(false);
    }
  };

  const handleDetachAsset = async (assetId: number) => {
    if (!contract) return;
    try {
      setLinkingBusy(true);
      await fetchJson(`/api/platform/contracts/${contract.id}/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ detach_asset_ids: [assetId] }),
      });
      setBanner({ type: 'ok', text: 'Asset detached from contract.' });
      await loadDetail();
      onMutated();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to detach asset' });
    } finally {
      setLinkingBusy(false);
    }
  };

  const handleRenewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!contract) return;
    try {
      setRenewBusy(true);
      const res = await fetchJson<{ escalation_pct: number }>(
        `/api/platform/contracts/${contract.id}/renew`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            new_start_date: renewStart,
            new_end_date: renewEnd,
            billing_cycle: renewCycle,
            new_recurring_cost: Number(renewCost) || 0,
            po_number: renewPo.trim() || null,
            notes: renewNotes.trim() || null,
          }),
        }
      );
      setBanner({
        type: 'ok',
        text: `Contract renewed through ${renewEnd} (${res.escalation_pct >= 0 ? '+' : ''}${res.escalation_pct}% YoY).${
          contract.contract_type === 'AMC' ? ' Covered asset AMC dates synced automatically.' : ''
        }`,
      });
      setRenewPo('');
      setRenewNotes('');
      await loadDetail();
      onMutated();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Contract renewal failed' });
    } finally {
      setRenewBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/60 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 w-full max-w-3xl h-full flex flex-col shadow-2xl">
        {/* Top Header */}
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="min-w-0">
            {contract ? (
              <>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-xs font-bold text-blue-700 dark:text-blue-300">
                    {contract.contract_number}
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                    {contract.contract_type.replace('_', ' ')}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                      contract.status === 'ACTIVE'
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                        : contract.status === 'EXPIRING_SOON'
                        ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                        : 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                    }`}
                  >
                    {contract.status.replace('_', ' ')}
                  </span>
                  {contract.contract_type === 'LEASE' && (contract.days_to_expiry ?? 999) <= 60 && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-800">
                      Lease Return / Renewal Due
                    </span>
                  )}
                </div>
                <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 mt-1 truncate">
                  {contract.title}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {contract.provider_name || contract.vendor_name || 'Vendor Unassigned'}
                  {contract.site_name ? ` · ${contract.site_name}` : ''}
                  {contract.location_number ? ` (${contract.location_number})` : ''}
                </p>
              </>
            ) : (
              <div className="text-sm font-semibold text-slate-500">Loading contract details...</div>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {canMutate && contract && onEditContract && (
              <button
                type="button"
                onClick={() => onEditContract(contract)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" />
                <span>Edit</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        {contract && (
          <div className="ap-kpi-grid gap-3 px-6 py-3 bg-slate-50 dark:bg-slate-950/50 border-b border-slate-200 dark:border-slate-800 text-xs">
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Recurring Rate
              </div>
              <div className="font-mono font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                {formatINR(contract.recurring_cost)}{' '}
                <span className="text-[10px] font-normal text-slate-500">
                  / {contract.billing_cycle.toLowerCase()}
                </span>
              </div>
            </div>
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Annualized OpEx
              </div>
              <div className="font-mono font-bold text-emerald-700 dark:text-emerald-400 mt-0.5">
                {formatINR(contract.annual_value)}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                {contract.contract_type === 'LEASE' ? 'Return Notice Deadline' : 'Notice Deadline'}
              </div>
              <div
                className={`font-mono font-bold mt-0.5 ${
                  (contract.days_to_notice_deadline ?? 99) <= 15
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-slate-900 dark:text-slate-100'
                }`}
              >
                {contract.notice_deadline_date || '—'} ({contract.notice_period_days}d)
              </div>
            </div>
          </div>
        )}

        {/* Drawer Tabs */}
        <div className="flex items-center gap-1 px-6 pt-3 border-b border-slate-200 dark:border-slate-800 text-xs overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveTab('schedule')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-t-lg border-b-2 font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'schedule'
                ? 'ap-btn-primary border-b-2 shadow-2xs'
                : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/60'
            }`}
          >
            <CalendarClock className="w-3.5 h-3.5" />
            <span>Commercial & OpEx Schedule ({detail?.schedule.length || 0})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('assets')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-t-lg border-b-2 font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'assets'
                ? 'ap-btn-primary border-b-2 shadow-2xs'
                : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/60'
            }`}
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>Covered Assets ({detail?.linked_assets.length || 0})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('renew')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-t-lg border-b-2 font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
              activeTab === 'renew'
                ? 'ap-btn-primary border-b-2 shadow-2xs'
                : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/60'
            }`}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Renew & History ({detail?.renewals.length || 0})</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5 text-xs">
          {banner && (
            <div
              className={`px-3.5 py-2.5 rounded-lg border text-xs font-medium flex items-center justify-between ${
                banner.type === 'ok'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                  : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              }`}
            >
              <span>{banner.text}</span>
              <button type="button" onClick={() => setBanner(null)} className="cursor-pointer">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {loading && !detail ? (
            <div className="py-12 text-center text-slate-500">Loading contract ledger...</div>
          ) : contract ? (
            <>
              {/* TAB 1: COMMERCIAL & RECURRING OPEX SCHEDULE */}
              {activeTab === 'schedule' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800">
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">Term</div>
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                        {contract.start_date} → {contract.end_date}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Provider / Vendor
                      </div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                        {contract.provider_name || contract.vendor_name || '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Account / Circuit Ref
                      </div>
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                        {contract.account_reference || '—'}
                      </div>
                    </div>
                    {contract.contract_type === 'WAN_LINK' && (
                      <>
                        <div>
                          <div className="text-[10px] uppercase tracking-wider text-slate-400">
                            Bandwidth / Speed
                          </div>
                          <div className="font-mono font-bold text-blue-700 dark:text-blue-300 mt-0.5">
                            {contract.bandwidth || '—'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] uppercase tracking-wider text-slate-400">
                            Link Role
                          </div>
                          <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                            {contract.link_role === 'BACKUP' ? 'Backup / Failover' : 'Primary Link'}
                          </div>
                        </div>
                      </>
                    )}
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Site & Location #
                      </div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                        {contract.site_name || 'All Sites'}
                        {contract.location_number ? ` · ${contract.location_number}` : ''}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Cost Center / Dept
                      </div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                        {contract.department_name || 'Corporate'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-slate-400">
                        Auto-Renew
                      </div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                        {contract.auto_renew ? 'Enabled' : 'Manual Renewal'}
                      </div>
                    </div>
                  </div>

                  {contract.notes && (
                    <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">Notes: </span>
                      {contract.notes}
                    </div>
                  )}

                  {/* Recurring OpEx Schedule Table */}
                  <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                    <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                      <div>
                        <h3 className="font-bold text-slate-900 dark:text-slate-100">
                          Recurring OpEx Cash-Flow Schedule ({contract.billing_cycle})
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          Scheduled billing outflows across the contract term (used directly by Budget & Forecast cash-flow)
                        </p>
                      </div>
                      <div className="font-mono text-right">
                        <div className="text-[10px] uppercase text-slate-400">Term Total</div>
                        <div className="font-bold text-slate-900 dark:text-slate-100">
                          {formatINR(scheduleTotal)}
                        </div>
                      </div>
                    </div>
                    <div className="max-h-72 overflow-y-auto ap-table-scroll">
                      <table className="w-full text-left border-collapse">
                        <thead className="bg-slate-50/70 dark:bg-slate-900 sticky top-0 text-[10px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800">
                          <tr>
                            <th className="px-4 py-2">#</th>
                            <th className="px-4 py-2">Billing Date</th>
                            <th className="px-4 py-2">Fiscal Month</th>
                            <th className="px-4 py-2 text-right">Amount</th>
                            <th className="px-4 py-2 text-right">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
                          {detail.schedule.map((line) => (
                            <tr key={line.installment_no} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className="px-4 py-2 text-slate-400">{line.installment_no}</td>
                              <td className="px-4 py-2 text-slate-800 dark:text-slate-200">{line.due_date}</td>
                              <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{line.fiscal_month}</td>
                              <td className="px-4 py-2 text-right font-semibold text-slate-900 dark:text-slate-100">
                                {formatINR(line.amount)}
                              </td>
                              <td className="px-4 py-2 text-right font-sans">
                                <span
                                  className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                    line.status === 'PAID'
                                      ? 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                                      : line.status === 'DUE_THIS_MONTH'
                                      ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                      : 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'
                                  }`}
                                >
                                  {line.status === 'DUE_THIS_MONTH' ? 'Due This Month' : line.status}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 2: COVERED ASSETS (MASTER AMC & LEASE) */}
              {activeTab === 'assets' && (
                <div className="space-y-4">
                  {contract.contract_type === 'AMC' && (
                    <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/70 text-emerald-900 dark:text-emerald-200">
                      <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold">Master AMC No-Double-Counting Protection</div>
                        <p className="text-[11px] opacity-90 mt-0.5">
                          Assets linked here automatically inherit this contract&apos;s AMC dates. Budget &amp; Forecast pulls OpEx strictly from this Master AMC and ignores any legacy per-asset AMC cost field on covered devices.
                        </p>
                      </div>
                    </div>
                  )}

                  {contract.contract_type === 'LEASE' && (
                    <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-amber-900 dark:text-amber-200">
                      <Repeat className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold">Rented / Leased Equipment Rule</div>
                        <p className="text-[11px] opacity-90 mt-0.5">
                          Attaching assets to this Lease automatically sets their ownership to <strong>Leased / Rented</strong>. They are excluded from Hardware Refresh CapEx and tracked strictly via this rental schedule, with Lease Return / Renewal alerts prior to expiry.
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Currently Linked Assets */}
                  <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 font-bold text-slate-800 dark:text-slate-200">
                      Linked Assets ({detail.linked_assets.length})
                    </div>
                    {detail.linked_assets.length === 0 ? (
                      <div className="p-6 text-center text-slate-400">
                        No assets linked to this contract yet.
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-100 dark:divide-slate-800">
                        {detail.linked_assets.map((a) => (
                          <div
                            key={a.id}
                            className="px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/40"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => onSelectAsset && onSelectAsset(a.id)}
                                  className="font-mono font-bold text-indigo-700 dark:text-indigo-300 hover:underline inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <span>{a.asset_number}</span>
                                  <ArrowUpRight className="w-3 h-3" />
                                </button>
                                <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                  {a.name}
                                </span>
                                {a.ownership_type && a.ownership_type !== 'OWNED' && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300">
                                    {a.ownership_type}
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                {a.category_name || a.asset_domain} · {a.site_name || 'Site'} · Status: {a.status}
                                {a.amc_end_date ? ` · AMC Ends ${a.amc_end_date}` : ''}
                              </div>
                            </div>
                            {canMutate && (
                              <button
                                type="button"
                                disabled={linkingBusy}
                                onClick={() => handleDetachAsset(a.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-rose-600 hover:border-rose-300 cursor-pointer shrink-0"
                              >
                                <Unlink className="w-3 h-3" />
                                <span>Detach</span>
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Attach Assets Picker */}
                  {canMutate && (
                    <div className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3 bg-slate-50/50 dark:bg-slate-950/40">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="font-bold text-slate-800 dark:text-slate-200">
                          Attach Assets to {contract.contract_number}
                        </div>
                        <button
                          type="button"
                          disabled={linkingBusy || selectedToAttach.length === 0}
                          onClick={handleAttachAssets}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg ap-btn-primary text-xs font-semibold cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Attach Selected ({selectedToAttach.length})</span>
                        </button>
                      </div>
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          value={assetSearch}
                          onChange={(e) => setAssetSearch(e.target.value)}
                          placeholder="Search by asset #, name, serial, or site..."
                          className="w-full pl-8 pr-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                        />
                      </div>
                      <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                        {candidateAssets.length === 0 ? (
                          <div className="p-4 text-center text-slate-400">
                            No matching unlinked assets in scope.
                          </div>
                        ) : (
                          candidateAssets.map((a) => {
                            const checked = selectedToAttach.includes(a.id);
                            return (
                              <label
                                key={a.id}
                                className="flex items-center gap-3 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedToAttach((prev) =>
                                      checked ? prev.filter((id) => id !== a.id) : [...prev, a.id]
                                    )
                                  }
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                                    <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 mr-1.5">
                                      {a.asset_number}
                                    </span>
                                    {a.name}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    {a.site_name || 'Site'} · {a.status} · Ownership: {a.ownership_type || 'OWNED'}
                                  </div>
                                </div>
                              </label>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: RENEW & HISTORY */}
              {activeTab === 'renew' && (
                <div className="space-y-5">
                  {canMutate && (
                    <form
                      onSubmit={handleRenewSubmit}
                      className="p-4 rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20 space-y-4"
                    >
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div>
                          <h3 className="font-bold text-slate-900 dark:text-slate-100">
                            In-Place Contract Renewal
                          </h3>
                          <p className="text-[11px] text-slate-500">
                            Rolls term dates forward, records YoY escalation, and syncs Master AMC dates on linked assets.
                          </p>
                        </div>
                        <div className="text-right font-mono">
                          <div className="text-[10px] uppercase text-slate-400">New Annualized</div>
                          <div className="font-bold text-slate-900 dark:text-slate-100">
                            {formatINR(newAnnualPreview)}{' '}
                            <span
                              className={`text-[11px] ${
                                escalationPreview > 0
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-emerald-600 dark:text-emerald-400'
                              }`}
                            >
                              ({escalationPreview >= 0 ? '+' : ''}
                              {escalationPreview}%)
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                            New Start Date *
                          </label>
                          <input
                            type="date"
                            required
                            value={renewStart}
                            onChange={(e) => setRenewStart(e.target.value)}
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                            New End Date *
                          </label>
                          <input
                            type="date"
                            required
                            value={renewEnd}
                            onChange={(e) => setRenewEnd(e.target.value)}
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                            Billing Cycle
                          </label>
                          <select
                            value={renewCycle}
                            onChange={(e) => setRenewCycle(e.target.value as BillingCycle)}
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                          >
                            <option value="MONTHLY">Monthly</option>
                            <option value="QUARTERLY">Quarterly</option>
                            <option value="ANNUAL">Annual</option>
                            <option value="ONE_TIME">One-Time</option>
                          </select>
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                            New Recurring Cost (INR) *
                          </label>
                          <input
                            type="number"
                            min={0}
                            required
                            value={renewCost}
                            onChange={(e) => setRenewCost(e.target.value)}
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                            Renewal PO Number
                          </label>
                          <input
                            value={renewPo}
                            onChange={(e) => setRenewPo(e.target.value)}
                            placeholder="e.g., PO-2027-0192"
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                            Renewal Notes
                          </label>
                          <input
                            value={renewNotes}
                            onChange={(e) => setRenewNotes(e.target.value)}
                            placeholder="Negotiated rate / bandwidth change..."
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                          />
                        </div>
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="submit"
                          disabled={renewBusy}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg ap-btn-primary font-semibold cursor-pointer disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{renewBusy ? 'Renewing...' : 'Confirm Contract Renewal'}</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {/* Renewal History */}
                  <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 font-bold text-slate-800 dark:text-slate-200">
                      Renewal History ({detail.renewals.length})
                    </div>
                    {detail.renewals.length === 0 ? (
                      <div className="p-6 text-center text-slate-400">
                        No prior renewals recorded for this contract yet.
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-100 dark:divide-slate-800">
                        {detail.renewals.map((r) => (
                          <div key={r.id} className="p-4 flex items-start justify-between gap-4">
                            <div>
                              <div className="font-mono font-bold text-slate-900 dark:text-slate-100">
                                {r.new_start_date} → {r.new_end_date}
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                Prior End: {r.previous_end_date}
                                {r.po_number ? ` · PO: ${r.po_number}` : ''}
                                {r.renewed_by_name ? ` · By ${r.renewed_by_name}` : ''}
                              </div>
                              {r.notes && (
                                <div className="text-[11px] text-slate-600 dark:text-slate-300 mt-1">
                                  {r.notes}
                                </div>
                              )}
                            </div>
                            <div className="text-right font-mono shrink-0">
                              <div className="font-bold text-slate-900 dark:text-slate-100">
                                {formatINR(r.new_annual_value)} / yr
                              </div>
                              <div
                                className={`text-[11px] font-semibold ${
                                  r.escalation_pct > 0
                                    ? 'text-amber-600 dark:text-amber-400'
                                    : 'text-emerald-600 dark:text-emerald-400'
                                }`}
                              >
                                {r.escalation_pct >= 0 ? '+' : ''}
                                {r.escalation_pct}% vs {formatINR(r.previous_annual_value)}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2 text-rose-600">
              <AlertTriangle className="w-4 h-4" />
              <span>Could not load contract details.</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
