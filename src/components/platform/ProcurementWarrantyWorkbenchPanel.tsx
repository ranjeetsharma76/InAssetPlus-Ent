import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { Asset, Department, Vendor } from '../../types/inasset.ts';
import { AssetDomain, VendorContract } from '../../types/itamEam.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import {
  EnterpriseButton,
  EnterpriseDialog,
  EnterpriseStatusIndicator,
  EnterpriseStatusTone,
} from '../ui/EnterprisePrimitives.tsx';
import {
  ShoppingCart,
  PackageCheck,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  Plus,
  RefreshCw,
  FileCheck2,
  ClipboardCheck,
  Eye,
  X,
} from 'lucide-react';

interface ProcurementWarrantyWorkbenchPanelProps {
  selectedCompanyId: number | null;
  domainFilter: AssetDomain | 'ALL';
  mode: 'procurement' | 'warranties';
  vendors: Vendor[];
  departments: Department[];
  assets: Asset[];
  contracts: VendorContract[];
  canMutate: boolean;
  onAssetsMinted?: () => void;
}

function formatINR(val: number | string | null | undefined): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(Number(val) || 0);
}

export const ProcurementWarrantyWorkbenchPanel: React.FC<ProcurementWarrantyWorkbenchPanelProps> = ({
  selectedCompanyId,
  domainFilter,
  mode,
  vendors,
  departments,
  assets,
  contracts,
  canMutate,
  onAssetsMinted,
}) => {
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Procurement state
  const [requests, setRequests] = useState<any[]>([]);
  const [receipts, setReceipts] = useState<any[]>([]);
  const [inspectedPr, setInspectedPr] = useState<any | null>(null);
  const [showPrForm, setShowPrForm] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prDomain, setPrDomain] = useState<'ITAM' | 'EAM'>(domainFilter === 'EAM' ? 'EAM' : 'ITAM');
  const [prItemType, setPrItemType] = useState('HARDWARE');
  const [prQty, setPrQty] = useState('1');
  const [prUnitCost, setPrUnitCost] = useState('75000');
  const [prVendorId, setPrVendorId] = useState('');
  const [prDeptId, setPrDeptId] = useState('');
  const [prFiscalYear, setPrFiscalYear] = useState('2026-27');
  const [prStrictBudget, setPrStrictBudget] = useState(false);

  // GRN modal/inline form state
  const [grnTargetPr, setGrnTargetPr] = useState<any | null>(null);
  const [grnReceivedQty, setGrnReceivedQty] = useState('1');
  const [grnAcceptedQty, setGrnAcceptedQty] = useState('1');
  const [grnInvoiceNo, setGrnInvoiceNo] = useState('');
  const [grnInvoiceAmt, setGrnInvoiceAmt] = useState('');
  const [grnNotes, setGrnNotes] = useState('');

  // Variance override inline state
  const [overrideReceiptId, setOverrideReceiptId] = useState<number | null>(null);
  const [overrideReason, setOverrideReason] = useState('');

  // Warranties & SLAs state
  const [warrantySummary, setWarrantySummary] = useState<any | null>(null);
  const [claims, setClaims] = useState<any[]>([]);
  const [slaLogs, setSlaLogs] = useState<any[]>([]);
  const [showClaimForm, setShowClaimForm] = useState(false);
  const [claimAssetId, setClaimAssetId] = useState('');
  const [claimCoverageType, setClaimCoverageType] = useState<'OEM_WARRANTY' | 'EXTENDED_WARRANTY' | 'AMC' | 'SLA'>('OEM_WARRANTY');
  const [claimIssue, setClaimIssue] = useState('');
  const [claimAmount, setClaimAmount] = useState('0');
  const [claimAllowOverride, setClaimAllowOverride] = useState(false);

  const [showSlaForm, setShowSlaForm] = useState(false);
  const [slaContractId, setSlaContractId] = useState('');
  const [slaPeriod, setSlaPeriod] = useState('2026-Q4');
  const [slaMetric, setSlaMetric] = useState('Uptime / Response SLA');
  const [slaTarget, setSlaTarget] = useState('99.5%');
  const [slaActual, setSlaActual] = useState('99.8%');
  const [slaStatus, setSlaStatus] = useState<'MET' | 'WARNING' | 'BREACHED'>('MET');
  const [slaPenalty, setSlaPenalty] = useState('0');

  const companyQs = selectedCompanyId ? `company_id=${selectedCompanyId}` : '';

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === 'procurement') {
        const domainQs = domainFilter !== 'ALL' ? `domain=${domainFilter}` : '';
        const prQs = [companyQs, domainQs].filter(Boolean).join('&');
        const [prRows, grnRows] = await Promise.all([
          fetchJson<any[]>(`/api/platform/procurement${prQs ? `?${prQs}` : ''}`),
          fetchJson<any[]>(`/api/platform/procurement/receipts${companyQs ? `?${companyQs}` : ''}`),
        ]);
        setRequests(prRows || []);
        setReceipts(grnRows || []);
      } else {
        const [sumRes, claimRows, slaRows] = await Promise.all([
          fetchJson<any>(`/api/platform/warranties/summary${companyQs ? `?${companyQs}` : ''}`),
          fetchJson<any[]>(`/api/platform/warranties/claims${companyQs ? `?${companyQs}` : ''}`),
          fetchJson<any[]>(`/api/platform/contracts/sla-logs${companyQs ? `?${companyQs}` : ''}`),
        ]);
        setWarrantySummary(sumRes || null);
        setClaims(claimRows || []);
        setSlaLogs(slaRows || []);
      }
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load governance data' });
    } finally {
      setLoading(false);
    }
  }, [mode, companyQs, domainFilter]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleCreatePr = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/platform/procurement', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          asset_domain: prDomain,
          item_type: prItemType,
          title: prTitle,
          quantity: Number(prQty) || 1,
          estimated_unit_cost: Number(prUnitCost) || 0,
          vendor_id: prVendorId ? Number(prVendorId) : null,
          department_id: prDeptId ? Number(prDeptId) : null,
          fiscal_year: prFiscalYear,
          strict_budget_check: prStrictBudget,
        }),
      });
      setBanner({ type: 'ok', text: `Purchase Request "${prTitle}" submitted.` });
      setPrTitle('');
      setShowPrForm(false);
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to create purchase request' });
    }
  };

  const handleTransitionPr = async (pr: any, nextStatus: string) => {
    try {
      await fetchJson(`/api/platform/procurement/${pr.id}/transition`, {
        method: 'POST',
        body: JSON.stringify({
          next_status: nextStatus,
          override_maker_checker: true,
          override_reason: 'Authorized workbench workflow transition',
        }),
      });
      setBanner({ type: 'ok', text: `${pr.request_number} transitioned to ${nextStatus}.` });
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || `Failed to transition ${pr.request_number}` });
    }
  };

  const handleRecordGrn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!grnTargetPr) return;
    try {
      const res = await fetchJson<any>(`/api/platform/procurement/${grnTargetPr.id}/receipts`, {
        method: 'POST',
        body: JSON.stringify({
          received_quantity: Number(grnReceivedQty),
          accepted_quantity: Number(grnAcceptedQty),
          invoice_number: grnInvoiceNo || null,
          invoice_amount: grnInvoiceAmt !== '' ? Number(grnInvoiceAmt) : null,
          inspection_notes: grnNotes || null,
        }),
      });
      setBanner({
        type: 'ok',
        text: `GRN ${res.grn_number || ''} recorded (${res.three_way_match_status || 'MATCHED'}).`,
      });
      setGrnTargetPr(null);
      setGrnInvoiceNo('');
      setGrnInvoiceAmt('');
      setGrnNotes('');
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to record GRN receipt' });
    }
  };

  const handleOverrideVariance = async (receiptId: number) => {
    try {
      await fetchJson(`/api/platform/procurement/receipts/${receiptId}/override-variance`, {
        method: 'POST',
        body: JSON.stringify({
          reason: overrideReason,
          override_maker_checker: true,
        }),
      });
      setBanner({ type: 'ok', text: `3-Way Match variance overridden for GRN #${receiptId}.` });
      setOverrideReceiptId(null);
      setOverrideReason('');
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Variance override failed' });
    }
  };

  const handleCapitalizeGrn = async (receipt: any) => {
    try {
      const res = await fetchJson<any>(`/api/platform/procurement/receipts/${receipt.id}/capitalize`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setBanner({
        type: 'ok',
        text: `Capitalized ${res.capitalized_count || 0} asset(s) from ${receipt.grn_number} with balanced GL posting.`,
      });
      await loadData();
      if (onAssetsMinted) onAssetsMinted();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Capitalization failed' });
    }
  };

  const handleCreateClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/platform/warranties/claims', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId || undefined,
          asset_id: Number(claimAssetId),
          coverage_type: claimCoverageType,
          issue_summary: claimIssue,
          claimed_amount: Number(claimAmount) || 0,
          allow_out_of_window_override: claimAllowOverride,
        }),
      });
      setBanner({ type: 'ok', text: 'Warranty claim registered.' });
      setClaimIssue('');
      setClaimAmount('0');
      setShowClaimForm(false);
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to register warranty claim' });
    }
  };

  const handleUpdateClaimStatus = async (claimId: number, nextStatus: string, claimedAmount: number) => {
    try {
      await fetchJson(`/api/platform/warranties/claims/${claimId}`, {
        method: 'PUT',
        body: JSON.stringify({
          next_status: nextStatus,
          recovered_amount: nextStatus === 'SETTLED' ? claimedAmount : undefined,
        }),
      });
      setBanner({ type: 'ok', text: `Warranty claim #${claimId} moved to ${nextStatus}.` });
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to update warranty claim' });
    }
  };

  const handleCreateSla = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!slaContractId) return;
    try {
      await fetchJson(`/api/platform/contracts/${slaContractId}/sla-logs`, {
        method: 'POST',
        body: JSON.stringify({
          evaluation_period: slaPeriod,
          sla_metric: slaMetric,
          target_value: slaTarget,
          actual_value: slaActual,
          status: slaStatus,
          penalty_credit_amount: Number(slaPenalty) || 0,
        }),
      });
      setBanner({ type: 'ok', text: 'Contract SLA evaluation recorded.' });
      setShowSlaForm(false);
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to record SLA evaluation' });
    }
  };

  return (
    <div className="space-y-5">
      {banner && (
        <div
          className={`px-4 py-2.5 rounded-lg border text-xs font-medium flex items-center justify-between ${
            banner.type === 'ok'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="cursor-pointer opacity-70 hover:opacity-100">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {mode === 'procurement' ? (
        <>
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <ShoppingCart className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                Procurement-to-Asset Capitalization (PR → PO → GRN → 3-Way Match → GL)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Governed purchase requests with budget commitment tracking, partial/full Goods Receipt Notes, variance holds, and controlled fixed-asset capitalization.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={loadData}
                className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
              {canMutate && (
                <button
                  type="button"
                  onClick={() => setShowPrForm((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New Purchase Request</span>
                </button>
              )}
            </div>
          </div>

          {showPrForm && canMutate && (
            <form
              onSubmit={handleCreatePr}
              className="p-4 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/40 dark:bg-indigo-950/20 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs"
            >
              <div className="md:col-span-2">
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Request Title *</label>
                <input
                  required
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder="e.g. Dell Latitude 7450 Engineering Batch"
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Domain</label>
                <select
                  value={prDomain}
                  onChange={(e) => setPrDomain(e.target.value as 'ITAM' | 'EAM')}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="ITAM">ITAM</option>
                  <option value="EAM">EAM</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Item Type</label>
                <select
                  value={prItemType}
                  onChange={(e) => setPrItemType(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="HARDWARE">IT Hardware (CAPEX)</option>
                  <option value="EAM_ASSET">Plant / EAM Asset (CAPEX)</option>
                  <option value="SOFTWARE">Software License (OPEX)</option>
                  <option value="SPARE_PART">Spare Parts (OPEX)</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Quantity</label>
                <input
                  type="number"
                  min={1}
                  value={prQty}
                  onChange={(e) => setPrQty(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Unit Cost (INR)</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={prUnitCost}
                  onChange={(e) => setPrUnitCost(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Department</label>
                <select
                  value={prDeptId}
                  onChange={(e) => setPrDeptId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="">All / Shared</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Vendor</label>
                <select
                  value={prVendorId}
                  onChange={(e) => setPrVendorId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                >
                  <option value="">Select Vendor</option>
                  {vendors.map((v) => (
                    <option key={v.id} value={v.id}>{v.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Fiscal Year</label>
                <input
                  value={prFiscalYear}
                  onChange={(e) => setPrFiscalYear(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
              </div>
              <div className="flex items-center gap-2 pt-5">
                <input
                  id="strict-budget-pr"
                  type="checkbox"
                  checked={prStrictBudget}
                  onChange={(e) => setPrStrictBudget(e.target.checked)}
                />
                <label htmlFor="strict-budget-pr" className="font-medium text-slate-700 dark:text-slate-300">
                  Enforce Strict Budget Ceiling
                </label>
              </div>
              <div className="md:col-span-2 flex items-end justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowPrForm(false)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer"
                >
                  Submit PR
                </button>
              </div>
            </form>
          )}

          {/* PR Register (DataGrid 2.0 + Record Workspace Dialog) */}
          <InAssetDataGrid<any>
            moduleKey="procurement-requests"
            data={requests}
            keyField="id"
            companyId={selectedCompanyId}
            exportFileName="procurement-requests"
            searchPlaceholder="Filter PR #, PO #, title, vendor, or status..."
            emptyMessage="No procurement requests found."
            onRowClick={(pr) => setInspectedPr(pr)}
            columns={
              [
                {
                  id: 'request_number',
                  label: 'PR / PO #',
                  pinned: 'left',
                  accessor: (pr) => `${pr.request_number || ''} ${pr.po_number || ''}`.trim(),
                  cell: (pr) => (
                    <div className="font-mono">
                      <div className="font-bold ap-text">{pr.request_number}</div>
                      {pr.po_number && (
                        <div className="text-[10px] text-indigo-600 dark:text-indigo-400">
                          {pr.po_number}
                        </div>
                      )}
                    </div>
                  ),
                },
                {
                  id: 'title',
                  label: 'Title & Scope',
                  accessor: (pr) =>
                    `${pr.title || ''} ${pr.asset_domain || ''} ${pr.item_type || ''} ${pr.department_name || ''} ${pr.fiscal_year || ''}`.trim(),
                  cell: (pr) => (
                    <div>
                      <div className="font-semibold ap-text">{pr.title}</div>
                      <div className="text-[10px] ap-text-muted">
                        {pr.asset_domain} · {pr.item_type}
                        {pr.department_name ? ` · ${pr.department_name}` : ''}
                        {pr.fiscal_year ? ` · FY ${pr.fiscal_year}` : ''}
                      </div>
                    </div>
                  ),
                },
                {
                  id: 'quantity',
                  label: 'Qty (Rcv / Cap)',
                  align: 'center',
                  accessor: (pr) => Number(pr.quantity) || 0,
                  cell: (pr) => (
                    <span className="font-mono">
                      {pr.quantity} ({pr.received_quantity || 0} rcv / {pr.capitalized_quantity || 0} cap)
                    </span>
                  ),
                },
                {
                  id: 'total_cost',
                  label: 'Total Cost',
                  align: 'right',
                  accessor: (pr) => Number(pr.total_cost) || 0,
                  cell: (pr) => (
                    <span className="font-mono font-semibold ap-text">{formatINR(pr.total_cost)}</span>
                  ),
                },
                {
                  id: 'status',
                  label: 'Status',
                  filterType: 'select',
                  accessor: (pr) => pr.status || '',
                  cell: (pr) => {
                    const tone: EnterpriseStatusTone =
                      pr.status === 'REJECTED' || pr.status === 'CANCELLED'
                        ? 'danger'
                        : pr.status === 'RECEIVED' || pr.status === 'CAPITALIZED'
                        ? 'success'
                        : pr.status === 'SUBMITTED' || pr.status === 'ORDERED'
                        ? 'warning'
                        : 'info';
                    return <EnterpriseStatusIndicator tone={tone} label={pr.status} />;
                  },
                },
                {
                  id: 'actions',
                  label: 'Actions',
                  align: 'right',
                  sortable: false,
                  accessor: () => '',
                  cell: (pr) => (
                    <div
                      className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => setInspectedPr(pr)}
                        className="px-2 py-1 rounded border ap-divider text-[10px] font-semibold ap-text hover:bg-[var(--ap-surface-hover)] cursor-pointer inline-flex items-center gap-1"
                        title="Inspect requisition"
                      >
                        <Eye className="w-3 h-3" />
                        Inspect
                      </button>
                      {canMutate && pr.status === 'SUBMITTED' && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleTransitionPr(pr, 'APPROVED')}
                            className="px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-semibold cursor-pointer"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => handleTransitionPr(pr, 'REJECTED')}
                            className="px-2 py-1 rounded bg-rose-600 text-white text-[10px] font-semibold cursor-pointer"
                          >
                            Reject
                          </button>
                        </>
                      )}
                      {canMutate && pr.status === 'APPROVED' && (
                        <button
                          type="button"
                          onClick={() => handleTransitionPr(pr, 'ORDERED')}
                          className="px-2 py-1 rounded bg-indigo-600 text-white text-[10px] font-semibold cursor-pointer"
                        >
                          Issue PO
                        </button>
                      )}
                      {canMutate && pr.status === 'ORDERED' && (
                        <button
                          type="button"
                          onClick={() => {
                            const rem = Math.max(
                              1,
                              Number(pr.quantity) - Number(pr.received_quantity || 0)
                            );
                            setGrnTargetPr(pr);
                            setGrnReceivedQty(String(rem));
                            setGrnAcceptedQty(String(rem));
                            setGrnInvoiceAmt(
                              String(rem * (Number(pr.estimated_unit_cost) || 0))
                            );
                          }}
                          className="px-2 py-1 rounded bg-amber-600 text-white text-[10px] font-semibold cursor-pointer"
                        >
                          Record GRN
                        </button>
                      )}
                    </div>
                  ),
                },
              ] as ExtendedColumnDefinition<any>[]
            }
          />

          <EnterpriseDialog
            open={inspectedPr !== null}
            onClose={() => setInspectedPr(null)}
            title={inspectedPr ? `Requisition ${inspectedPr.request_number}` : 'Requisition Details'}
            description={inspectedPr?.title || ''}
            size="lg"
            footer={
              <div className="flex items-center gap-2">
                {canMutate && inspectedPr?.status === 'SUBMITTED' && (
                  <>
                    <EnterpriseButton
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        const target = inspectedPr;
                        setInspectedPr(null);
                        handleTransitionPr(target, 'APPROVED');
                      }}
                    >
                      Approve PR
                    </EnterpriseButton>
                    <EnterpriseButton
                      size="sm"
                      variant="danger"
                      onClick={() => {
                        const target = inspectedPr;
                        setInspectedPr(null);
                        handleTransitionPr(target, 'REJECTED');
                      }}
                    >
                      Reject PR
                    </EnterpriseButton>
                  </>
                )}
                {canMutate && inspectedPr?.status === 'APPROVED' && (
                  <EnterpriseButton
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      const target = inspectedPr;
                      setInspectedPr(null);
                      handleTransitionPr(target, 'ORDERED');
                    }}
                  >
                    Issue PO
                  </EnterpriseButton>
                )}
                <EnterpriseButton size="sm" variant="secondary" onClick={() => setInspectedPr(null)}>
                  Close
                </EnterpriseButton>
              </div>
            }
          >
            {inspectedPr && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted">Commercial &amp; Domain</div>
                  <p><span className="ap-text-muted">Domain:</span> <strong>{inspectedPr.asset_domain}</strong> · {inspectedPr.item_type}</p>
                  <p><span className="ap-text-muted">PO Reference:</span> <span className="font-mono">{inspectedPr.po_number || 'Pending PO'}</span></p>
                  <p><span className="ap-text-muted">Estimated Unit Cost:</span> <span className="font-mono">{formatINR(inspectedPr.estimated_unit_cost)}</span></p>
                  <p><span className="ap-text-muted">Total Requisition Value:</span> <strong className="font-mono">{formatINR(inspectedPr.total_cost)}</strong></p>
                </div>
                <div className="p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted">Budget &amp; Fulfilment</div>
                  <p><span className="ap-text-muted">Fiscal Year:</span> <strong>{inspectedPr.fiscal_year || '—'}</strong></p>
                  <p><span className="ap-text-muted">Department:</span> <strong>{inspectedPr.department_name || 'Shared'}</strong></p>
                  <p><span className="ap-text-muted">Quantity Ordered / Rcv / Cap:</span> <span className="font-mono">{inspectedPr.quantity} / {inspectedPr.received_quantity || 0} / {inspectedPr.capitalized_quantity || 0}</span></p>
                  <p><span className="ap-text-muted">Budget Check:</span> <strong>{inspectedPr.strict_budget_check ? 'Strict Ceiling Enforced' : 'Advisory'}</strong></p>
                </div>
                {inspectedPr.justification && (
                  <div className="sm:col-span-2 p-3 rounded-lg ap-surface-subtle border ap-divider">
                    <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted mb-1">Business Justification</div>
                    <p className="ap-text leading-relaxed">{inspectedPr.justification}</p>
                  </div>
                )}
              </div>
            )}
          </EnterpriseDialog>

          {grnTargetPr && canMutate && (
            <form
              onSubmit={handleRecordGrn}
              className="p-4 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/50 dark:bg-amber-950/20 space-y-3 text-xs"
            >
              <div className="flex items-center justify-between">
                <div className="font-bold text-slate-900 dark:text-slate-100">
                  Record Goods Receipt Note (GRN) for {grnTargetPr.request_number} ({grnTargetPr.po_number || 'PO'})
                </div>
                <button type="button" onClick={() => setGrnTargetPr(null)} className="text-slate-400 hover:text-slate-700">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Received Qty *</label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={grnReceivedQty}
                    onChange={(e) => {
                      setGrnReceivedQty(e.target.value);
                      setGrnAcceptedQty(e.target.value);
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Accepted Qty *</label>
                  <input
                    type="number"
                    min={0}
                    required
                    value={grnAcceptedQty}
                    onChange={(e) => setGrnAcceptedQty(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Vendor Invoice #</label>
                  <input
                    value={grnInvoiceNo}
                    onChange={(e) => setGrnInvoiceNo(e.target.value)}
                    placeholder="INV-2026-001"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Invoice Amount (INR)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={grnInvoiceAmt}
                    onChange={(e) => setGrnInvoiceAmt(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Inspection Notes</label>
                  <input
                    value={grnNotes}
                    onChange={(e) => setGrnNotes(e.target.value)}
                    placeholder="Serial check passed"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setGrnTargetPr(null)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer">
                  Save GRN &amp; Run 3-Way Match
                </button>
              </div>
            </form>
          )}

          {/* GRN Receipts & Capitalization Register */}
          <div className="space-y-2">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
              <PackageCheck className="w-3.5 h-3.5" />
              Goods Receipt Notes (GRN), 3-Way Invoice Match &amp; Capitalization
            </h4>
            <InAssetDataGrid<any>
              moduleKey="procurement-grn-receipts"
              data={receipts}
              keyField="id"
              companyId={selectedCompanyId}
              exportFileName="procurement-grn-receipts"
              searchPlaceholder="Filter GRN #, PR #, or 3-way match status..."
              emptyMessage="No GRN receipts recorded yet."
              columns={
                [
                  {
                    id: 'grn_number',
                    label: 'GRN #',
                    pinned: 'left',
                    accessor: (r) => `${r.grn_number || ''} ${r.received_date || ''}`.trim(),
                    cell: (r) => (
                      <div>
                        <div className="font-mono font-bold ap-text">{r.grn_number}</div>
                        <div className="text-[10px] ap-text-muted">{r.received_date}</div>
                      </div>
                    ),
                  },
                  {
                    id: 'request_number',
                    label: 'PR / Item',
                    accessor: (r) => `${r.request_number || ''} ${r.request_title || ''}`.trim(),
                    cell: (r) => (
                      <div>
                        <div className="font-semibold ap-text">{r.request_number}</div>
                        <div className="text-[10px] ap-text-muted">{r.request_title}</div>
                      </div>
                    ),
                  },
                  {
                    id: 'accepted_quantity',
                    label: 'Accepted / Rcv',
                    align: 'center',
                    accessor: (r) => Number(r.accepted_quantity) || 0,
                    cell: (r) => (
                      <span className="font-mono">
                        {r.accepted_quantity} / {r.received_quantity}
                      </span>
                    ),
                  },
                  {
                    id: 'invoice_amount',
                    label: 'Invoice & Variance',
                    align: 'right',
                    accessor: (r) => Number(r.invoice_amount) || 0,
                    cell: (r) => (
                      <div className="font-mono">
                        <div>{formatINR(r.invoice_amount)}</div>
                        {Number(r.variance_amount) !== 0 && (
                          <div className="text-[10px] text-amber-600 dark:text-amber-400">
                            Var: {formatINR(r.variance_amount)}
                          </div>
                        )}
                      </div>
                    ),
                  },
                  {
                    id: 'three_way_match_status',
                    label: '3-Way Match',
                    filterType: 'select',
                    accessor: (r) => r.three_way_match_status || '',
                    cell: (r) => (
                      <EnterpriseStatusIndicator
                        tone={r.three_way_match_status === 'VARIANCE_HOLD' ? 'danger' : 'success'}
                        label={r.three_way_match_status}
                      />
                    ),
                  },
                  {
                    id: 'capitalization_status',
                    label: 'Capitalization',
                    filterType: 'select',
                    accessor: (r) => r.capitalization_status || '',
                    cell: (r) => (
                      <EnterpriseStatusIndicator
                        tone={r.capitalization_status === 'CAPITALIZED' ? 'success' : 'neutral'}
                        label={`${r.capitalization_status}${r.capitalized_count > 0 ? ` (${r.capitalized_count})` : ''}`}
                      />
                    ),
                  },
                  {
                    id: 'actions',
                    label: 'Action',
                    align: 'right',
                    sortable: false,
                    accessor: () => '',
                    cell: (r) => (
                      <div className="inline-flex items-center gap-1.5">
                        {canMutate && r.three_way_match_status === 'VARIANCE_HOLD' && (
                          <button
                            type="button"
                            onClick={() => setOverrideReceiptId(r.id)}
                            className="px-2 py-1 rounded bg-amber-600 text-white text-[10px] font-semibold cursor-pointer"
                          >
                            Override Variance
                          </button>
                        )}
                        {canMutate &&
                          r.three_way_match_status !== 'VARIANCE_HOLD' &&
                          r.capitalization_status === 'PENDING' && (
                            <button
                              type="button"
                              onClick={() => handleCapitalizeGrn(r)}
                              className="px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-semibold cursor-pointer"
                            >
                              Capitalize to Assets &amp; GL
                            </button>
                          )}
                      </div>
                    ),
                  },
                ] as ExtendedColumnDefinition<any>[]
              }
            />

            {overrideReceiptId !== null && (
              <div className="p-3 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 flex items-center gap-2 text-xs">
                <input
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  placeholder="Enter variance approval justification (min 5 chars)..."
                  className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                />
                <button
                  type="button"
                  onClick={() => handleOverrideVariance(overrideReceiptId)}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-semibold cursor-pointer"
                >
                  Approve Override
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOverrideReceiptId(null);
                    setOverrideReason('');
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </>
      ) : (
        /* Warranties & Contract SLA Governance Mode */
        <>
          {warrantySummary && (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
                <div className="text-[10px] font-bold uppercase text-slate-400">Warranty Claims</div>
                <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 font-mono mt-1">
                  {warrantySummary.claims?.total ?? 0}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Claimed: {formatINR(warrantySummary.claims?.total_claimed)}
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
                <div className="text-[10px] font-bold uppercase text-slate-400">Vendor Recoveries</div>
                <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono mt-1">
                  {formatINR(warrantySummary.claims?.total_recovered)}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Open / In Review: {warrantySummary.claims?.open_count ?? 0}
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
                <div className="text-[10px] font-bold uppercase text-slate-400">SLA Breaches &amp; Credits</div>
                <div className="text-2xl font-extrabold text-rose-600 dark:text-rose-400 font-mono mt-1">
                  {warrantySummary.sla?.breached_count ?? 0}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Penalty Credits: {formatINR(warrantySummary.sla?.total_penalty_credits)}
                </div>
              </div>
              <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800">
                <div className="text-[10px] font-bold uppercase text-slate-400">Fleet Coverage Risk</div>
                <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 font-mono mt-1">
                  {warrantySummary.coverage?.uncovered_assets ?? 0}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Expiring ≤ 60d: {warrantySummary.coverage?.expiring_within_60d ?? 0}
                </div>
              </div>
            </div>
          )}

          {/* Warranty Claims Section */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                Asset Warranty &amp; AMC Claims Register
              </h3>
              {canMutate && (
                <button
                  type="button"
                  onClick={() => setShowClaimForm((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Register Claim</span>
                </button>
              )}
            </div>

            {showClaimForm && canMutate && (
              <form
                onSubmit={handleCreateClaim}
                className="p-4 rounded-xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/40 dark:bg-indigo-950/20 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs"
              >
                <div>
                  <label className="block font-semibold mb-1">Asset *</label>
                  <select
                    required
                    value={claimAssetId}
                    onChange={(e) => setClaimAssetId(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="">Select Asset</option>
                    {assets.slice(0, 150).map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.asset_number} — {a.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Coverage Type</label>
                  <select
                    value={claimCoverageType}
                    onChange={(e) => setClaimCoverageType(e.target.value as any)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="OEM_WARRANTY">OEM Warranty</option>
                    <option value="EXTENDED_WARRANTY">Extended Warranty</option>
                    <option value="AMC">AMC</option>
                    <option value="SLA">SLA</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Claimed Amount (INR)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={claimAmount}
                    onChange={(e) => setClaimAmount(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div className="flex items-center gap-2 pt-5">
                  <input
                    id="claim-override"
                    type="checkbox"
                    checked={claimAllowOverride}
                    onChange={(e) => setClaimAllowOverride(e.target.checked)}
                  />
                  <label htmlFor="claim-override" className="text-slate-700 dark:text-slate-300">
                    Allow Out-of-Window Override
                  </label>
                </div>
                <div className="md:col-span-3">
                  <label className="block font-semibold mb-1">Issue Summary *</label>
                  <input
                    required
                    value={claimIssue}
                    onChange={(e) => setClaimIssue(e.target.value)}
                    placeholder="Describe defect, part failure, or vendor RMA scope..."
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div className="flex items-end justify-end gap-2">
                  <button type="button" onClick={() => setShowClaimForm(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                    Cancel
                  </button>
                  <button type="submit" className="px-4 py-1.5 rounded-lg bg-indigo-600 text-white font-semibold cursor-pointer">
                    Submit Claim
                  </button>
                </div>
              </form>
            )}

            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2.5">Claim #</th>
                    <th className="px-3 py-2.5">Asset &amp; Coverage</th>
                    <th className="px-3 py-2.5">Issue Summary</th>
                    <th className="px-3 py-2.5 text-right">Claimed / Recovered</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5 text-right">Transition</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {claims.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-5 text-center text-slate-400">
                        No warranty claims recorded yet.
                      </td>
                    </tr>
                  ) : (
                    claims.map((c) => (
                      <tr key={c.id}>
                        <td className="px-3 py-2.5 font-mono font-bold">{c.claim_number}</td>
                        <td className="px-3 py-2.5">
                          <div className="font-semibold">{c.asset_number} — {c.asset_name}</div>
                          <div className="text-[10px] text-slate-500">{c.coverage_type}</div>
                        </td>
                        <td className="px-3 py-2.5 max-w-xs truncate">{c.issue_summary}</td>
                        <td className="px-3 py-2.5 text-right font-mono">
                          {formatINR(c.claimed_amount)} / <span className="text-emerald-600">{formatINR(c.recovered_amount)}</span>
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-bold text-[10px]">{c.status}</span>
                        </td>
                        <td className="px-3 py-2.5 text-right space-x-1">
                          {canMutate && c.status === 'OPEN' && (
                            <button
                              type="button"
                              onClick={() => handleUpdateClaimStatus(c.id, 'UNDER_REVIEW', Number(c.claimed_amount))}
                              className="px-2 py-1 rounded bg-indigo-600 text-white text-[10px] font-semibold cursor-pointer"
                            >
                              Review
                            </button>
                          )}
                          {canMutate && (c.status === 'OPEN' || c.status === 'UNDER_REVIEW') && (
                            <button
                              type="button"
                              onClick={() => handleUpdateClaimStatus(c.id, 'APPROVED', Number(c.claimed_amount))}
                              className="px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-semibold cursor-pointer"
                            >
                              Approve
                            </button>
                          )}
                          {canMutate && c.status === 'APPROVED' && (
                            <button
                              type="button"
                              onClick={() => handleUpdateClaimStatus(c.id, 'SETTLED', Number(c.claimed_amount))}
                              className="px-2 py-1 rounded bg-teal-600 text-white text-[10px] font-semibold cursor-pointer"
                            >
                              Settle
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

          {/* Contract SLA Logs Section */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <ClipboardCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                Vendor Contract SLA Evaluations &amp; Penalty Credits
              </h3>
              {canMutate && (
                <button
                  type="button"
                  onClick={() => setShowSlaForm((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Log SLA Evaluation</span>
                </button>
              )}
            </div>

            {showSlaForm && canMutate && (
              <form
                onSubmit={handleCreateSla}
                className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/20 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs"
              >
                <div>
                  <label className="block font-semibold mb-1">Contract *</label>
                  <select
                    required
                    value={slaContractId}
                    onChange={(e) => setSlaContractId(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="">Select Contract</option>
                    {contracts.map((ct) => (
                      <option key={ct.id} value={ct.id}>
                        {ct.contract_number} — {ct.title}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Evaluation Period *</label>
                  <input
                    required
                    value={slaPeriod}
                    onChange={(e) => setSlaPeriod(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">SLA Metric *</label>
                  <input
                    required
                    value={slaMetric}
                    onChange={(e) => setSlaMetric(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Status</label>
                  <select
                    value={slaStatus}
                    onChange={(e) => setSlaStatus(e.target.value as any)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="MET">MET</option>
                    <option value="WARNING">WARNING</option>
                    <option value="BREACHED">BREACHED</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Target Value *</label>
                  <input
                    required
                    value={slaTarget}
                    onChange={(e) => setSlaTarget(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Actual Value *</label>
                  <input
                    required
                    value={slaActual}
                    onChange={(e) => setSlaActual(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Penalty Credit (INR)</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={slaPenalty}
                    onChange={(e) => setSlaPenalty(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                </div>
                <div className="flex items-end justify-end gap-2">
                  <button type="button" onClick={() => setShowSlaForm(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700">
                    Cancel
                  </button>
                  <button type="submit" className="px-4 py-1.5 rounded-lg bg-emerald-600 text-white font-semibold cursor-pointer">
                    Save SLA Log
                  </button>
                </div>
              </form>
            )}

            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-3 py-2.5">Contract</th>
                    <th className="px-3 py-2.5">Period</th>
                    <th className="px-3 py-2.5">Metric</th>
                    <th className="px-3 py-2.5">Target vs. Actual</th>
                    <th className="px-3 py-2.5">Outcome</th>
                    <th className="px-3 py-2.5 text-right">Penalty Credit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {slaLogs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-5 text-center text-slate-400">
                        No SLA evaluations logged yet.
                      </td>
                    </tr>
                  ) : (
                    slaLogs.map((l) => (
                      <tr key={l.id}>
                        <td className="px-3 py-2.5 font-mono font-semibold">{l.contract_number}</td>
                        <td className="px-3 py-2.5">{l.evaluation_period}</td>
                        <td className="px-3 py-2.5">{l.sla_metric}</td>
                        <td className="px-3 py-2.5 font-mono">
                          {l.target_value} → <strong>{l.actual_value}</strong>
                        </td>
                        <td className="px-3 py-2.5">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              l.status === 'BREACHED'
                                ? 'bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300'
                                : l.status === 'WARNING'
                                ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300'
                                : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {l.status}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono">{formatINR(l.penalty_credit_amount)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
