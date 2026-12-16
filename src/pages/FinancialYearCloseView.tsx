import React, { useState, useEffect, useMemo, useRef } from 'react';
import { FinancialYearClose, FinancialBook, User, Asset } from '../types/inasset.ts';
import {
  CheckCircle2,
  ShieldAlert,
  PlusCircle,
  RotateCcw,
  Download,
  SlidersHorizontal,
  Printer,
  AlertCircle,
  ExternalLink,
  Scale,
} from 'lucide-react';
import { fetchJson, createIdempotencyKey } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { CurrencyInput } from '../components/ui/CurrencyInput.tsx';
import { FinancialBookSelector } from '../components/FinancialBookSelector.tsx';
import { StatutoryRuleTrigger } from '../components/help/StatutoryRuleTrigger.tsx';

interface FinancialYearCloseViewProps {
  currentUser: User | null;
  selectedCompanyId?: number | null;
  asOfDate: string;
  assets?: Asset[];
  onSelectAsset?: (assetId: number) => void;
}

export const FinancialYearCloseView: React.FC<FinancialYearCloseViewProps> = ({
  currentUser,
  selectedCompanyId = null,
  asOfDate,
  assets = [],
  onSelectAsset,
}) => {
  const [closes, setCloses] = useState<FinancialYearClose[]>([]);
  const [selectedCloseId, setSelectedCloseId] = useState<number | null>(null);
  const [closeDetails, setCloseDetails] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [availableBooks, setAvailableBooks] = useState<FinancialBook[]>([]);

  // New Close Modal state
  const [isNewCloseModalOpen, setIsNewCloseModalOpen] = useState(false);
  const [newFy, setNewFy] = useState('2025-26');
  const [newCloseBookId, setNewCloseBookId] = useState<number | null>(null);
  const [newNotes, setNewNotes] = useState('');

  // Adjustment Modal state
  const [isAdjModalOpen, setIsAdjModalOpen] = useState(false);
  const [adjAssetId, setAdjAssetId] = useState<number>(assets[0]?.id || 1);
  const [adjType, setAdjType] = useState('AUDIT_CORRECTION');
  const [adjAmount, setAdjAmount] = useState('1500.00');
  const [adjReason, setAdjReason] = useState('');

  const canMutateFinance =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'Finance';

  // Format Indian Currency
  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  const loadCloses = async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
      const qs = params.toString() ? `?${params.toString()}` : '';
      const data = await fetchJson<FinancialYearClose[]>(`/api/closes${qs}`);
      setCloses(data);
      if (data.length > 0) {
        setSelectedCloseId((prev) => (prev && data.some((c) => c.id === prev) ? prev : data[0].id));
      } else {
        setSelectedCloseId(null);
        setCloseDetails(null);
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to load financial closes: ${err.message}` });
    } finally {
      setLoading(false);
    }
  };

  const loadCloseDetails = async (id: number) => {
    try {
      const data = await fetchJson<any>(`/api/closes/${id}`);
      setCloseDetails(data);
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to load close details: ${err.message}` });
    }
  };

  useEffect(() => {
    loadCloses();
  }, [selectedCompanyId, selectedBookId]);

  useEffect(() => {
    if (selectedCloseId) {
      loadCloseDetails(selectedCloseId);
    }
  }, [selectedCloseId]);

  useEffect(() => {
    if (assets.length > 0 && !adjAssetId) {
      setAdjAssetId(assets[0].id);
    }
  }, [assets]);

  // Create New Close
  const handleCreateClose = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setActionLoading(true);
      setFeedback(null);
      const targetBookId = newCloseBookId ?? selectedBookId ?? undefined;
      const res = await fetchJson<any>('/api/closes', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId ?? undefined,
          financial_book_id: targetBookId,
          fiscal_year: newFy,
          notes: newNotes,
        }),
      });
      setIsNewCloseModalOpen(false);
      setFeedback({ type: 'success', message: `Draft Financial Close initiated for FY ${newFy}.` });
      await loadCloses();
      setSelectedCloseId(res.id);
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Creation failed: ${err.message}` });
    } finally {
      setActionLoading(false);
    }
  };

  // Submit Close for Review
  const submitKeyRef = useRef<string | null>(null);
  const approveKeyRef = useRef<string | null>(null);

  const handleSubmitClose = async () => {
    if (!selectedCloseId || actionLoading) return;
    try {
      setActionLoading(true);
      setFeedback(null);
      if (!submitKeyRef.current) submitKeyRef.current = createIdempotencyKey();
      await fetchJson(`/api/closes/${selectedCloseId}/submit`, {
        method: 'POST',
        idempotencyKey: submitKeyRef.current,
      });
      submitKeyRef.current = null;
      setFeedback({ type: 'success', message: 'Close submitted for independent Checker sign-off.' });
      await loadCloses();
      await loadCloseDetails(selectedCloseId);
    } catch (err: any) {
      if (err?.status === 409) submitKeyRef.current = null;
      setFeedback({ type: 'error', message: `Submit failed: ${err.message}` });
    } finally {
      setActionLoading(false);
    }
  };

  // Approve Close (Enforces Maker-Checker)
  const handleApproveClose = async () => {
    if (!selectedCloseId || actionLoading) return;
    try {
      setActionLoading(true);
      setFeedback(null);
      if (!approveKeyRef.current) approveKeyRef.current = createIdempotencyKey();
      await fetchJson(`/api/closes/${selectedCloseId}/approve`, {
        method: 'POST',
        idempotencyKey: approveKeyRef.current,
      });
      approveKeyRef.current = null;
      setFeedback({ type: 'success', message: 'Financial Year Close approved and locked with SHA-256 snapshots and GL batch.' });
      await loadCloses();
      await loadCloseDetails(selectedCloseId);
    } catch (err: any) {
      if (err?.status === 409) approveKeyRef.current = null;
      setFeedback({ type: 'error', message: err.message || 'Close approval failed.' });
    } finally {
      setActionLoading(false);
    }
  };

  // Reopen Close
  const handleReopenClose = async () => {
    if (!selectedCloseId) return;
    try {
      setActionLoading(true);
      setFeedback(null);
      const res = await fetchJson<any>(`/api/closes/${selectedCloseId}/reopen`, { method: 'POST' });
      setFeedback({ type: 'success', message: 'Created a new Draft revision from the locked close.' });
      await loadCloses();
      setSelectedCloseId(res.newCloseId);
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Reopen failed: ${err.message}` });
    } finally {
      setActionLoading(false);
    }
  };

  // Add Adjustment
  const handleAddAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCloseId) return;
    try {
      setActionLoading(true);
      setFeedback(null);
      await fetchJson(`/api/closes/${selectedCloseId}/adjustments`, {
        method: 'POST',
        body: JSON.stringify({
          asset_id: adjAssetId,
          adjustment_type: adjType,
          signed_amount: adjAmount,
          reason: adjReason,
        }),
      });
      setIsAdjModalOpen(false);
      setAdjReason('');
      setFeedback({ type: 'success', message: 'Pre-close audit adjustment recorded.' });
      await loadCloseDetails(selectedCloseId);
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Adjustment failed: ${err.message}` });
    } finally {
      setActionLoading(false);
    }
  };

  // Computed Statutory Totals for Snapshots, Adjustments, and GL Posting Batch Trial Balance
  const closeProofTotals = useMemo(() => {
    const snapshots = closeDetails?.snapshots || [];
    const lines = closeDetails?.postingLines || [];
    const adjustments = closeDetails?.adjustments || [];

    const openingNbv = snapshots.reduce((s: number, r: any) => s + Number(r.opening_nbv || 0), 0);
    const periodDep = snapshots.reduce((s: number, r: any) => s + Number(r.period_depreciation || 0), 0);
    const closingNbv = snapshots.reduce((s: number, r: any) => s + Number(r.closing_nbv || 0), 0);
    const netAdjustments = adjustments.reduce((s: number, a: any) => s + Number(a.signed_amount || 0), 0);
    const totalDebit = lines.reduce((s: number, l: any) => s + Number(l.debit_amount || 0), 0);
    const totalCredit = lines.reduce((s: number, l: any) => s + Number(l.credit_amount || 0), 0);
    const glVariance = Math.abs(totalDebit - totalCredit);
    const isBalanced = glVariance < 0.01;

    return {
      openingNbv,
      periodDep,
      closingNbv,
      netAdjustments,
      totalDebit,
      totalCredit,
      glVariance,
      isBalanced,
    };
  }, [closeDetails]);

  // Export Snapshots to CSV
  const handleExportSnapshotsCsv = () => {
    const snapshots = closeDetails?.snapshots || [];
    const fy = closeDetails?.close?.fiscal_year || asOfDate;
    exportToCsv(
      `FY_${fy}_Closing_Snapshots`,
      [
        { header: 'Fiscal Year', accessor: () => closeDetails?.close?.fiscal_year || '' },
        { header: 'Revision', accessor: () => closeDetails?.close?.revision_number || 1 },
        { header: 'Asset Number', accessor: (s: any) => s.asset_number },
        { header: 'Depreciation Method', accessor: (s: any) => s.method },
        { header: 'Opening NBV (INR)', accessor: (s: any) => s.opening_nbv },
        { header: 'Period Depreciation (INR)', accessor: (s: any) => s.period_depreciation },
        { header: 'Closing NBV (INR)', accessor: (s: any) => s.closing_nbv },
        { header: 'SHA-256 Snapshot Hash', accessor: (s: any) => s.snapshot_hash },
      ],
      snapshots
    );
  };

  // Export Journal Posting Lines to CSV
  const handleExportPostingBatchCsv = () => {
    const lines = closeDetails?.postingLines || [];
    const fy = closeDetails?.close?.fiscal_year || asOfDate;
    exportToCsv(
      `FY_${fy}_GL_Posting_Batch`,
      [
        { header: 'Batch Number', accessor: () => closeDetails?.batches?.[0]?.batch_number || 'BATCH' },
        { header: 'Account Code', accessor: (l: any) => l.account_code },
        { header: 'Account Name', accessor: (l: any) => l.account_name },
        { header: 'Cost Centre', accessor: (l: any) => l.cost_center_code || '' },
        { header: 'Journal Description', accessor: (l: any) => l.description },
        { header: 'Debit Amount (INR)', accessor: (l: any) => l.debit_amount || 0 },
        { header: 'Credit Amount (INR)', accessor: (l: any) => l.credit_amount || 0 },
      ],
      lines
    );
  };

  const selectedClose: FinancialYearClose | undefined = closes.find((c) => c.id === selectedCloseId);
  const isPreparer = selectedClose?.prepared_by_user_id === currentUser?.id;

  return (
    <div className="space-y-5">
      {/* Compact Contextual Action Toolbar (Main page header comes from InAssetPageHeader) */}
      <div className="flex items-center justify-between gap-3 flex-wrap bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 shadow-2xs">
        <div className="flex min-w-0 items-center gap-3 flex-wrap text-xs text-slate-500 dark:text-slate-400">
          <FinancialBookSelector
            companyId={selectedCompanyId}
            selectedBookId={selectedBookId}
            onChange={(id) => setSelectedBookId(id)}
            includeAllOption
            allOptionLabel="All Financial Books"
            compact
            onBooksLoaded={(list) => {
              setAvailableBooks(list);
              if (newCloseBookId === null && list.length > 0) {
                const primary = list.find((b) => Number(b.is_primary) === 1) || list[0];
                setNewCloseBookId(Number(primary.id));
              }
            }}
          />
          <span className="text-slate-300 dark:text-slate-700">·</span>
          <span>{loading ? 'Loading close periods...' : `${closes.length} close(s)`}</span>
          {selectedClose && (
            <>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <span>
                Active: <strong className="font-mono text-slate-800 dark:text-slate-200">FY {selectedClose.fiscal_year} (Rev {selectedClose.revision_number})</strong>
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <StatutoryRuleTrigger
            category="GOVERNANCE"
            label="Finance Rule Book"
            ruleBookRef="CA 2013 Sec 128/134 · Ind AS 8"
            pageTitleHint="Financial Year Close, Period Locks & Audit Adjustments"
          />
          {canMutateFinance && selectedClose?.status === 'DRAFT' && (
            <button
              type="button"
              onClick={() => {
                if (assets.length > 0 && !adjAssetId) setAdjAssetId(assets[0].id);
                setIsAdjModalOpen(true);
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-semibold text-xs shadow-2xs cursor-pointer whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              <span>Record Audit Adjustment</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => window.print()}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-semibold text-xs shadow-2xs cursor-pointer print:hidden whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5 text-slate-500" />
            <span>Print Close Pack</span>
          </button>

          {canMutateFinance && (
            <button
              type="button"
              onClick={() => {
                if (selectedBookId) setNewCloseBookId(selectedBookId);
                setIsNewCloseModalOpen(true);
              }}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition font-semibold text-xs shadow-xs cursor-pointer whitespace-nowrap"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span>Initiate New Close</span>
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            feedback.type === 'error'
              ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="font-semibold underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Grid: Closes list on left, Details on right */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: List of Financial Closes */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs space-y-3 self-start">
          <div className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-2">
            Fiscal Period Closes ({closes.length})
          </div>

          <div className="space-y-2">
            {closes.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setSelectedCloseId(c.id)}
                className={`w-full text-left p-3.5 rounded-lg border transition cursor-pointer flex flex-col gap-1.5 ${
                  selectedCloseId === c.id
                    ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-300 dark:border-indigo-800/70 ring-1 ring-indigo-400/40'
                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-sm font-bold text-indigo-700 dark:text-indigo-300">FY {c.fiscal_year}</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      c.status === 'APPROVED'
                        ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                        : c.status === 'SUBMITTED'
                        ? 'bg-blue-100 dark:bg-blue-900/50 text-blue-800 dark:text-blue-300'
                        : c.status === 'DRAFT'
                        ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                        : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {c.status} (Rev {c.revision_number})
                  </span>
                </div>

                <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono flex items-center justify-between gap-2">
                  <span>{c.period_start} &rarr; {c.period_end}</span>
                  {c.book_code && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 text-[10px] font-bold">
                      {c.book_code}
                    </span>
                  )}
                </div>

                <div className="text-[11px] text-slate-400 truncate">
                  Prepared by: {c.prepared_by_name || 'Finance Maker'}
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* Right 2 Columns: Close Detail & Workflow */}
        <div className="lg:col-span-2 space-y-5">
          {closeDetails?.close && (
            <>
              {/* Close Header Status & Maker-Checker Actions */}
              <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-2xs space-y-4">
                <div className="flex items-center justify-between gap-4 flex-wrap">
                  <div>
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <span className="text-xl font-black font-mono text-slate-900 dark:text-slate-100">
                        Fiscal Year {closeDetails.close.fiscal_year}
                      </span>
                      <span className="text-xs text-slate-400 font-mono">
                        (Revision {closeDetails.close.revision_number})
                      </span>
                      {closeDetails.close.book_code && (
                        <span className="px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          {closeDetails.close.book_code} · {closeDetails.close.book_type || 'BOOK'}
                        </span>
                      )}
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                          closeDetails.close.status === 'APPROVED'
                            ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                            : closeDetails.close.status === 'SUBMITTED'
                            ? 'bg-blue-100 dark:bg-blue-900/50 text-blue-800 dark:text-blue-300'
                            : 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        {closeDetails.close.status}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Period: <strong className="font-mono">{closeDetails.close.period_start}</strong> to{' '}
                      <strong className="font-mono">{closeDetails.close.period_end}</strong> · {closeDetails.close.company_name}
                      {closeDetails.close.book_name ? ` · Book: ${closeDetails.close.book_name}` : ''}
                    </p>
                  </div>

                  {/* Maker-Checker Workflow Control Buttons */}
                  <div className="flex items-center gap-2 flex-wrap">
                    {closeDetails.close.status === 'DRAFT' && canMutateFinance && (
                      <button
                        type="button"
                        onClick={handleSubmitClose}
                        disabled={actionLoading}
                        className="px-3.5 py-1.5 ap-btn-primary rounded-lg text-xs font-semibold cursor-pointer"
                      >
                        Submit for Checker Review &rarr;
                      </button>
                    )}

                    {closeDetails.close.status === 'SUBMITTED' && canMutateFinance && (
                      <div className="flex items-center gap-2">
                        {isPreparer ? (
                          <div className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 rounded-lg text-xs font-medium">
                            <ShieldAlert className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                            <span>Maker cannot approve own close (Requires independent Checker)</span>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={handleApproveClose}
                            disabled={actionLoading}
                            className="px-3.5 py-1.5 bg-emerald-600 text-white rounded-lg text-xs font-bold hover:bg-emerald-700 shadow-xs cursor-pointer flex items-center gap-1.5"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Approve &amp; Lock Close</span>
                          </button>
                        )}
                      </div>
                    )}

                    {closeDetails.close.status === 'APPROVED' && canMutateFinance && (
                      <button
                        type="button"
                        onClick={handleReopenClose}
                        disabled={actionLoading}
                        className="px-3 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                        <span>Reopen Close Revision</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Statutory Financial Proof Strip */}
                {(closeDetails.snapshots?.length > 0 || closeDetails.postingLines?.length > 0) && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[10px] font-bold uppercase text-slate-400">Opening NBV</div>
                      <div className="font-mono font-bold text-sm text-slate-900 dark:text-slate-100 mt-0.5 tabular-nums">
                        {formatINR(closeProofTotals.openingNbv)}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[10px] font-bold uppercase text-amber-600 dark:text-amber-400">Period Deprec.</div>
                      <div className="font-mono font-bold text-sm text-amber-700 dark:text-amber-300 mt-0.5 tabular-nums">
                        {formatINR(closeProofTotals.periodDep)}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[10px] font-bold uppercase text-emerald-600 dark:text-emerald-400">Closing NBV</div>
                      <div className="font-mono font-bold text-sm text-emerald-700 dark:text-emerald-300 mt-0.5 tabular-nums">
                        {formatINR(closeProofTotals.closingNbv)}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                      <div className="text-[10px] font-bold uppercase text-slate-400">GL Trial Balance</div>
                      <div className={`font-mono font-bold text-xs mt-1 inline-flex items-center gap-1 ${closeProofTotals.isBalanced ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'}`}>
                        <Scale className="w-3.5 h-3.5" />
                        <span>{closeProofTotals.isBalanced ? 'Dr = Cr Balanced' : `Var: ${formatINR(closeProofTotals.glVariance)}`}</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Maker-Checker Provenance Box */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
                  <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">1. Prepared By (Maker)</span>
                    <span className="font-semibold text-slate-800 dark:text-slate-200">{closeDetails.close.prepared_by_name}</span>
                    <span className="text-[10px] text-slate-400 block font-mono">
                      {closeDetails.close.submitted_at ? `Submitted: ${closeDetails.close.submitted_at}` : 'In Draft'}
                    </span>
                  </div>

                  <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                    <span className="text-slate-400 block text-[10px] uppercase font-bold">2. Reviewed By (Checker)</span>
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      {closeDetails.close.approved_by_name || 'Pending Review'}
                    </span>
                    <span className="text-[10px] text-slate-400 block font-mono">
                      {closeDetails.close.approved_at ? `Approved: ${closeDetails.close.approved_at}` : 'Awaiting Sign-off'}
                    </span>
                  </div>
                </div>

                {/* Audit Adjustments List (if any) */}
                {closeDetails.adjustments && closeDetails.adjustments.length > 0 && (
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                    <div className="flex items-center justify-between text-[11px] font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-2">
                      <span>Recorded Audit Adjustments ({closeDetails.adjustments.length})</span>
                      <span className="font-mono text-amber-700 dark:text-amber-300">
                        Net: {closeProofTotals.netAdjustments >= 0 ? `+${formatINR(closeProofTotals.netAdjustments)}` : formatINR(closeProofTotals.netAdjustments)}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {closeDetails.adjustments.map((adj: any) => (
                        <div
                          key={adj.id}
                          className="flex items-center justify-between p-2.5 bg-amber-50/60 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-lg text-xs"
                        >
                          <div>
                            <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">{adj.asset_number}</span>
                            <span className="mx-1.5 text-slate-400">·</span>
                            <span className="font-semibold text-slate-800 dark:text-slate-200">{adj.adjustment_type}</span>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">{adj.reason}</div>
                          </div>
                          <div className="font-mono font-bold text-amber-800 dark:text-amber-300 whitespace-nowrap">
                            {Number(adj.signed_amount) >= 0 ? `+${formatINR(adj.signed_amount)}` : formatINR(adj.signed_amount)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Immutable Close Snapshots (FR-I-005) */}
              <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-2xs space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                      Immutable Period Asset Snapshots ({closeDetails.snapshots?.length || 0})
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      SHA-256 tamper-evident record frozen upon approval
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleExportSnapshotsCsv}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg text-xs font-semibold shadow-2xs cursor-pointer"
                    title="Export closing asset snapshots to CSV"
                  >
                    <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Export Snapshots (CSV)</span>
                  </button>
                </div>

                {closeDetails.snapshots?.length === 0 ? (
                  <div className="text-center py-6 text-slate-400 text-xs">
                    Snapshots will be automatically calculated and locked upon close approval.
                  </div>
                ) : (
                  <div className="ap-table-scroll">
                    <table className="w-full text-left text-xs font-mono border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400 font-sans uppercase text-[10px]">
                          <th className="pb-2">Asset #</th>
                          <th className="pb-2">Method</th>
                          <th className="pb-2 text-right">Opening NBV</th>
                          <th className="pb-2 text-right">Period Deprec.</th>
                          <th className="pb-2 text-right">Closing NBV</th>
                          <th className="pb-2 text-center">Snapshot Hash</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                        {closeDetails.snapshots.map((s: any) => (
                          <tr key={s.id} className="hover:bg-slate-50 dark:hover:bg-slate-800">
                            <td className="py-2 font-bold">
                              {onSelectAsset && s.asset_id ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectAsset(s.asset_id)}
                                  className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <span>{s.asset_number}</span>
                                  <ExternalLink className="w-3 h-3 opacity-60" />
                                </button>
                              ) : (
                                <span className="text-indigo-600 dark:text-indigo-400">{s.asset_number}</span>
                              )}
                            </td>
                            <td className="py-2 text-slate-600 dark:text-slate-400">{s.method}</td>
                            <td className="py-2 text-right text-slate-700 dark:text-slate-300 whitespace-nowrap">{formatINR(s.opening_nbv)}</td>
                            <td className="py-2 text-right text-amber-600 dark:text-amber-400 font-bold whitespace-nowrap">{formatINR(s.period_depreciation)}</td>
                            <td className="py-2 text-right text-emerald-600 dark:text-emerald-400 font-bold whitespace-nowrap">{formatINR(s.closing_nbv)}</td>
                            <td className="py-2 text-center text-[10px] text-slate-400 truncate max-w-[120px]" title={s.snapshot_hash}>
                              {s.snapshot_hash.substring(0, 12)}...
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                        <tr>
                          <td colSpan={2} className="py-2.5 px-1 font-sans text-[11px] uppercase text-slate-900 dark:text-white">
                            Snapshot Total ({closeDetails.snapshots.length} Assets)
                          </td>
                          <td className="py-2.5 text-right text-slate-900 dark:text-white whitespace-nowrap">{formatINR(closeProofTotals.openingNbv)}</td>
                          <td className="py-2.5 text-right text-amber-700 dark:text-amber-300 whitespace-nowrap">{formatINR(closeProofTotals.periodDep)}</td>
                          <td className="py-2.5 text-right text-emerald-700 dark:text-emerald-300 whitespace-nowrap">{formatINR(closeProofTotals.closingNbv)}</td>
                          <td className="py-2.5 text-center font-sans text-[10px] text-emerald-700 dark:text-emerald-300">SHA-256 Locked</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>

              {/* Balanced Internal Posting Register (FR-I-019) */}
              <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-2xs space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                      Internal Posting Register (Journal Batch)
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Balanced Double-Entry Journal Lines (Debit Expense / Credit Accumulated Depreciation)
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {closeDetails.batches?.length > 0 && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                        Batch: {closeDetails.batches[0].batch_number} ({closeDetails.batches[0].status})
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={handleExportPostingBatchCsv}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg text-xs font-semibold shadow-2xs cursor-pointer"
                      title="Export GL Posting Batch to CSV"
                    >
                      <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>Export GL Batch (CSV)</span>
                    </button>
                  </div>
                </div>

                {closeDetails.postingLines?.length === 0 ? (
                  <div className="text-center py-6 text-slate-400 text-xs">
                    No posting lines recorded. Posting lines generate automatically upon close approval.
                  </div>
                ) : (
                  <div className="ap-table-scroll">
                    <table className="w-full text-left text-xs font-mono border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400 font-sans uppercase text-[10px]">
                          <th className="pb-2">Account Code &amp; Name</th>
                          <th className="pb-2">Cost Centre</th>
                          <th className="pb-2">Asset / Description</th>
                          <th className="pb-2 text-right">Debit (Dr)</th>
                          <th className="pb-2 text-right">Credit (Cr)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                        {closeDetails.postingLines.map((l: any) => (
                          <tr key={l.id} className="hover:bg-slate-50 dark:hover:bg-slate-800">
                            <td className="py-2">
                              <span className="font-bold text-slate-800 dark:text-slate-200">{l.account_code}</span>
                              <div className="text-[10px] text-slate-400 font-sans">{l.account_name}</div>
                            </td>
                            <td className="py-2 font-mono text-[11px] text-indigo-700 dark:text-indigo-300 font-semibold whitespace-nowrap">
                              {l.cost_center_code || '—'}
                            </td>
                            <td className="py-2 font-sans text-slate-600 dark:text-slate-400 truncate max-w-xs">{l.description}</td>
                            <td className="py-2 text-right text-slate-800 dark:text-slate-200 font-bold whitespace-nowrap">
                              {Number(l.debit_amount) > 0 ? formatINR(l.debit_amount) : '—'}
                            </td>
                            <td className="py-2 text-right text-slate-800 dark:text-slate-200 font-bold whitespace-nowrap">
                              {Number(l.credit_amount) > 0 ? formatINR(l.credit_amount) : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                        <tr>
                          <td colSpan={3} className="py-2.5 px-1 font-sans text-[11px] uppercase text-slate-900 dark:text-white">
                            <span>Journal Batch Total ({closeDetails.postingLines.length} Lines)</span>
                            <span
                              className={`ml-2.5 px-2 py-0.5 rounded text-[10px] font-bold ${
                                closeProofTotals.isBalanced
                                  ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                                  : 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                              }`}
                            >
                              {closeProofTotals.isBalanced ? 'Dr = Cr Balanced ✓' : `Out of Balance: ${formatINR(closeProofTotals.glVariance)}`}
                            </span>
                          </td>
                          <td className="py-2.5 text-right text-slate-900 dark:text-white whitespace-nowrap">
                            {formatINR(closeProofTotals.totalDebit)}
                          </td>
                          <td className="py-2.5 text-right text-slate-900 dark:text-white whitespace-nowrap">
                            {formatINR(closeProofTotals.totalCredit)}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* NEW CLOSE MODAL */}
      {isNewCloseModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Initiate Financial Year Close</h2>
            <form onSubmit={handleCreateClose} className="space-y-4">
              {availableBooks.length > 0 && (
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Financial Book *</label>
                  <select
                    value={newCloseBookId ?? ''}
                    onChange={(e) => setNewCloseBookId(e.target.value ? Number(e.target.value) : null)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-medium"
                    required
                  >
                    {availableBooks.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.book_code} — {b.book_name} ({b.book_type}{Number(b.is_primary) === 1 ? ' · Primary' : ''})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Fiscal Year (Format: YYYY-YY)</label>
                <input
                  type="text"
                  placeholder="2025-26"
                  value={newFy}
                  onChange={(e) => setNewFy(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono"
                  pattern="\d{4}-\d{2}"
                  required
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Notes / Period Scope</label>
                <textarea
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  placeholder="e.g. Annual statutory close with audited asset register"
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg h-20"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsNewCloseModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-semibold cursor-pointer"
                >
                  Create Draft Close
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* RECORD AUDIT ADJUSTMENT MODAL (with Asset Dropdown) */}
      {isAdjModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Record Pre-Close Audit Adjustment</h2>
            <p className="text-slate-500 dark:text-slate-400">
              Post a documented depreciation or valuation adjustment to a specific asset prior to locking FY {selectedClose?.fiscal_year}.
            </p>
            <form onSubmit={handleAddAdjustment} className="space-y-4">
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Target Asset</label>
                <select
                  value={adjAssetId}
                  onChange={(e) => setAdjAssetId(Number(e.target.value))}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-medium"
                  required
                >
                  {assets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.asset_number} — {a.name} (NBV: {formatINR(a.netBookValue)})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Adjustment Classification</label>
                <select
                  value={adjType}
                  onChange={(e) => setAdjType(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  <option value="AUDIT_CORRECTION">AUDIT_CORRECTION (Statutory Audit Re-statement)</option>
                  <option value="IMPAIRMENT">IMPAIRMENT (Physical / Market Impairment Charge)</option>
                  <option value="REVALUATION">REVALUATION (Fair Value Adjustment)</option>
                  <option value="PRIOR_PERIOD_ADJ">PRIOR_PERIOD_ADJ (Prior Period Catch-up)</option>
                </select>
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1 whitespace-nowrap">
                  Signed Adjustment Amount
                </label>
                <CurrencyInput
                  currencyCode="INR"
                  step="0.01"
                  value={adjAmount}
                  onChange={(e) => setAdjAmount(e.target.value)}
                  required
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Audit Justification / Reference</label>
                <textarea
                  value={adjReason}
                  onChange={(e) => setAdjReason(e.target.value)}
                  placeholder="Provide statutory audit workpaper reference and explanation..."
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg h-20"
                  required
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsAdjModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-semibold cursor-pointer"
                >
                  Post Audit Adjustment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
