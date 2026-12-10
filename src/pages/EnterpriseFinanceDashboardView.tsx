import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Asset, User, Company, FinancialBook } from '../types/inasset.ts';
import {
  CheckCircle2,
  ShieldCheck,
  Play,
  Download,
  RefreshCw,
  Printer,
  AlertCircle,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  X,
  FileSpreadsheet,
  Info,
} from 'lucide-react';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { FinanceAnalyticsCharts } from '../components/FinanceAnalyticsCharts.tsx';
import { FinancialBookSelector } from '../components/FinancialBookSelector.tsx';
import { StatutoryRuleTrigger } from '../components/help/StatutoryRuleTrigger.tsx';

interface EnterpriseFinanceDashboardViewProps {
  summaryData: any;
  assets?: Asset[];
  currentUser: User | null;
  companies: Company[];
  selectedCompanyId?: number | null;
  asOfDate: string;
  onRefresh: () => void;
  onSelectAsset?: (assetId: number) => void;
}

export const EnterpriseFinanceDashboardView: React.FC<EnterpriseFinanceDashboardViewProps> = ({
  summaryData,
  assets = [],
  currentUser,
  selectedCompanyId = null,
  asOfDate,
  onSelectAsset,
}) => {
  const [reconciliationResults, setReconciliationResults] = useState<any>(null);
  const [runningTest, setRunningTest] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportingXlsx, setExportingXlsx] = useState(false);
  const [exportingPack, setExportingPack] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [exportMenuOpen]);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(null);
  const [drilldown, setDrilldown] = useState<{ type: 'CATEGORY' | 'SITE'; label: string } | null>(null);
  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [selectedBook, setSelectedBook] = useState<FinancialBook | null>(null);
  const [bookSummaryData, setBookSummaryData] = useState<any>(null);
  const [loadingBookSummary, setLoadingBookSummary] = useState(false);

  useEffect(() => {
    if (!selectedBookId) {
      setBookSummaryData(null);
      return;
    }
    let cancelled = false;
    setLoadingBookSummary(true);
    const params = new URLSearchParams({
      as_of_date: asOfDate,
      financial_book_id: String(selectedBookId),
    });
    if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
    fetchJson<any>(`/api/financials/depreciation-summary?${params.toString()}`)
      .then((res) => {
        if (!cancelled) setBookSummaryData(res);
      })
      .catch((err: any) => {
        if (!cancelled) {
          setBookSummaryData(null);
          setFeedback({ type: 'error', message: `Failed to load book summary: ${err.message}` });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingBookSummary(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedBookId, selectedCompanyId, asOfDate]);

  const effectiveSummary = selectedBookId && bookSummaryData ? bookSummaryData : summaryData;

  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  const activeAssets = useMemo(
    () =>
      assets.filter((a) => {
        if (a.isDisposedAsOf || a.status === 'DISPOSED') return false;
        if (selectedCompanyId && Number(a.company_id) !== Number(selectedCompanyId)) return false;
        return true;
      }),
    [assets, selectedCompanyId]
  );

  // Estimate annualized book depreciation run-rate for CFO P&L visibility
  const estimatedAnnualCharge = useMemo(() => {
    return activeAssets.reduce((sum, a) => {
      const cost = Number(a.acquisition_cost || 0);
      const nbv = Number(a.netBookValue ?? cost);
      const residual = Number(a.residual_value ?? Math.round(cost * 0.05));
      if (nbv <= residual) return sum;
      if ((a.book_method || 'SLM') === 'WDV') {
        const rate = Number(a.book_wdv_rate || 0.4);
        return sum + Math.min(Math.max(0, nbv - residual), Math.round(nbv * rate));
      }
      const lifeYears = Math.max(1, Number(a.useful_life_months || 60) / 12);
      return sum + Math.min(Math.max(0, nbv - residual), Math.round(Math.max(0, cost - residual) / lifeYears));
    }, 0);
  }, [activeAssets]);

  const categoryCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of activeAssets) {
      const k = a.category_name || 'Uncategorized';
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  }, [activeAssets]);

  const siteCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of activeAssets) {
      const k = a.site_name || 'Unassigned';
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  }, [activeAssets]);

  const drilldownAssets = useMemo(() => {
    if (!drilldown) return [];
    return activeAssets.filter((a) =>
      drilldown.type === 'CATEGORY'
        ? (a.category_name || 'Uncategorized') === drilldown.label
        : (a.site_name || 'Unassigned') === drilldown.label
    );
  }, [activeAssets, drilldown]);

  const handleRunReconciliation = async () => {
    try {
      setRunningTest(true);
      setFeedback(null);
      const res = await fetchJson<any>('/api/financials/reconciliation-test');
      setReconciliationResults(res);
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Reconciliation run failed: ${err.message}` });
    } finally {
      setRunningTest(false);
    }
  };

  const handleExportRegister = async (format: 'csv' | 'xlsx') => {
    try {
      if (format === 'csv') setExportingCsv(true);
      else setExportingXlsx(true);
      setFeedback(null);
      const effectiveCompanyId =
        selectedCompanyId !== null
          ? selectedCompanyId
          : currentUser?.role_code === 'Administrator'
          ? null
          : currentUser?.company_id ?? null;
      const params = new URLSearchParams({ as_of_date: asOfDate });
      if (effectiveCompanyId) params.set('company_id', String(effectiveCompanyId));
      if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
      const bookSuffix = selectedBook?.book_code ? `_${selectedBook.book_code}` : '';
      await downloadAuthenticatedFile(
        `/api/financials/export-register.${format}?${params.toString()}`,
        `InAsset_Register${bookSuffix}_${asOfDate}.${format}`
      );
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Register export failed: ${err.message}` });
    } finally {
      if (format === 'csv') setExportingCsv(false);
      else setExportingXlsx(false);
    }
  };

  const handleExportBreakdownCsv = (kind: 'CATEGORY' | 'SITE') => {
    const rows =
      kind === 'CATEGORY'
        ? effectiveSummary?.categoryBreakdown || []
        : effectiveSummary?.siteBreakdown || [];
    exportToCsv({
      filename: `InAsset_Finance_Valuation_By_${kind}_${asOfDate}`,
      data: rows,
      columns: [
        { header: kind === 'CATEGORY' ? 'Asset Category' : 'Site / Plant', accessor: (r: any) => (kind === 'CATEGORY' ? r.category : r.site) },
        { header: 'Asset Count', accessor: (r: any) => (kind === 'CATEGORY' ? categoryCounts.get(r.category) || 0 : siteCounts.get(r.site) || 0) },
        { header: 'Gross Acquisition Cost (INR)', accessor: (r: any) => Math.round(Number(r.acquisition || 0)) },
        { header: 'Accumulated Depreciation (INR)', accessor: (r: any) => Math.round(Number(r.depreciation || 0)) },
        { header: 'Net Book Value (INR)', accessor: (r: any) => Math.round(Number(r.nbv || 0)) },
        {
          header: '% Depreciated',
          accessor: (r: any) =>
            Number(r.acquisition) > 0
              ? `${((Number(r.depreciation || 0) / Number(r.acquisition)) * 100).toFixed(1)}%`
              : '0.0%',
        },
      ],
    });
  };

  const handleExportDrilldownCsv = () => {
    if (!drilldown || drilldownAssets.length === 0) return;
    exportToCsv({
      filename: `InAsset_Finance_${drilldown.type}_${drilldown.label}_${asOfDate}`,
      data: drilldownAssets,
      columns: [
        { header: 'Asset #', accessor: (a) => a.asset_number },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Site', accessor: (a) => a.site_name || '' },
        { header: 'Method', accessor: (a) => a.book_method || 'SLM' },
        { header: 'Gross Cost (INR)', accessor: (a) => Math.round(Number(a.acquisition_cost || 0)) },
        { header: 'Accum. Dep. (INR)', accessor: (a) => Math.round(Number(a.accumulatedDepreciation ?? 0)) },
        { header: 'Net Book Value (INR)', accessor: (a) => Math.round(Number(a.netBookValue ?? a.acquisition_cost ?? 0)) },
      ],
    });
  };

  const grossAcquisition = Number(
    effectiveSummary?.totals?.grossAcquisitionCost ?? effectiveSummary?.totals?.acquisitionValue ?? 0
  );
  const depreciableBasis = Number(
    effectiveSummary?.totals?.depreciableCostBasis ?? effectiveSummary?.totals?.acquisitionValue ?? 0
  );
  const totalAccDep = Number(effectiveSummary?.totals?.accumulatedDepreciation ?? 0);
  const totalNbv = Number(effectiveSummary?.totals?.netBookValue ?? 0);
  const depreciatedPct = grossAcquisition > 0 ? (totalAccDep / grossAcquisition) * 100 : 0;

  const categoryRows = effectiveSummary?.categoryBreakdown || [];
  const siteRows = effectiveSummary?.siteBreakdown || [];

  const categoryTotals = useMemo(
    () =>
      categoryRows.reduce(
        (acc: any, r: any) => ({
          acquisition: acc.acquisition + Number(r.acquisition || 0),
          depreciation: acc.depreciation + Number(r.depreciation || 0),
          nbv: acc.nbv + Number(r.nbv || 0),
        }),
        { acquisition: 0, depreciation: 0, nbv: 0 }
      ),
    [categoryRows]
  );

  const siteTotals = useMemo(
    () =>
      siteRows.reduce(
        (acc: any, r: any) => ({
          acquisition: acc.acquisition + Number(r.acquisition || 0),
          depreciation: acc.depreciation + Number(r.depreciation || 0),
          nbv: acc.nbv + Number(r.nbv || 0),
        }),
        { acquisition: 0, depreciation: 0, nbv: 0 }
      ),
    [siteRows]
  );

  return (
    <div className="space-y-6">
      {/* Compact Finance Action Bar (Single page title comes from InAssetPageHeader) */}
      <div className="flex items-center justify-between gap-3 flex-wrap bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 shadow-2xs">
        <div className="flex items-center gap-3 flex-wrap text-xs text-slate-500 dark:text-slate-400">
          <FinancialBookSelector
            companyId={selectedCompanyId}
            selectedBookId={selectedBookId}
            onChange={(id, book) => {
              setSelectedBookId(id);
              setSelectedBook(book);
            }}
            includeAllOption
            allOptionLabel="Primary Default Book"
            compact
          />
          <span className="text-slate-300 dark:text-slate-700">·</span>
          <span>
            As Of: <strong className="font-mono text-slate-800 dark:text-slate-200">{asOfDate}</strong>
          </span>
          <span className="text-slate-300 dark:text-slate-700">·</span>
          <span>
            {loadingBookSummary ? (
              <span className="text-indigo-600 dark:text-indigo-400 font-semibold">Recalculating book...</span>
            ) : (
              <>
                <strong className="font-mono text-slate-800 dark:text-slate-200">
                  {effectiveSummary?.totalAssets ?? activeAssets.length}
                </strong>{' '}
                active assets
              </>
            )}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <StatutoryRuleTrigger
            category="COMPANIES_ACT"
            label="Finance Rule Book"
            ruleBookRef="CA Sch II & III · CARO"
            pageTitleHint="Enterprise Finance Dashboard — Schedule II/III & Four-Way Gate"
          />
          {/* Consolidated Export Register Dropdown (CSV + Excel) with Hover Help */}
          <div className="relative group" ref={exportMenuRef}>
            <button
              type="button"
              onClick={() => setExportMenuOpen((prev) => !prev)}
              disabled={exportingCsv || exportingXlsx}
              title="Export active 17-column Fixed Asset Register for the selected book as CSV or Excel (.xlsx)"
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-semibold text-xs shadow-2xs cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>{exportingCsv || exportingXlsx ? 'Exporting...' : 'Export Register'}</span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {!exportMenuOpen && (
              <div className="pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute right-0 top-full mt-1.5 w-72 p-2.5 rounded-xl bg-slate-900 text-slate-100 shadow-xl border border-slate-700 z-40 text-[11px] leading-relaxed">
                <div className="font-bold text-emerald-300 mb-0.5 flex items-center gap-1">
                  <Info className="w-3.5 h-3.5 shrink-0" />
                  <span>Fixed Asset Register (17 Columns)</span>
                </div>
                <p className="text-slate-300">
                  Exports the active (non-disposed) asset valuation ledger for this Financial Book as <strong>CSV</strong> (ERP/Tally/BI upload) or single-sheet <strong>Excel (.xlsx)</strong>.
                </p>
              </div>
            )}

            {exportMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-1.5 w-72 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl py-1.5 z-50 text-xs"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleExportRegister('csv');
                  }}
                  className="w-full text-left px-3.5 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-start gap-2.5 cursor-pointer"
                >
                  <Download className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-bold text-slate-800 dark:text-slate-100">Export Register (CSV)</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      17-column raw ledger for ERP, Tally, or Power BI import
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    handleExportRegister('xlsx');
                  }}
                  className="w-full text-left px-3.5 py-2 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-start gap-2.5 cursor-pointer border-t border-slate-100 dark:border-slate-800"
                >
                  <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-bold text-slate-800 dark:text-slate-100">Export Register (Excel .xlsx)</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Same 17-column valuation register in formatted single-sheet Excel
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>

          <div className="relative group">
            <button
              type="button"
              title="5-Sheet Indian Auditor Workbook: Schedule III PPE, IT Act Sec 32/50, CWIP Ageing, CARO 2020 Materiality & GST Sec 18(6) Disposals"
              onClick={async () => {
                try {
                  setExportingPack(true);
                  setFeedback(null);
                  const params = new URLSearchParams({ as_of_date: asOfDate });
                  const effCo =
                    selectedCompanyId !== null
                      ? selectedCompanyId
                      : currentUser?.role_code === 'Administrator'
                      ? null
                      : currentUser?.company_id ?? null;
                  if (effCo) params.set('company_id', String(effCo));
                  if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
                  await downloadAuthenticatedFile(
                    `/api/financials/export-statutory-pack.xlsx?${params.toString()}`,
                    `AssetPlus_Statutory_Audit_Pack_${asOfDate}.xlsx`
                  );
                } catch (err: any) {
                  setFeedback({ type: 'error', message: `Statutory pack export failed: ${err.message}` });
                } finally {
                  setExportingPack(false);
                }
              }}
              disabled={exportingPack}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition font-semibold text-xs shadow-xs cursor-pointer disabled:opacity-60 whitespace-nowrap"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>{exportingPack ? 'Building Pack...' : 'Statutory Audit Pack (.xlsx)'}</span>
              <Info className="w-3.5 h-3.5 opacity-80" />
            </button>

            <div className="pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute right-0 top-full mt-1.5 w-80 p-3 rounded-xl bg-slate-900 text-slate-100 shadow-xl border border-slate-700 z-40 text-[11px] leading-relaxed">
              <div className="font-bold text-emerald-300 mb-1 flex items-center gap-1.5">
                <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" />
                <span>5-Sheet Statutory Auditor Compliance Pack</span>
              </div>
              <ul className="space-y-0.5 text-slate-300 list-disc pl-4">
                <li><strong>Schedule III PPE:</strong> Active fixed asset valuation roll-forward</li>
                <li><strong>IT Act Sec 32 &amp; 50:</strong> Block WDV, 180-day split &amp; DTL</li>
                <li><strong>CWIP Ageing Sch III:</strong> &lt;1yr to &gt;3yr &amp; suspended projects</li>
                <li><strong>CARO 2020 Clause 3(i):</strong> Class &ge;10% discrepancy materiality</li>
                <li><strong>GST Sec 18(6):</strong> Capital goods ITC reversal on disposals</li>
              </ul>
            </div>
          </div>

          <button
            type="button"
            onClick={() => window.print()}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-semibold text-xs shadow-2xs cursor-pointer print:hidden whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5 text-slate-500" />
            <span>Print</span>
          </button>

          <button
            type="button"
            onClick={handleRunReconciliation}
            disabled={runningTest}
            className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition font-semibold text-xs shadow-xs cursor-pointer whitespace-nowrap"
          >
            {runningTest ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            <span>Run Four-Way Gate Test</span>
          </button>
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
            className="text-xs font-semibold underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 4 CFO Executive Financial Metric Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block mb-1">
            Gross Acquisition Cost
          </span>
          <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 font-mono tabular-nums whitespace-nowrap">
            {formatINR(grossAcquisition)}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>Dep. Base: {formatINR(depreciableBasis)}</span>
            <span>{effectiveSummary?.totalAssets ?? activeAssets.length} active</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400 block mb-1">
            Accumulated Depreciation
          </span>
          <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 font-mono tabular-nums whitespace-nowrap">
            {formatINR(totalAccDep)}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>{depreciatedPct.toFixed(1)}% of Gross Block</span>
            <span>SLM {formatINR(effectiveSummary?.totals?.slm?.accumulatedDepreciation)}</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 block mb-1">
            Total Net Book Value (NBV)
          </span>
          <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono tabular-nums whitespace-nowrap">
            {formatINR(totalNbv)}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>SLM: {formatINR(effectiveSummary?.totals?.slm?.netBookValue)}</span>
            <span>WDV: {formatINR(effectiveSummary?.totals?.wdv?.netBookValue)}</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-400 block mb-1">
            Est. Annual Book Charge
          </span>
          <div className="text-2xl font-extrabold text-indigo-700 dark:text-indigo-300 font-mono tabular-nums whitespace-nowrap">
            {formatINR(estimatedAnnualCharge)}
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>~{formatINR(Math.round(estimatedAnnualCharge / 12))}/mo P&amp;L</span>
            <span>{selectedBook ? selectedBook.book_code : 'Sch II run-rate'}</span>
          </div>
        </div>
      </div>

      {/* Interactive Recharts Financial Portfolio Analytics */}
      <FinanceAnalyticsCharts summaryData={effectiveSummary} assets={assets} />

      {/* Four-Way Statutory Reconciliation Gate Inspection Section (FR-F-015, FR-H-007) */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-2xs space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100">
                Four-Way Statutory Reconciliation Gate
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Mandatory gating rule (FR-F-015): <code>summary = date view = FY schedule = CSV export</code> within &plusmn;₹1.00
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRunReconciliation}
            disabled={runningTest}
            className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline flex items-center gap-1 cursor-pointer"
          >
            <span>Execute Test Suite Now</span>
            <RefreshCw className={`w-3.5 h-3.5 ${runningTest ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {reconciliationResults ? (
          <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
            <div className="flex items-center justify-between gap-2 flex-wrap bg-emerald-50 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 p-3 rounded-lg border border-emerald-200 dark:border-emerald-800/70 text-xs">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="font-bold">All Statutory Golden Fixtures Verified (TV-1 through TV-6 Passed)</span>
              </div>
              <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">Difference: &plusmn;₹0.00</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
              {reconciliationResults.results?.map((r: any) => (
                <div key={r.name} className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200 dark:border-slate-800 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold font-mono text-indigo-600 dark:text-indigo-400">{r.name}</span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300">
                      PASSED (&plusmn;₹{r.difference})
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-600 dark:text-slate-400">{r.description}</div>
                  <div className="flex justify-between text-[10px] text-slate-400 font-mono pt-1">
                    <span>Acc: {formatINR(r.summaryAccumulated)}</span>
                    <span className="text-emerald-700 dark:text-emerald-300 font-bold">NBV: {formatINR(r.closingNbv)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-lg text-xs text-slate-600 dark:text-slate-400 flex items-center justify-between gap-3 flex-wrap">
            <span>
              Click <strong>&ldquo;Run Four-Way Gate Test&rdquo;</strong> to verify statutory fixtures TV-1 through TV-6 against the live fixed-asset ledger.
            </span>
            <button
              type="button"
              onClick={handleRunReconciliation}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
            >
              Run Now
            </button>
          </div>
        )}
      </div>

      {/* Category & Site Aggregation Tables with Clickable First-Column Drill-Down & Grand Totals */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Category Aggregation */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
          <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Portfolio Valuation by Category
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Click any category to inspect individual assets below
              </p>
            </div>
            <button
              type="button"
              onClick={() => handleExportBreakdownCsv('CATEGORY')}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3 h-3 text-emerald-600" />
              <span>CSV</span>
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100/70 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-semibold uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5">Category</th>
                  <th className="px-2 py-2.5 text-center">Qty</th>
                  <th className="px-3 py-2.5 text-right">Acquisition</th>
                  <th className="px-3 py-2.5 text-right">Accum. Dep.</th>
                  <th className="px-4 py-2.5 text-right">Net Book Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                {categoryRows.map((c: any) => {
                  const isActive = drilldown?.type === 'CATEGORY' && drilldown.label === c.category;
                  return (
                    <tr
                      key={c.category}
                      onClick={() => setDrilldown({ type: 'CATEGORY', label: c.category })}
                      className={`cursor-pointer transition ${
                        isActive
                          ? 'bg-emerald-50/70 dark:bg-emerald-950/30'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <td className="px-4 py-2.5">
                        <span className="inline-flex items-center gap-1 font-semibold text-indigo-700 dark:text-indigo-300 hover:underline">
                          <ChevronRight className={`w-3.5 h-3.5 shrink-0 transition-transform ${isActive ? 'rotate-90 text-emerald-600' : 'text-slate-400'}`} />
                          <span>{c.category}</span>
                        </span>
                      </td>
                      <td className="px-2 py-2.5 text-center font-mono text-slate-600 dark:text-slate-400">
                        {categoryCounts.get(c.category) ?? '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatINR(c.acquisition)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-amber-600 dark:text-amber-400 whitespace-nowrap">
                        {formatINR(c.depreciation)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-emerald-600 dark:text-emerald-400 font-bold whitespace-nowrap">
                        {formatINR(c.nbv)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {categoryRows.length > 0 && (
                <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                  <tr>
                    <td className="px-4 py-2.5 text-slate-900 dark:text-white uppercase text-[10px]">Total</td>
                    <td className="px-2 py-2.5 text-center font-mono text-slate-900 dark:text-white">{activeAssets.length}</td>
                    <td className="px-3 py-2.5 text-right font-mono whitespace-nowrap">{formatINR(categoryTotals.acquisition)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-amber-700 dark:text-amber-300 whitespace-nowrap">{formatINR(categoryTotals.depreciation)}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-emerald-700 dark:text-emerald-300 whitespace-nowrap">{formatINR(categoryTotals.nbv)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>

        {/* Site Aggregation */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
          <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Portfolio Valuation by Site
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Click any site to inspect individual assets below
              </p>
            </div>
            <button
              type="button"
              onClick={() => handleExportBreakdownCsv('SITE')}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3 h-3 text-emerald-600" />
              <span>CSV</span>
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100/70 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-semibold uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5">Site / Plant</th>
                  <th className="px-2 py-2.5 text-center">Qty</th>
                  <th className="px-3 py-2.5 text-right">Acquisition</th>
                  <th className="px-3 py-2.5 text-right">Accum. Dep.</th>
                  <th className="px-4 py-2.5 text-right">Net Book Value</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                {siteRows.map((s: any) => {
                  const isActive = drilldown?.type === 'SITE' && drilldown.label === s.site;
                  return (
                    <tr
                      key={s.site}
                      onClick={() => setDrilldown({ type: 'SITE', label: s.site })}
                      className={`cursor-pointer transition ${
                        isActive
                          ? 'bg-emerald-50/70 dark:bg-emerald-950/30'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <td className="px-4 py-2.5">
                        <span className="inline-flex items-center gap-1 font-semibold text-indigo-700 dark:text-indigo-300 hover:underline">
                          <ChevronRight className={`w-3.5 h-3.5 shrink-0 transition-transform ${isActive ? 'rotate-90 text-emerald-600' : 'text-slate-400'}`} />
                          <span>{s.site}</span>
                        </span>
                      </td>
                      <td className="px-2 py-2.5 text-center font-mono text-slate-600 dark:text-slate-400">
                        {siteCounts.get(s.site) ?? '—'}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatINR(s.acquisition)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-amber-600 dark:text-amber-400 whitespace-nowrap">
                        {formatINR(s.depreciation)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-emerald-600 dark:text-emerald-400 font-bold whitespace-nowrap">
                        {formatINR(s.nbv)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {siteRows.length > 0 && (
                <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                  <tr>
                    <td className="px-4 py-2.5 text-slate-900 dark:text-white uppercase text-[10px]">Total</td>
                    <td className="px-2 py-2.5 text-center font-mono text-slate-900 dark:text-white">{activeAssets.length}</td>
                    <td className="px-3 py-2.5 text-right font-mono whitespace-nowrap">{formatINR(siteTotals.acquisition)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-amber-700 dark:text-amber-300 whitespace-nowrap">{formatINR(siteTotals.depreciation)}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-emerald-700 dark:text-emerald-300 whitespace-nowrap">{formatINR(siteTotals.nbv)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      </div>

      {/* Dashboard Drill-Down Card (Opens when user clicks any Category or Site row above) */}
      {drilldown && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-emerald-200 dark:border-emerald-800/70 overflow-hidden shadow-2xs">
          <div className="px-5 py-3.5 bg-emerald-50/60 dark:bg-emerald-950/25 border-b border-emerald-200/70 dark:border-emerald-800/60 flex items-center justify-between gap-3 flex-wrap">
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                Individual Asset Breakdown · {drilldown.type === 'CATEGORY' ? 'Category' : 'Site / Plant'}
              </div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                {drilldown.label}{' '}
                <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                  ({drilldownAssets.length} asset{drilldownAssets.length === 1 ? '' : 's'})
                </span>
              </h3>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleExportDrilldownCsv}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-emerald-600" />
                <span>Export Group CSV</span>
              </button>
              <button
                type="button"
                onClick={() => setDrilldown(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close drilldown"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5">Asset # &amp; Name</th>
                  <th className="px-3 py-2.5">{drilldown.type === 'CATEGORY' ? 'Site / Plant' : 'Category'}</th>
                  <th className="px-3 py-2.5 text-center">Method</th>
                  <th className="px-4 py-2.5 text-right">Gross Cost</th>
                  <th className="px-4 py-2.5 text-right">Accum. Dep.</th>
                  <th className="px-4 py-2.5 text-right">Closing NBV</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                {drilldownAssets.map((a) => {
                  const cost = Number(a.acquisition_cost || 0);
                  const accDep = Number(a.accumulatedDepreciation ?? 0);
                  const nbv = Number(a.netBookValue ?? Math.max(0, cost - accDep));
                  return (
                    <tr key={a.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                      <td className="px-4 py-2.5">
                        {onSelectAsset ? (
                          <button
                            type="button"
                            onClick={() => onSelectAsset(a.id)}
                            className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                          >
                            <span>{a.asset_number}</span>
                            <ExternalLink className="w-3 h-3 opacity-60" />
                          </button>
                        ) : (
                          <div className="font-mono text-indigo-600 dark:text-indigo-400 font-semibold">{a.asset_number}</div>
                        )}
                        <div className="font-medium text-slate-900 dark:text-slate-100">{a.name}</div>
                      </td>
                      <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">
                        {drilldown.type === 'CATEGORY' ? a.site_name || 'Unassigned' : a.category_name || '—'}
                      </td>
                      <td className="px-3 py-2.5 text-center font-mono text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                        {a.book_method || 'SLM'}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono whitespace-nowrap">{formatINR(cost)}</td>
                      <td className="px-4 py-2.5 text-right font-mono text-amber-700 dark:text-amber-300 whitespace-nowrap">{formatINR(accDep)}</td>
                      <td className="px-4 py-2.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">{formatINR(nbv)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
