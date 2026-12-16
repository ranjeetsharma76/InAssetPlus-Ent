import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Eye,
  HelpCircle,
  Printer,
  RefreshCw,
  Scale,
  ShieldAlert,
  X,
  Building2,
} from 'lucide-react';
import {
  Asset,
  Company,
  InAssetAppId,
  User,
} from '../types/inasset.ts';
import { fetchJson, fetchAllPages } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { FinancialBookSelector } from '../components/FinancialBookSelector.tsx';
import { EnterpriseFinanceControlsPanel } from '../components/finance/EnterpriseFinanceControlsPanel.tsx';

interface VerificationDiscrepancyRecord {
  id: number;
  discrepancy_number: string;
  asset_id: number;
  campaign_id: number | null;
  campaign_number?: string | null;
  discrepancy_type: string;
  severity: string;
  description: string;
  expected_value?: string | null;
  found_value?: string | null;
  status: string;
  created_at: string;
}

type ReconciliationState = 'DISCREPANCY' | 'OVERDUE' | 'UNVERIFIED' | 'RECONCILED';
type ReconFilter = 'ALL' | 'DISCREPANCY' | 'UNVERIFIED_OVERDUE' | 'RECONCILED';
type DomainFilter = 'ALL' | 'ITAM' | 'EAM';

interface ReconciliationRow {
  id: number;
  asset_number: string;
  asset_tag: string;
  name: string;
  asset_domain: 'ITAM' | 'EAM';
  category_name: string;
  site_name: string;
  department_name: string;
  assigned_employee_name: string;
  book_method: string;
  acquisition_cost: number;
  accumulated_depreciation: number;
  net_book_value: number;
  verification_status: string;
  reconciliation_state: ReconciliationState;
  last_verified_at: string | null;
  last_verified_condition: string | null;
  open_discrepancies_count: number;
  discrepancy_summary: string;
  discrepancy_details: string;
  nbv_at_risk: number;
  open_discrepancies: VerificationDiscrepancyRecord[];
}

interface FinanceReconciliationViewProps {
  assets: Asset[];
  currentUser: User;
  companies: Company[];
  selectedCompanyId: number | null;
  asOfDate: string;
  onSelectAsset: (assetId: number) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
}

