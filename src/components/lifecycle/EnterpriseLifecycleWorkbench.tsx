import React, { useEffect, useState, useCallback } from 'react';
import {
  ArrowLeftRight,
  GitBranch,
  FileCheck2,
  History,
  CheckCircle2,
  XCircle,
  Truck,
  PackageCheck,
  Download,
  RefreshCw,
  AlertCircle,
  Plus,
} from 'lucide-react';
import { Asset, User } from '../../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../../lib/api.ts';

interface EnterpriseLifecycleWorkbenchProps {
  currentUser: User | null;
  assets: Asset[];
  selectedCompanyId?: number | null;
  domain?: 'ITAM' | 'EAM' | 'ALL';
  onRefreshAssets?: () => void;
}

type WorkbenchSubTab = 'transfers' | 'restructures' | 'retirements' | 'import-batches';

export const EnterpriseLifecycleWorkbench: React.FC<EnterpriseLifecycleWorkbenchProps> = ({
  assets,
  selectedCompanyId,
  domain = 'ALL',
  onRefreshAssets,
}) => {
  const [activeTab, setActiveTab] = useState<WorkbenchSubTab>('transfers');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [transfers, setTransfers] = useState<any[]>([]);
  const [restructures, setRestructures] = useState<any[]>([]);
  const [retirements, setRetirements] = useState<any[]>([]);
  const [importBatches, setImportBatches] = useState<any[]>([]);
  const [companies, setCompanies] = useState<any[]>([]);
  const [sites, setSites] = useState<any[]>([]);

  // Transfer creation form
  const [trfAssetId, setTrfAssetId] = useState('');
  const [trfToCompanyId, setTrfToCompanyId] = useState('');
  const [trfToSiteId, setTrfToSiteId] = useState('');
  const [trfQty, setTrfQty] = useState('1');
  const [trfDate, setTrfDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [trfReason, setTrfReason] = useState('');

  // Split / Merge form
  const [restructureMode, setRestructureMode] = useState<'SPLIT_QUANTITY' | 'SPLIT_VALUE' | 'MERGE'>('SPLIT_QUANTITY');
  const [primaryAssetId, setPrimaryAssetId] = useState('');
  const [splitQtyOut, setSplitQtyOut] = useState('1');
  const [splitLotName, setSplitLotName] = useState('');
  const [splitComp1Name, setSplitComp1Name] = useState('');
  const [splitComp1Cost, setSplitComp1Cost] = useState('');
  const [splitComp2Name, setSplitComp2Name] = useState('');
  const [splitComp2Cost, setSplitComp2Cost] = useState('');
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [restructureReason, setRestructureReason] = useState('');

  // Retirement request form
  const [retAssetId, setRetAssetId] = useState('');
  const [retType, setRetType] = useState<'SCRAP' | 'SALE' | 'WRITE_OFF' | 'DONATION' | 'THEFT_LOSS' | 'BUYBACK'>('SCRAP');
  const [retDate, setRetDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [retProceeds, setRetProceeds] = useState('0.00');
  const [retDocRef, setRetDocRef] = useState('');
  const [retReason, setRetReason] = useState('');

  const querySuffix = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
  const domainQuerySuffix = (() => {
    const params = new URLSearchParams();
    if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
    if (domain === 'ITAM' || domain === 'EAM') params.set('asset_domain', domain);
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  })();

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [trfRes, restRes, retRes, batchRes, compRes, siteRes] = await Promise.all([
        fetchJson<any[]>(`/api/lifecycle/transfers${domainQuerySuffix}`).catch(() => []),
        fetchJson<any[]>(`/api/lifecycle/restructures${domainQuerySuffix}`).catch(() => []),
        fetchJson<any[]>(`/api/lifecycle/retirements${domainQuerySuffix}`).catch(() => []),
        fetchJson<any[]>(`/api/assets/import-batches${querySuffix}`).catch(() => []),
        fetchJson<any[]>('/api/master/companies').catch(() => []),
        fetchJson<any[]>('/api/master/sites').catch(() => []),
      ]);
      setTransfers(Array.isArray(trfRes) ? trfRes : []);
      setRestructures(Array.isArray(restRes) ? restRes : []);
      setRetirements(Array.isArray(retRes) ? retRes : []);
      setImportBatches(Array.isArray(batchRes) ? batchRes : []);
      setCompanies(Array.isArray(compRes) ? compRes : []);
      setSites(Array.isArray(siteRes) ? siteRes : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load lifecycle governance data');
    } finally {
      setLoading(false);
    }
  }, [querySuffix, domainQuerySuffix]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleCreateTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const created = await fetchJson<any>('/api/lifecycle/transfers', {
        method: 'POST',
        body: JSON.stringify({
          asset_id: Number(trfAssetId),
          to_company_id: trfToCompanyId ? Number(trfToCompanyId) : undefined,
          to_site_id: Number(trfToSiteId),
          transfer_quantity: Number(trfQty) || 1,
          effective_date: trfDate,
          reason: trfReason,
        }),
      });
      setNotice(`Transfer request ${created.transfer_number} created (${created.transfer_scope}).`);
      setTrfReason('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to create transfer request');
    }
  };

  const handleTransferAction = async (
    id: number,
    action: 'APPROVE' | 'REJECT' | 'DISPATCH' | 'RECEIVE'
  ) => {
    setError(null);
    setNotice(null);
    try {
      if (action === 'APPROVE' || action === 'REJECT') {
        await fetchJson(`/api/lifecycle/transfers/${id}/review`, {
          method: 'POST',
          body: JSON.stringify({
            decision: action,
            rejection_reason: action === 'REJECT' ? 'Rejected during governance review' : undefined,
          }),
        });
      } else if (action === 'DISPATCH') {
        await fetchJson(`/api/lifecycle/transfers/${id}/dispatch`, {
          method: 'POST',
          body: JSON.stringify({ dispatch_notes: 'Dispatched from Lifecycle Workbench' }),
        });
      } else if (action === 'RECEIVE') {
        await fetchJson(`/api/lifecycle/transfers/${id}/receive`, {
          method: 'POST',
          body: JSON.stringify({ receiving_condition: 'GOOD', receiving_notes: 'Received & inspected' }),
        });
        onRefreshAssets?.();
      }
      setNotice(`Transfer #${id} updated (${action}).`);
      await loadData();
    } catch (err: any) {
      setError(err?.message || `Transfer ${action} failed`);
    }
  };

  const handleRestructureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const today = new Date().toISOString().slice(0, 10);
    try {
      if (restructureMode === 'SPLIT_QUANTITY') {
        const res = await fetchJson<any>('/api/lifecycle/split-quantity', {
          method: 'POST',
          body: JSON.stringify({
            company_id: selectedCompanyId || undefined,
            asset_id: Number(primaryAssetId),
            split_lots: [{ quantity: Number(splitQtyOut), name: splitLotName || undefined }],
            effective_date: today,
            reason: restructureReason,
          }),
        });
        setNotice(`Quantity split ${res.restructure?.restructure_number} completed.`);
      } else if (restructureMode === 'SPLIT_VALUE') {
        const res = await fetchJson<any>('/api/lifecycle/split-value', {
          method: 'POST',
          body: JSON.stringify({
            company_id: selectedCompanyId || undefined,
            asset_id: Number(primaryAssetId),
            components: [
              { name: splitComp1Name, grossCost: splitComp1Cost },
              { name: splitComp2Name, grossCost: splitComp2Cost },
            ],
            link_as_child_components: true,
            effective_date: today,
            reason: restructureReason,
          }),
        });
        setNotice(`Component value split ${res.restructure?.restructure_number} completed.`);
      } else {
        const res = await fetchJson<any>('/api/lifecycle/merge', {
          method: 'POST',
          body: JSON.stringify({
            company_id: selectedCompanyId || undefined,
            surviving_asset_id: Number(primaryAssetId),
            source_asset_ids: [Number(mergeSourceId)],
            effective_date: today,
            reason: restructureReason,
          }),
        });
        setNotice(`Asset merge ${res.restructure?.restructure_number} completed.`);
      }
      setRestructureReason('');
      onRefreshAssets?.();
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Lifecycle restructure failed');
    }
  };

  const handleCreateRetirement = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const created = await fetchJson<any>('/api/lifecycle/retirements', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          asset_id: Number(retAssetId),
          retirement_type: retType,
          proposed_disposal_date: retDate,
          estimated_proceeds: retProceeds,
          committee_doc_ref: retDocRef || undefined,
          reason: retReason,
        }),
      });
      setNotice(`Retirement request ${created.request_number} submitted for maker-checker approval.`);
      setRetReason('');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to submit retirement request');
    }
  };

  const handleReviewRetirement = async (id: number, decision: 'APPROVE' | 'REJECT') => {
    setError(null);
    setNotice(null);
    try {
      await fetchJson(`/api/lifecycle/retirements/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          rejection_reason: decision === 'REJECT' ? 'Rejected by Finance/Admin approver' : undefined,
        }),
      });
      setNotice(`Retirement request #${id} ${decision.toLowerCase()}d.`);
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Retirement review failed');
    }
  };

  const activeAssets = assets.filter(
    (a) => !['DISPOSED', 'MERGED', 'SPLIT', 'TRANSFERRED_OUT'].includes(String(a.status || '').toUpperCase())
  );

  const filteredDestSites = trfToCompanyId
    ? sites.filter((s) => Number(s.company_id) === Number(trfToCompanyId))
    : sites;

  return (
    <div className="space-y-4">
      {/* Sub-navigation */}
      <div className="flex items-center justify-between flex-wrap gap-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          {[
            { id: 'transfers' as WorkbenchSubTab, label: 'Transfers & Inter-Company', icon: ArrowLeftRight, count: transfers.length },
            { id: 'restructures' as WorkbenchSubTab, label: 'Split, Merge & Components', icon: GitBranch, count: restructures.length },
            { id: 'retirements' as WorkbenchSubTab, label: 'Retirement Approvals', icon: FileCheck2, count: retirements.length },
            { id: 'import-batches' as WorkbenchSubTab, label: 'Stage-2 Import Batches', icon: History, count: importBatches.length },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
                <span className={`px-1.5 py-0.5 rounded text-[10px] ${active ? 'bg-white/20' : 'bg-slate-100 dark:bg-slate-800'}`}>
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={loadData}
          disabled={loading}
          className="px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* 1. TRANSFERS & INTER-COMPANY */}
      {activeTab === 'transfers' && (
        <div className="space-y-4">
          <form
            onSubmit={handleCreateTransfer}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3"
          >
            <div className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-100">
              <Plus className="w-4 h-4 text-indigo-600" /> Initiate Controlled Intra-Company / Inter-Company Transfer
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs">
              <select
                required
                value={trfAssetId}
                onChange={(e) => setTrfAssetId(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">Select Asset *</option>
                {activeAssets.slice(0, 200).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.asset_number} — {a.name}
                  </option>
                ))}
              </select>
              <select
                value={trfToCompanyId}
                onChange={(e) => {
                  setTrfToCompanyId(e.target.value);
                  setTrfToSiteId('');
                }}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">Same Company (Intra)</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} — {c.name}
                  </option>
                ))}
              </select>
              <select
                required
                value={trfToSiteId}
                onChange={(e) => setTrfToSiteId(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">Target Site *</option>
                {filteredDestSites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.code} — {s.name}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                value={trfQty}
                onChange={(e) => setTrfQty(e.target.value)}
                placeholder="Qty"
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                type="date"
                required
                value={trfDate}
                onChange={(e) => setTrfDate(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                type="text"
                required
                placeholder="Transfer Reason *"
                value={trfReason}
                onChange={(e) => setTrfReason(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                Submit Transfer Request
              </button>
            </div>
          </form>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300">
                <tr>
                  <th className="py-2.5 px-3">Transfer #</th>
                  <th className="py-2.5 px-3">Scope</th>
                  <th className="py-2.5 px-3">Asset</th>
                  <th className="py-2.5 px-3">Route</th>
                  <th className="py-2.5 px-3">Carrying NBV</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Workflow Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {transfers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-400">
                      No transfer requests recorded yet.
                    </td>
                  </tr>
                ) : (
                  transfers.map((tr) => (
                    <tr key={tr.id}>
                      <td className="py-2 px-3 font-mono font-semibold">{tr.transfer_number}</td>
                      <td className="py-2 px-3">
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-semibold text-[10px]">
                          {tr.transfer_scope}
                        </span>
                      </td>
                      <td className="py-2 px-3">
                        <div className="font-semibold">{tr.asset_number}</div>
                        <div className="text-[11px] text-slate-500">{tr.asset_name}</div>
                      </td>
                      <td className="py-2 px-3">
                        {tr.from_company_code}/{tr.from_site_name} → {tr.to_company_code}/{tr.to_site_name}
                      </td>
                      <td className="py-2 px-3 font-mono tabular-nums">
                        {tr.currency_code} {tr.carrying_nbv || '0.00'}
                      </td>
                      <td className="py-2 px-3 font-semibold">{tr.status}</td>
                      <td className="py-2 px-3 text-right space-x-1.5 whitespace-nowrap">
                        {tr.status === 'PENDING_APPROVAL' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleTransferAction(tr.id, 'APPROVE')}
                              className="px-2 py-1 rounded bg-emerald-600 text-white text-[11px] font-semibold cursor-pointer"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => handleTransferAction(tr.id, 'REJECT')}
                              className="px-2 py-1 rounded bg-rose-600 text-white text-[11px] font-semibold cursor-pointer"
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {tr.status === 'APPROVED' && (
                          <button
                            type="button"
                            onClick={() => handleTransferAction(tr.id, 'DISPATCH')}
                            className="px-2 py-1 rounded bg-amber-600 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Truck className="w-3 h-3" /> Dispatch
                          </button>
                        )}
                        {(tr.status === 'APPROVED' || tr.status === 'IN_TRANSIT') && (
                          <button
                            type="button"
                            onClick={() => handleTransferAction(tr.id, 'RECEIVE')}
                            className="px-2 py-1 rounded bg-indigo-600 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <PackageCheck className="w-3 h-3" /> Receive
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 2. SPLIT, MERGE & COMPONENTS */}
      {activeTab === 'restructures' && (
        <div className="space-y-4">
          <form
            onSubmit={handleRestructureSubmit}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3 text-xs"
          >
            <div className="flex items-center gap-2 flex-wrap">
              {(['SPLIT_QUANTITY', 'SPLIT_VALUE', 'MERGE'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setRestructureMode(m)}
                  className={`px-3 py-1 rounded-lg font-semibold cursor-pointer ${
                    restructureMode === m
                      ? 'bg-slate-900 dark:bg-indigo-600 text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {m.replace('_', ' ')}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <select
                required
                value={primaryAssetId}
                onChange={(e) => setPrimaryAssetId(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">{restructureMode === 'MERGE' ? 'Surviving Parent Asset *' : 'Source Asset *'}</option>
                {activeAssets.slice(0, 200).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.asset_number} — {a.name}
                  </option>
                ))}
              </select>

              {restructureMode === 'SPLIT_QUANTITY' && (
                <>
                  <input
                    type="number"
                    min={1}
                    required
                    value={splitQtyOut}
                    onChange={(e) => setSplitQtyOut(e.target.value)}
                    placeholder="Split-out Qty *"
                    className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                  <input
                    type="text"
                    value={splitLotName}
                    onChange={(e) => setSplitLotName(e.target.value)}
                    placeholder="New Lot Asset Name (Optional)"
                    className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </>
              )}

              {restructureMode === 'SPLIT_VALUE' && (
                <>
                  <input
                    type="text"
                    required
                    value={splitComp1Name}
                    onChange={(e) => setSplitComp1Name(e.target.value)}
                    placeholder="Component 1 Name *"
                    className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                  <input
                    type="text"
                    required
                    value={splitComp1Cost}
                    onChange={(e) => setSplitComp1Cost(e.target.value)}
                    placeholder="Component 1 Cost *"
                    className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                  <input
                    type="text"
                    required
                    value={splitComp2Name}
                    onChange={(e) => setSplitComp2Name(e.target.value)}
                    placeholder="Component 2 Name *"
                    className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                  <input
                    type="text"
                    required
                    value={splitComp2Cost}
                    onChange={(e) => setSplitComp2Cost(e.target.value)}
                    placeholder="Component 2 Cost *"
                    className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </>
              )}

              {restructureMode === 'MERGE' && (
                <select
                  required
                  value={mergeSourceId}
                  onChange={(e) => setMergeSourceId(e.target.value)}
                  className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="">Asset to Merge Into Surviving *</option>
                  {activeAssets
                    .filter((a) => String(a.id) !== primaryAssetId)
                    .slice(0, 200)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.asset_number} — {a.name}
                      </option>
                    ))}
                </select>
              )}

              <input
                type="text"
                required
                value={restructureReason}
                onChange={(e) => setRestructureReason(e.target.value)}
                placeholder="Governance Reason *"
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-semibold cursor-pointer"
              >
                Execute {restructureMode.replace('_', ' ')}
              </button>
            </div>
          </form>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="py-2.5 px-3">Restructure #</th>
                  <th className="py-2.5 px-3">Operation</th>
                  <th className="py-2.5 px-3">Primary Asset</th>
                  <th className="py-2.5 px-3">Effective Date</th>
                  <th className="py-2.5 px-3">Reason</th>
                  <th className="py-2.5 px-3">Actor</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {restructures.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-slate-400">
                      No split, merge, or componentization events recorded yet.
                    </td>
                  </tr>
                ) : (
                  restructures.map((r) => (
                    <tr key={r.id}>
                      <td className="py-2 px-3 font-mono font-semibold">{r.restructure_number}</td>
                      <td className="py-2 px-3 font-semibold">{r.operation_type}</td>
                      <td className="py-2 px-3">
                        {r.primary_asset_number} — {r.primary_asset_name}
                      </td>
                      <td className="py-2 px-3 font-mono">{r.effective_date}</td>
                      <td className="py-2 px-3">{r.reason}</td>
                      <td className="py-2 px-3">{r.actor_name || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3. PRE-DISPOSAL RETIREMENT APPROVALS */}
      {activeTab === 'retirements' && (
        <div className="space-y-4">
          <form
            onSubmit={handleCreateRetirement}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3 text-xs"
          >
            <div className="font-bold text-slate-800 dark:text-slate-100">
              Submit Pre-Disposal Retirement / Buyback Request (Maker-Checker)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
              <select
                required
                value={retAssetId}
                onChange={(e) => setRetAssetId(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">Select Asset *</option>
                {activeAssets.slice(0, 200).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.asset_number} — {a.name}
                  </option>
                ))}
              </select>
              <select
                value={retType}
                onChange={(e) => setRetType(e.target.value as any)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="SCRAP">SCRAP</option>
                <option value="SALE">SALE</option>
                <option value="WRITE_OFF">WRITE OFF</option>
                <option value="DONATION">DONATION</option>
                <option value="THEFT_LOSS">THEFT / LOSS</option>
                {domain !== 'EAM' && <option value="BUYBACK">BUYBACK</option>}
              </select>
              <input
                type="date"
                required
                value={retDate}
                onChange={(e) => setRetDate(e.target.value)}
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                type="text"
                value={retProceeds}
                onChange={(e) => setRetProceeds(e.target.value)}
                placeholder="Est. Proceeds"
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                type="text"
                value={retDocRef}
                onChange={(e) => setRetDocRef(e.target.value)}
                placeholder="Committee Ref #"
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                type="text"
                required
                value={retReason}
                onChange={(e) => setRetReason(e.target.value)}
                placeholder="Retirement Justification *"
                className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-semibold cursor-pointer"
              >
                Submit Retirement Request
              </button>
            </div>
          </form>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="py-2.5 px-3">Request #</th>
                  <th className="py-2.5 px-3">Asset</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-3">Carrying NBV</th>
                  <th className="py-2.5 px-3">Est. Proceeds</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Review</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {retirements.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-400">
                      No retirement approval requests yet.
                    </td>
                  </tr>
                ) : (
                  retirements.map((rr) => (
                    <tr key={rr.id}>
                      <td className="py-2 px-3 font-mono font-semibold">{rr.request_number}</td>
                      <td className="py-2 px-3">
                        {rr.asset_number} — {rr.asset_name}
                      </td>
                      <td className="py-2 px-3 font-semibold">{rr.retirement_type}</td>
                      <td className="py-2 px-3 font-mono tabular-nums">
                        {rr.currency_code} {rr.carrying_nbv}
                      </td>
                      <td className="py-2 px-3 font-mono tabular-nums">
                        {rr.currency_code} {rr.estimated_proceeds}
                      </td>
                      <td className="py-2 px-3 font-semibold">{rr.status}</td>
                      <td className="py-2 px-3 text-right space-x-1.5">
                        {rr.status === 'PENDING_APPROVAL' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleReviewRetirement(rr.id, 'APPROVE')}
                              className="px-2 py-1 rounded bg-emerald-600 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <CheckCircle2 className="w-3 h-3" /> Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => handleReviewRetirement(rr.id, 'REJECT')}
                              className="px-2 py-1 rounded bg-rose-600 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <XCircle className="w-3 h-3" /> Reject
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 4. STAGE-2 IMPORT BATCH GOVERNANCE LEDGER */}
      {activeTab === 'import-batches' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="py-2.5 px-3">Batch #</th>
                <th className="py-2.5 px-3">Company</th>
                <th className="py-2.5 px-3">File / Format</th>
                <th className="py-2.5 px-3">SHA-256</th>
                <th className="py-2.5 px-3">Imported / Dup / Err</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3 text-right">Exceptions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {importBatches.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-slate-400">
                    No bulk asset import batches recorded yet.
                  </td>
                </tr>
              ) : (
                importBatches.map((b) => (
                  <tr key={b.id}>
                    <td className="py-2 px-3 font-mono font-semibold">{b.batch_number}</td>
                    <td className="py-2 px-3">{b.company_code}</td>
                    <td className="py-2 px-3">
                      <div className="font-medium">{b.filename}</div>
                      <div className="text-[10px] text-slate-500">{b.file_format} · {b.actor_name || 'System'}</div>
                    </td>
                    <td className="py-2 px-3 font-mono text-[10px] text-slate-500">
                      {String(b.file_sha256 || '').slice(0, 14)}…
                    </td>
                    <td className="py-2 px-3 font-mono tabular-nums">
                      <span className="text-emerald-600 font-bold">{b.imported_count}</span> /{' '}
                      <span className="text-amber-600">{b.duplicate_count}</span> /{' '}
                      <span className="text-rose-600">{b.error_count}</span>
                    </td>
                    <td className="py-2 px-3 font-semibold">{b.status}</td>
                    <td className="py-2 px-3 text-right">
                      {(Number(b.duplicate_count) > 0 || Number(b.error_count) > 0) && (
                        <button
                          type="button"
                          onClick={() =>
                            downloadAuthenticatedFile(
                              `/api/assets/import-batches/${b.id}/exceptions.csv`,
                              `${b.batch_number}_exceptions.csv`
                            )
                          }
                          className="px-2 py-1 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Download className="w-3 h-3" /> CSV
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