function formatINR(value: number, compact = false): string {
  const num = Number(value) || 0;
  if (compact) {
    const abs = Math.abs(num);
    if (abs >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
    if (abs >= 1e5) return `₹${(num / 1e5).toFixed(2)} L`;
  }
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(num);
}

function formatDiscrepancyType(type: string): string {
  return String(type || 'DISCREPANCY')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export const FinanceReconciliationView: React.FC<FinanceReconciliationViewProps> = ({
  assets,
  currentUser,
  companies,
  selectedCompanyId,
  asOfDate,
  onSelectAsset,
  onOpenApp,
}) => {
  const [discrepancies, setDiscrepancies] = useState<VerificationDiscrepancyRecord[]>([]);
  const [loadingDisc, setLoadingDisc] = useState(false);
  const [discError, setDiscError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<ReconFilter>('ALL');
  const [domainFilter, setDomainFilter] = useState<DomainFilter>('ALL');
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [printDiscrepanciesOnly, setPrintDiscrepanciesOnly] = useState(true);
  const [showPrintToast, setShowPrintToast] = useState(false);

  // Book-scoped GL Posting Batches state
  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [postingBatches, setPostingBatches] = useState<any[]>([]);
  const [loadingBatches, setLoadingBatches] = useState(false);

  const loadDiscrepancies = useCallback(async () => {
    setLoadingDisc(true);
    setDiscError(null);
    try {
      const qs = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
      const data = await fetchAllPages<VerificationDiscrepancyRecord>(`/api/verification/discrepancies${qs}`);
      setDiscrepancies(Array.isArray(data) ? data : []);
    } catch (err: any) {
      setDiscError(err.message || 'Unable to load physical verification discrepancies');
    } finally {
      setLoadingDisc(false);
    }
  }, [selectedCompanyId]);

  const loadPostingBatches = useCallback(async () => {
    setLoadingBatches(true);
    try {
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetchJson<{ batches: any[] }>(`/api/financials/posting-batches${qs}`);
      setPostingBatches(Array.isArray(res?.batches) ? res.batches : []);
    } catch {
      setPostingBatches([]);
    } finally {
      setLoadingBatches(false);
    }
  }, [selectedCompanyId, selectedBookId]);

  useEffect(() => {
    loadDiscrepancies();
  }, [loadDiscrepancies]);

  useEffect(() => {
    loadPostingBatches();
  }, [loadPostingBatches]);

  const activeCompanyName = useMemo(() => {
    if (selectedCompanyId) {
      return companies.find((c) => c.id === selectedCompanyId)?.name || 'Selected Entity';
    }
    return currentUser.company_name || 'All Companies (Consolidated)';
  }, [selectedCompanyId, companies, currentUser.company_name]);

  const openDiscrepanciesByAsset = useMemo(() => {
    const map = new Map<number, VerificationDiscrepancyRecord[]>();
    for (const d of discrepancies) {
      if (String(d.status || '').toUpperCase() === 'RESOLVED') continue;
      const list = map.get(d.asset_id) || [];
      list.push(d);
      map.set(d.asset_id, list);
    }
    return map;
  }, [discrepancies]);

  const allRows = useMemo<ReconciliationRow[]>(() => {
    return assets
      .filter((a) => !a.isDisposedAsOf && a.status !== 'DISPOSED')
      .map((a) => {
        const assetOpenDiscs = openDiscrepanciesByAsset.get(a.id) || [];
        const openCount = Math.max(Number(a.open_discrepancies_count || 0), assetOpenDiscs.length);
        const rawStatus = String(a.verification_status || 'NOT_VERIFIED').toUpperCase();

        let reconciliationState: ReconciliationState = 'UNVERIFIED';
        if (rawStatus === 'DISCREPANCY' || openCount > 0) {
          reconciliationState = 'DISCREPANCY';
        } else if (rawStatus === 'VERIFIED' || rawStatus === 'DUE_SOON') {
          reconciliationState = 'RECONCILED';
        } else if (rawStatus === 'OVERDUE') {
          reconciliationState = 'OVERDUE';
        } else {
          reconciliationState = 'UNVERIFIED';
        }

        const acqCost = Number(a.acquisition_cost || 0);
        const accDep = Number(a.accumulatedDepreciation ?? 0);
        const nbv = Number(a.netBookValue ?? Math.max(0, acqCost - accDep));

        let summary = 'Physically matched to fixed-asset ledger';
        let details = a.last_verified_condition ? `Condition: ${a.last_verified_condition}` : 'No open findings';

        if (reconciliationState === 'DISCREPANCY') {
          if (assetOpenDiscs.length > 0) {
            const first = assetOpenDiscs[0];
            summary = `${formatDiscrepancyType(first.discrepancy_type)}${
              assetOpenDiscs.length > 1 ? ` (+${assetOpenDiscs.length - 1} more)` : ''
            }`;
            const expFound =
              first.expected_value || first.found_value
                ? `Expected: ${first.expected_value || '—'} · Found: ${first.found_value || '—'}`
                : first.description || 'Open physical verification variance';
            details = expFound;
          } else {
            summary = 'Verification Discrepancy Flagged';
            details = `${openCount || 1} unresolved physical audit exception(s)`;
          }
        } else if (reconciliationState === 'OVERDUE') {
          summary = 'Physical Audit Overdue';
          details = a.last_verified_at
            ? `Last verified ${String(a.last_verified_at).slice(0, 10)}`
            : 'Exceeded physical audit window';
        } else if (reconciliationState === 'UNVERIFIED') {
          summary = 'Never Physically Verified';
          details = 'Pending initial physical verification campaign';
        }

        const assetDomain: 'ITAM' | 'EAM' =
          String(a.asset_domain || 'ITAM').toUpperCase() === 'EAM' ? 'EAM' : 'ITAM';

        return {
          id: a.id,
          asset_number: a.asset_number,
          asset_tag: a.asset_tag || a.asset_number,
          name: a.name,
          asset_domain: assetDomain,
          category_name: a.category_name || 'Uncategorized',
          site_name: a.site_name || 'Unassigned Site',
          department_name: a.department_name || 'Unassigned Dept',
          assigned_employee_name: a.assigned_employee_name || 'Unassigned',
          book_method: a.book_method || 'SLM',
          acquisition_cost: acqCost,
          accumulated_depreciation: accDep,
          net_book_value: nbv,
          verification_status: rawStatus,
          reconciliation_state: reconciliationState,
          last_verified_at: a.last_verified_at ? String(a.last_verified_at).slice(0, 10) : null,
          last_verified_condition: a.last_verified_condition || null,
          open_discrepancies_count: openCount,
          discrepancy_summary: summary,
          discrepancy_details: details,
          nbv_at_risk: reconciliationState === 'DISCREPANCY' ? nbv : 0,
          open_discrepancies: assetOpenDiscs,
        };
      });
  }, [assets, openDiscrepanciesByAsset]);

  const domainRows = useMemo(() => {
    if (domainFilter === 'ALL') return allRows;
    return allRows.filter((r) => r.asset_domain === domainFilter);
  }, [allRows, domainFilter]);

  const filteredRows = useMemo(() => {
    if (statusFilter === 'ALL') return domainRows;
    if (statusFilter === 'DISCREPANCY') {
      return domainRows.filter((r) => r.reconciliation_state === 'DISCREPANCY');
    }
    if (statusFilter === 'UNVERIFIED_OVERDUE') {
      return domainRows.filter(
        (r) => r.reconciliation_state === 'OVERDUE' || r.reconciliation_state === 'UNVERIFIED'
      );
    }
    return domainRows.filter((r) => r.reconciliation_state === 'RECONCILED');
  }, [domainRows, statusFilter]);

  // Executive Reconciliation KPIs
  const metrics = useMemo(() => {
    let totalGross = 0;
    let totalNbv = 0;
    let reconciledNbv = 0;
    let reconciledCount = 0;
    let discrepancyNbv = 0;
    let discrepancyCount = 0;
    let totalOpenFindings = 0;
    let unverifiedNbv = 0;
    let unverifiedCount = 0;

    for (const r of domainRows) {
      totalGross += r.acquisition_cost;
      totalNbv += r.net_book_value;
      if (r.reconciliation_state === 'RECONCILED') {
        reconciledNbv += r.net_book_value;
        reconciledCount += 1;
      } else if (r.reconciliation_state === 'DISCREPANCY') {
        discrepancyNbv += r.net_book_value;
        discrepancyCount += 1;
        totalOpenFindings += Math.max(1, r.open_discrepancies_count);
      } else {
        unverifiedNbv += r.net_book_value;
        unverifiedCount += 1;
      }
    }

    const reconciledPct = totalNbv > 0 ? (reconciledNbv / totalNbv) * 100 : 0;
    const riskPct = totalNbv > 0 ? (discrepancyNbv / totalNbv) * 100 : 0;

    return {
      totalCount: domainRows.length,
      totalGross,
      totalNbv,
      reconciledNbv,
      reconciledCount,
      reconciledPct,
      discrepancyNbv,
      discrepancyCount,
      totalOpenFindings,
      riskPct,
      unverifiedNbv,
      unverifiedCount,
    };
  }, [domainRows]);

  // Site-level discrepancy exposure strip
  const siteExposure = useMemo(() => {
    const map = new Map<
      string,
      { site: string; discrepancyCount: number; discrepancyNbv: number; totalAssets: number; totalNbv: number }
    >();
    for (const r of domainRows) {
      const existing = map.get(r.site_name) || {
        site: r.site_name,
        discrepancyCount: 0,
        discrepancyNbv: 0,
        totalAssets: 0,
        totalNbv: 0,
      };
      existing.totalAssets += 1;
      existing.totalNbv += r.net_book_value;
      if (r.reconciliation_state === 'DISCREPANCY') {
        existing.discrepancyCount += 1;
        existing.discrepancyNbv += r.net_book_value;
      }
      map.set(r.site_name, existing);
    }
    return Array.from(map.values())
      .filter((s) => s.discrepancyCount > 0)
      .sort((a, b) => b.discrepancyNbv - a.discrepancyNbv);
  }, [domainRows]);

  const handleExportCsv = () => {
    exportToCsv({
      filename: `InAsset_Book_vs_Physical_Reconciliation_${asOfDate}_${domainFilter}`,
      data: filteredRows,
      columns: [
        { header: 'Asset #', accessor: (r) => r.asset_number },
        { header: 'Domain', accessor: (r) => r.asset_domain },
        { header: 'Asset Name', accessor: (r) => r.name },
        { header: 'Category', accessor: (r) => r.category_name },
        { header: 'Site', accessor: (r) => r.site_name },
        { header: 'Department', accessor: (r) => r.department_name },
        { header: 'Custodian', accessor: (r) => r.assigned_employee_name },
        { header: 'Book Method', accessor: (r) => r.book_method },
        { header: 'Acquisition Cost (INR)', accessor: (r) => r.acquisition_cost },
        { header: 'Accumulated Depreciation (INR)', accessor: (r) => r.accumulated_depreciation },
        { header: 'System Net Book Value (INR)', accessor: (r) => r.net_book_value },
        { header: 'Reconciliation State', accessor: (r) => r.reconciliation_state },
        { header: 'Physical Verification Status', accessor: (r) => r.verification_status },
        { header: 'Open Discrepancies', accessor: (r) => r.open_discrepancies_count },
        { header: 'NBV At Risk (INR)', accessor: (r) => r.nbv_at_risk },
        { header: 'Variance Finding', accessor: (r) => r.discrepancy_summary },
        { header: 'Expected vs Found Details', accessor: (r) => r.discrepancy_details },
        { header: 'Last Verified Date', accessor: (r) => r.last_verified_at || 'Never' },
      ],
    });
  };

  const handlePrint = () => {
    setShowPrintToast(true);
    setTimeout(() => {
      window.print();
    }, 150);
    setTimeout(() => setShowPrintToast(false), 4500);
  };

  const columns = useMemo<ExtendedColumnDefinition<ReconciliationRow>[]>(
    () => [
      {
        id: 'asset_number',
        label: 'Asset #',
        accessor: (r) => r.asset_number,
        sortable: true,
        filterType: 'text',
        cell: (r) => {
          const isDisc = r.reconciliation_state === 'DISCREPANCY';
          return (
            <div className="flex items-center gap-2">
              {isDisc && (
                <span
                  className="w-2 h-2 rounded-full bg-rose-600 shrink-0"
                  title="Physical verification discrepancy"
                />
              )}
              <span
                className={`px-1.5 py-0.5 text-[10px] font-bold rounded ${
                  r.asset_domain === 'ITAM'
                    ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                    : 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                }`}
              >
                {r.asset_domain}
              </span>
              <span
                className={`font-mono text-xs font-semibold ${
                  isDisc
                    ? 'text-rose-700 dark:text-rose-300'
                    : 'text-indigo-600 dark:text-indigo-400'
                }`}
              >
                {r.asset_number}
              </span>
            </div>
          );
        },
      },
      {
        id: 'name',
        label: 'Asset & Site / Custodian',
        accessor: (r) => `${r.name} ${r.site_name} ${r.assigned_employee_name}`,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div>
            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">{r.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {r.site_name} · {r.assigned_employee_name}
            </div>
          </div>
        ),
      },
      {
        id: 'acquisition_cost',
        label: 'Gross Book Cost',
        accessor: (r) => r.acquisition_cost,
        sortable: true,
        align: 'right',
        cell: (r) => (
          <span className="font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
            {formatINR(r.acquisition_cost)}
          </span>
        ),
      },
      {
        id: 'accumulated_depreciation',
        label: 'Accum. Dep.',
        accessor: (r) => r.accumulated_depreciation,
        sortable: true,
        align: 'right',
        defaultVisible: true,
        cell: (r) => (
          <span className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
            {formatINR(r.accumulated_depreciation)}
          </span>
        ),
      },
      {
        id: 'net_book_value',
        label: 'System Net Book Value',
        accessor: (r) => r.net_book_value,
        sortable: true,
        align: 'right',
        cell: (r) => {
          const isDisc = r.reconciliation_state === 'DISCREPANCY';
          return (
            <div className="text-right font-mono tabular-nums">
              <div
                className={`text-xs font-bold ${
                  isDisc
                    ? 'text-rose-700 dark:text-rose-300'
                    : 'text-slate-900 dark:text-slate-100'
                }`}
              >
                {formatINR(r.net_book_value)}
              </div>
              {isDisc && (
                <div className="text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                  NBV At Risk
                </div>
              )}
            </div>
          );
        },
      },
      {
        id: 'reconciliation_state',
        label: 'Physical Verification Status',
        accessor: (r) => r.reconciliation_state,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Discrepancy Flagged', value: 'DISCREPANCY' },
          { label: 'Audit Overdue', value: 'OVERDUE' },
          { label: 'Not Verified', value: 'UNVERIFIED' },
          { label: 'Physically Reconciled', value: 'RECONCILED' },
        ],
        cell: (r) => {
          if (r.reconciliation_state === 'DISCREPANCY') {
            return (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border border-rose-300 dark:border-rose-700 bg-rose-100 dark:bg-rose-950/80 text-rose-800 dark:text-rose-200 text-[11px] font-bold">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span>DISCREPANCY ({Math.max(1, r.open_discrepancies_count)})</span>
              </span>
            );
          }
          if (r.reconciliation_state === 'RECONCILED') {
            return (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-[11px] font-semibold">
                <CheckCircle2 className="w-3 h-3 shrink-0" />
                <span>{r.verification_status === 'DUE_SOON' ? 'Verified (Due Soon)' : 'Reconciled'}</span>
              </span>
            );
          }
          if (r.reconciliation_state === 'OVERDUE') {
            return (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 text-[11px] font-semibold">
                <Clock className="w-3 h-3 shrink-0" />
                <span>Audit Overdue</span>
              </span>
            );
          }
          return (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-semibold">
              <HelpCircle className="w-3 h-3 shrink-0" />
              <span>Not Verified</span>
            </span>
          );
        },
      },
      {
        id: 'discrepancy_summary',
        label: 'Audit Finding / Variance',
        accessor: (r) => `${r.discrepancy_summary} ${r.discrepancy_details}`,
        sortable: true,
        filterType: 'text',
        cell: (r) => {
          const isDisc = r.reconciliation_state === 'DISCREPANCY';
          return (
            <div className="max-w-[280px]">
              <div
                className={`text-xs font-semibold truncate ${
                  isDisc
                    ? 'text-rose-800 dark:text-rose-200'
                    : 'text-slate-700 dark:text-slate-300'
                }`}
              >
                {r.discrepancy_summary}
              </div>
              <div
                className={`text-[11px] truncate ${
                  isDisc
                    ? 'text-rose-700/90 dark:text-rose-300/90'
                    : 'text-slate-400 dark:text-slate-500'
                }`}
                title={r.discrepancy_details}
              >
                {r.discrepancy_details}
              </div>
            </div>
          );
        },
      },
      {
        id: 'last_verified_at',
        label: 'Last Verified',
        accessor: (r) => r.last_verified_at || 'Never',
        sortable: true,
        cell: (r) => (
          <span className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">
            {r.last_verified_at || 'Never'}
          </span>
        ),
      },
      {
        id: 'book_method',
        label: 'Book Method',
        accessor: (r) => r.book_method,
        sortable: true,
        defaultVisible: false,
      },
      {
        id: 'department_name',
        label: 'Department',
        accessor: (r) => r.department_name,
        sortable: true,
        defaultVisible: false,
      },
      {
        id: 'actions',
        label: 'Inspect',
        accessor: (r) => r.id,
        sortable: false,
        align: 'right',
        cell: (r) => (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectAsset(r.id);
            }}
            className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg border transition cursor-pointer ${
              r.reconciliation_state === 'DISCREPANCY'
                ? 'border-rose-300 dark:border-rose-700 bg-white dark:bg-rose-950/60 text-rose-700 dark:text-rose-200 hover:bg-rose-600 hover:text-white'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 hover:text-emerald-700 dark:hover:text-emerald-300'
            }`}
          >
            <Eye className="w-3 h-3" />
            <span>Inspect</span>
          </button>
        ),
      },
    ],
    [onSelectAsset]
  );

  const printableRows = useMemo(() => {
    if (printDiscrepanciesOnly) {
      return domainRows.filter((r) => r.reconciliation_state === 'DISCREPANCY');
    }
    return filteredRows;
  }, [domainRows, filteredRows, printDiscrepanciesOnly]);

  return (
    <div className="space-y-6 pb-8">
      <InAssetPageHeader
        title="Book Value vs. Physical Verification Reconciliation"
        badge={{ label: 'Asset Finance · Audit', tone: 'emerald' }}
        description="Compare capitalized fixed-asset Net Book Value against live physical verification outcomes. Assets with physical discrepancies are highlighted in red for immediate statutory audit review."
        asOfDate={asOfDate}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={loadDiscrepancies}
              disabled={loadingDisc}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingDisc ? 'animate-spin' : ''}`} />
              <span>Sync Audits</span>
            </button>

            <button
              type="button"
              onClick={() => setPrintModalOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Print Audit Pack</span>
            </button>

            <button
              type="button"
              onClick={handleExportCsv}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>

            {onOpenApp && (
              <button
                type="button"
                onClick={() => onOpenApp('operations', 'physical-verification')}
                className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs transition cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Physical Verification Campaigns</span>
              </button>
            )}
          </div>
        }
      />

      {discError && (
        <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between">
          <span>{discError}</span>
          <button
            type="button"
            onClick={loadDiscrepancies}
            className="px-3 py-1 rounded-lg bg-rose-600 text-white font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4 Executive Audit KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* KPI 1: Total Active System Book Value */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              System Book Value (NBV)
            </span>
            <Scale className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatINR(metrics.totalNbv, true)}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>Gross: {formatINR(metrics.totalGross, true)}</span>
            <span>{metrics.totalCount} active assets</span>
          </div>
        </div>

        {/* KPI 2: Physically Reconciled NBV */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Physically Reconciled NBV
            </span>
            <CheckCircle2 className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {formatINR(metrics.reconciledNbv, true)}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>{metrics.reconciledPct.toFixed(1)}% of Book NBV</span>
            <span>{metrics.reconciledCount} verified</span>
          </div>
        </div>

        {/* KPI 3: Discrepancy Book Value at Risk (Crimson Highlight) */}
        <div
          className={`rounded-xl p-4 shadow-2xs border ${
            metrics.discrepancyCount > 0
              ? 'bg-rose-50/90 dark:bg-rose-950/35 border-rose-300 dark:border-rose-800'
              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
          }`}
        >
          <div className="flex items-center justify-between">
            <span
              className={`text-[11px] font-bold uppercase tracking-wider ${
                metrics.discrepancyCount > 0
                  ? 'text-rose-800 dark:text-rose-300'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              Discrepancy NBV at Risk
            </span>
            <ShieldAlert
              className={`w-4 h-4 ${
                metrics.discrepancyCount > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-slate-400'
              }`}
            />
          </div>
          <div
            className={`mt-2 text-2xl font-bold font-mono tabular-nums ${
              metrics.discrepancyCount > 0
                ? 'text-rose-700 dark:text-rose-300'
                : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {formatINR(metrics.discrepancyNbv, true)}
          </div>
          <div
            className={`mt-1.5 flex items-center justify-between text-[11px] font-mono tabular-nums ${
              metrics.discrepancyCount > 0
                ? 'text-rose-700 dark:text-rose-300 font-semibold'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <span>
              {metrics.discrepancyCount} asset(s) · {metrics.totalOpenFindings} finding(s)
            </span>
            <span>{metrics.riskPct.toFixed(1)}% at risk</span>
          </div>
        </div>

        {/* KPI 4: Unverified / Overdue Audit Exposure */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Unverified / Overdue NBV
            </span>
            <Clock className="w-4 h-4 text-amber-500" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
            {formatINR(metrics.unverifiedNbv, true)}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>Pending physical count</span>
            <span>{metrics.unverifiedCount} asset(s)</span>
          </div>
        </div>
      </div>

      {/* Discrepancy Alert & Site-Level Risk Breakdown */}
      {metrics.discrepancyCount > 0 && (
        <div className="rounded-xl border border-rose-200 dark:border-rose-800/80 bg-rose-50/70 dark:bg-rose-950/25 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 mt-0.5 shrink-0" />
              <div className="text-xs text-rose-900 dark:text-rose-200">
                <strong>
                  {metrics.discrepancyCount} Fixed Asset(s) Carrying {formatINR(metrics.discrepancyNbv)} in Net Book Value Have Open Physical Discrepancies.
                </strong>{' '}
                All flagged rows are highlighted in red below. Review location/custodian mismatches or trigger write-off/impairment review prior to Financial Year Close.
              </div>
            </div>
            {statusFilter !== 'DISCREPANCY' && (
              <button
                type="button"
                onClick={() => setStatusFilter('DISCREPANCY')}
                className="px-3 py-1.5 text-[11px] font-bold rounded-lg bg-rose-600 hover:bg-rose-700 text-white shrink-0 cursor-pointer self-start sm:self-center"
              >
                Isolate {metrics.discrepancyCount} Discrepancies
              </button>
            )}
          </div>

          {siteExposure.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 pt-1">
              {siteExposure.slice(0, 4).map((s) => (
                <div
                  key={s.site}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-white/90 dark:bg-slate-900/90 border border-rose-200/80 dark:border-rose-900/70"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-200 truncate">
                      <Building2 className="w-3 h-3 text-rose-500 shrink-0" />
                      <span className="truncate">{s.site}</span>
                    </div>
                    <div className="text-[10px] text-rose-600 dark:text-rose-400 font-semibold">
                      {s.discrepancyCount} of {s.totalAssets} assets flagged
                    </div>
                  </div>
                  <span className="font-mono text-xs font-bold tabular-nums text-rose-700 dark:text-rose-300 shrink-0">
                    {formatINR(s.discrepancyNbv, true)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Filter Controls: Reconciliation Status + Domain */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex-wrap">
          {[
            { id: 'ALL' as ReconFilter, label: `All Active (${metrics.totalCount})`, tone: 'neutral' },
            {
              id: 'DISCREPANCY' as ReconFilter,
              label: `Discrepancies (${metrics.discrepancyCount})`,
              tone: 'danger',
            },
            {
              id: 'UNVERIFIED_OVERDUE' as ReconFilter,
              label: `Overdue / Unverified (${metrics.unverifiedCount})`,
              tone: 'amber',
            },
            {
              id: 'RECONCILED' as ReconFilter,
              label: `Reconciled (${metrics.reconciledCount})`,
              tone: 'emerald',
            },
          ].map((tab) => {
            const active = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  active
                    ? tab.tone === 'danger'
                      ? 'bg-rose-600 text-white shadow-2xs'
                      : 'bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                    : tab.tone === 'danger' && metrics.discrepancyCount > 0
                    ? 'text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          {(['ALL', 'ITAM', 'EAM'] as DomainFilter[]).map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setDomainFilter(d)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                domainFilter === d
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-2xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
              }`}
            >
              {d === 'ALL' ? 'All Domains' : d}
            </button>
          ))}
        </div>
      </div>

      {/* Main Reconciliation Ledger Grid with Red Discrepancy Row Highlighting */}
      <InAssetDataGrid
        moduleKey="finance_book_physical_reconciliation_v1"
        data={filteredRows}
        columns={columns}
        keyField="id"
        defaultSortField="nbv_at_risk"
        defaultSortDirection="desc"
        userId={currentUser.id}
        loading={loadingDisc}
        onRowClick={(row) => onSelectAsset(row.id)}
        onExportCsv={handleExportCsv}
        getRowClassName={(row) =>
          row.reconciliation_state === 'DISCREPANCY'
            ? 'bg-rose-50/90 dark:bg-rose-950/35 hover:bg-rose-100/80 dark:hover:bg-rose-950/55 border-l-2 border-l-rose-500'
            : ''
        }
        searchPlaceholder="Search by asset #, name, site, custodian, verification status, or variance finding..."
        emptyMessage="No active assets match the selected reconciliation filter."
      />

      {/* Book-Scoped GL Posting Batches Reconciliation Card */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
        <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
              GL Posting Batches by Financial Book
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Double-entry depreciation batches generated per financial book close with Dr/Cr balance verification
            </p>
          </div>
          <FinancialBookSelector
            companyId={selectedCompanyId}
            selectedBookId={selectedBookId}
            onChange={(id) => setSelectedBookId(id)}
            includeAllOption
            allOptionLabel="All Financial Books"
            compact
          />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-100/70 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 font-semibold uppercase text-[10px]">
              <tr>
                <th className="px-4 py-2.5">Batch #</th>
                <th className="px-3 py-2.5">Financial Book</th>
                <th className="px-3 py-2.5">Fiscal Year</th>
                <th className="px-3 py-2.5 text-center">Status</th>
                <th className="px-3 py-2.5 text-right">Lines</th>
                <th className="px-3 py-2.5 text-right">Total Debit</th>
                <th className="px-3 py-2.5 text-right">Total Credit</th>
                <th className="px-4 py-2.5 text-center">Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
              {loadingBatches ? (
                <tr>
                  <td colSpan={8} className="px-4 py-6 text-center text-slate-400">
                    Loading GL posting batches...
                  </td>
                </tr>
              ) : postingBatches.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-6 text-center text-slate-400">
                    No GL posting batches recorded for the selected financial book. Approve a Financial Year Close to generate balanced GL batches.
                  </td>
                </tr>
              ) : (
                postingBatches.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                    <td className="px-4 py-2.5 font-mono font-bold text-indigo-700 dark:text-indigo-300">
                      {b.batch_number}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className="px-1.5 py-0.5 rounded font-mono text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                        {b.book_code || `BOOK-${b.financial_book_id}`}
                      </span>
                      <span className="ml-1.5 text-[11px] text-slate-500 dark:text-slate-400">{b.book_name || ''}</span>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-700 dark:text-slate-300">
                      FY {b.fiscal_year}
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          b.status === 'RECORDED'
                            ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                            : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {b.status}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-slate-600 dark:text-slate-400">
                      {b.line_count}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                      {formatINR(b.total_debit)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                      {formatINR(b.total_credit)}
                    </td>
                    <td className="px-4 py-2.5 text-center">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          b.is_balanced
                            ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
                            : 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                        }`}
                      >
                        {b.is_balanced ? 'Dr = Cr ✓' : 'Variance'}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Wave 6B Enterprise Financial Schedules, Opening Balances, IT Act WDV Ledger & CWIP */}
      <EnterpriseFinanceControlsPanel
        companyId={selectedCompanyId || companies[0]?.id || 1}
        financialBookId={selectedBookId}
        asOfDate={asOfDate}
      />

      {/* Printable Reconciliation Audit Pack Modal */}
      {printModalOpen && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4 print:static print:bg-white print:p-0 print:block"
          onClick={() => setPrintModalOpen(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden print:max-w-none print:max-h-none print:shadow-none print:border-0 print:rounded-none"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Control Bar (hidden on print) */}
            <div className="px-6 py-4 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0 print:hidden">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-xs">
                  <Scale className="w-4.5 h-4.5" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                    Print Book vs. Physical Reconciliation Report
                  </h2>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Formatted for A4 statutory audit sign-off &amp; PDF export
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer mr-2">
                  <input
                    type="checkbox"
                    checked={printDiscrepanciesOnly}
                    onChange={(e) => setPrintDiscrepanciesOnly(e.target.checked)}
                    className="rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                  />
                  <span>Discrepancies Only ({metrics.discrepancyCount})</span>
                </label>
                <button
                  type="button"
                  onClick={handlePrint}
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print / Save PDF</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPrintModalOpen(false)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer"
                  aria-label="Close print preview"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {showPrintToast && (
              <div className="px-6 py-2 bg-emerald-50 dark:bg-emerald-950/50 border-b border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2 print:hidden">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>Print dialog triggered — choose &ldquo;Save as PDF&rdquo; or your office printer.</span>
              </div>
            )}

            {/* Printable A4 Sheet */}
            <div className="overflow-y-auto flex-1 p-6 sm:p-8 bg-white text-slate-900 reconciliation-print-report">
              <div className="border-b-2 border-slate-900 pb-4 mb-5 flex items-start justify-between gap-4">
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-widest text-emerald-700">
                    AssetPlus Finance · Statutory Fixed-Asset Audit Pack
                  </div>
                  <h1 className="text-xl font-bold text-slate-900 mt-0.5">
                    Book Value vs. Physical Verification Reconciliation
                  </h1>
                  <div className="text-xs text-slate-600 mt-1">
                    Entity: <strong>{activeCompanyName}</strong> · Valuation As Of:{' '}
                    <strong className="font-mono">{asOfDate}</strong> · Domain:{' '}
                    <strong>{domainFilter === 'ALL' ? 'ITAM + EAM' : domainFilter}</strong>
                  </div>
                </div>
                <div className="text-right text-[11px] text-slate-500">
                  <div>Prepared By: {currentUser.display_name || currentUser.username}</div>
                  <div>Printed: {new Date().toLocaleDateString('en-IN')}</div>
                </div>
              </div>

              {/* Summary Metrics */}
              <div className="grid grid-cols-4 gap-3 mb-6">
                <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Total Book NBV</div>
                  <div className="text-base font-bold font-mono tabular-nums mt-0.5">
                    {formatINR(metrics.totalNbv, true)}
                  </div>
                  <div className="text-[10px] text-slate-500">{metrics.totalCount} active assets</div>
                </div>
                <div className="p-3 rounded-lg border border-emerald-200 bg-emerald-50">
                  <div className="text-[10px] font-bold uppercase text-emerald-700">Reconciled NBV</div>
                  <div className="text-base font-bold font-mono tabular-nums text-emerald-800 mt-0.5">
                    {formatINR(metrics.reconciledNbv, true)}
                  </div>
                  <div className="text-[10px] text-emerald-700">{metrics.reconciledPct.toFixed(1)}% matched</div>
                </div>
                <div className="p-3 rounded-lg border border-rose-300 bg-rose-50">
                  <div className="text-[10px] font-bold uppercase text-rose-700">Discrepancy NBV</div>
                  <div className="text-base font-bold font-mono tabular-nums text-rose-700 mt-0.5">
                    {formatINR(metrics.discrepancyNbv, true)}
                  </div>
                  <div className="text-[10px] text-rose-700">
                    {metrics.discrepancyCount} assets · {metrics.totalOpenFindings} findings
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-amber-200 bg-amber-50">
                  <div className="text-[10px] font-bold uppercase text-amber-800">Unverified NBV</div>
                  <div className="text-base font-bold font-mono tabular-nums text-amber-800 mt-0.5">
                    {formatINR(metrics.unverifiedNbv, true)}
                  </div>
                  <div className="text-[10px] text-amber-800">{metrics.unverifiedCount} pending count</div>
                </div>
              </div>

              {/* Detail Table */}
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 mb-2">
                {printDiscrepanciesOnly
                  ? `Flagged Physical Discrepancy Schedule (${printableRows.length} Assets)`
                  : `Reconciliation Schedule (${printableRows.length} Assets)`}
              </h3>

              <table className="w-full text-[11px] border-collapse border border-slate-200">
                <thead>
                  <tr className="bg-slate-100 text-slate-700">
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Asset #</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Asset &amp; Site</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-right">Gross Cost</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-right">System NBV</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Status</th>
                    <th className="border border-slate-200 px-2 py-1.5 text-left">Audit Finding</th>
                  </tr>
                </thead>
                <tbody>
                  {printableRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="border border-slate-200 px-3 py-4 text-center text-slate-500">
                        No assets to list in this section.
                      </td>
                    </tr>
                  ) : (
                    printableRows.map((r) => {
                      const isDisc = r.reconciliation_state === 'DISCREPANCY';
                      return (
                        <tr key={r.id} className={isDisc ? 'bg-rose-50' : ''}>
                          <td className="border border-slate-200 px-2 py-1.5 font-mono font-semibold">
                            {r.asset_number}
                          </td>
                          <td className="border border-slate-200 px-2 py-1.5">
                            <div className="font-semibold">{r.name}</div>
                            <div className="text-[10px] text-slate-500">
                              {r.site_name} · {r.assigned_employee_name}
                            </div>
                          </td>
                          <td className="border border-slate-200 px-2 py-1.5 text-right font-mono tabular-nums">
                            {formatINR(r.acquisition_cost)}
                          </td>
                          <td
                            className={`border border-slate-200 px-2 py-1.5 text-right font-mono font-bold tabular-nums ${
                              isDisc ? 'text-rose-700' : ''
                            }`}
                          >
                            {formatINR(r.net_book_value)}
                          </td>
                          <td
                            className={`border border-slate-200 px-2 py-1.5 font-bold ${
                              isDisc ? 'text-rose-700' : 'text-slate-700'
                            }`}
                          >
                            {r.reconciliation_state}
                          </td>
                          <td className="border border-slate-200 px-2 py-1.5">
                            <div className={isDisc ? 'font-semibold text-rose-800' : ''}>
                              {r.discrepancy_summary}
                            </div>
                            <div className="text-[10px] text-slate-500">{r.discrepancy_details}</div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {/* Sign-Off Footer */}
              <div className="grid grid-cols-3 gap-6 mt-10 pt-6 border-t border-slate-300 text-[11px] text-slate-600">
                <div>
                  <div className="h-8 border-b border-slate-400 mb-1" />
                  <div className="font-semibold text-slate-800">Prepared By (Fixed-Asset Accountant)</div>
                  <div>Date: __________________</div>
                </div>
                <div>
                  <div className="h-8 border-b border-slate-400 mb-1" />
                  <div className="font-semibold text-slate-800">Verified By (Physical Audit Lead)</div>
                  <div>Date: __________________</div>
                </div>
                <div>
                  <div className="h-8 border-b border-slate-400 mb-1" />
                  <div className="font-semibold text-slate-800">Approved By (Financial Controller)</div>
                  <div>Date: __________________</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
