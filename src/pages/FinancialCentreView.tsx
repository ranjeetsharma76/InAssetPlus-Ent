import React, { useState, useEffect, useMemo } from 'react';
import {
  Asset,
  AssetCategory,
  Company,
  Department,
  Site,
  User,
} from '../types/inasset.ts';
import {
  Calculator,
  Search,
  CheckCircle2,
  Layers,
  ArrowRight,
  Clock,
  LineChart as LineChartIcon,
  Award,
  Download,
  Printer,
  Building2,
  MapPin,
  Tag,
  Table2,
  AlertCircle,
  ChevronRight,
  ExternalLink,
} from 'lucide-react';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { FinancialBookSelector } from '../components/FinancialBookSelector.tsx';
import { FinancialBook } from '../types/inasset.ts';
import { StatutoryRuleTrigger } from '../components/help/StatutoryRuleTrigger.tsx';
import {
  ResponsiveContainer,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ReferenceLine,
  Area,
  ComposedChart,
} from 'recharts';

interface FinancialCentreViewProps {
  assets: Asset[];
  currentUser: User | null;
  companies?: Company[];
  sites?: Site[];
  categories?: AssetCategory[];
  departments?: Department[];
  selectedCompanyId?: number | null;
  onSelectAsset: (assetId: number) => void;
  asOfDate: string;
}

type ScheduleViewMode = 'rollup' | 'modeling';
type RollupDimension = 'CATEGORY' | 'SITE' | 'COMPANY' | 'DEPARTMENT' | 'ASSET';

interface RollupRow {
  key: string;
  label: string;
  sublabel?: string;
  assetCount: number;
  grossCost: number;
  depreciableCost: number;
  residualValue: number;
  accumulatedDepreciation: number;
  netBookValue: number;
  annualizedRunRate: number;
  depreciatedPct: number;
  slmCount: number;
  wdvCount: number;
  assets: Asset[];
}

export const FinancialCentreView: React.FC<FinancialCentreViewProps> = ({
  assets,
  currentUser,
  companies = [],
  selectedCompanyId = null,
  onSelectAsset,
  asOfDate,
}) => {
  const [viewMode, setViewMode] = useState<ScheduleViewMode>('rollup');
  const [rollupBy, setRollupBy] = useState<RollupDimension>('CATEGORY');
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);

  // Compact Book-Policy Toggles (kept inline in table header; company scope comes from top bar)
  const [methodFilter, setMethodFilter] = useState<'ALL' | 'SLM' | 'WDV'>('ALL');
  const [includeDisposed, setIncludeDisposed] = useState<boolean>(false);

  // Asset Curve Modeling state
  const [selectedAssetId, setSelectedAssetId] = useState<number>(assets[0]?.id || 1);
  const [searchTerm, setSearchTerm] = useState('');
  const [activeAssetData, setActiveAssetData] = useState<any>(null);
  const [calcError, setCalcError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [switchReason, setSwitchReason] = useState('');
  const [isSwitching, setIsSwitching] = useState(false);
  const [statusFeedback, setStatusFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Chart configuration state
  const [curveScope, setCurveScope] = useState<'FULL' | 'REMAINING'>('FULL');
  const [showSlmComparison, setShowSlmComparison] = useState(true);
  const [quickFilterHighValue, setQuickFilterHighValue] = useState(false);

  // Multi-book selection state
  const [selectedBookId, setSelectedBookId] = useState<number | null>(null);
  const [selectedBook, setSelectedBook] = useState<FinancialBook | null>(null);

  const companyNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const c of companies) {
      map.set(c.id, `${c.code} — ${c.name}`);
    }
    return map;
  }, [companies]);

  // Format Indian Currency
  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  const formatShortINR = (val: number) => {
    const num = Number(val) || 0;
    const abs = Math.abs(num);
    if (abs >= 10000000) return `₹${(num / 10000000).toFixed(2)} Cr`;
    if (abs >= 100000) return `₹${(num / 100000).toFixed(2)} L`;
    if (abs >= 1000) return `₹${(num / 1000).toFixed(0)}k`;
    return `₹${Math.round(num)}`;
  };

  // Assets scoped by global top-bar Company + compact Book Method / Disposed toggles
  const scopedAssets = useMemo(() => {
    return assets.filter((a) => {
      if (!includeDisposed && (a.isDisposedAsOf || a.status === 'DISPOSED')) return false;
      if (selectedCompanyId && Number(a.company_id) !== Number(selectedCompanyId)) return false;
      if (methodFilter !== 'ALL' && (a.book_method || 'SLM') !== methodFilter) return false;
      return true;
    });
  }, [assets, includeDisposed, selectedCompanyId, methodFilter]);

  const estimateAnnualRunRate = (a: Asset): number => {
    const cost = Number(a.acquisition_cost || 0);
    const nbv = Number(a.netBookValue ?? cost);
    const residual = Number(a.residual_value ?? Math.round(cost * 0.05));
    if (nbv <= residual) return 0;
    const method = a.book_method || 'SLM';
    if (method === 'WDV') {
      const rate = Number(a.book_wdv_rate || 0.4);
      return Math.min(Math.max(0, nbv - residual), Math.round(nbv * rate));
    }
    const lifeYears = Math.max(1, Number(a.useful_life_months || 60) / 12);
    return Math.min(Math.max(0, nbv - residual), Math.round(Math.max(0, cost - residual) / lifeYears));
  };

  // Portfolio Grand Totals for current scope
  const portfolioTotals = useMemo(() => {
    let grossCost = 0;
    let depreciableCost = 0;
    let residualValue = 0;
    let accumulatedDepreciation = 0;
    let netBookValue = 0;
    let annualizedRunRate = 0;
    let slmCount = 0;
    let wdvCount = 0;

    for (const a of scopedAssets) {
      const cost = Number(a.acquisition_cost || 0);
      const residual = Number(a.residual_value ?? Math.round(cost * 0.05));
      const depBase = Math.max(0, cost - residual);
      const accDep = Number(a.accumulatedDepreciation ?? 0);
      const nbv = Number(a.netBookValue ?? Math.max(0, cost - accDep));
      grossCost += cost;
      depreciableCost += depBase;
      residualValue += residual;
      accumulatedDepreciation += accDep;
      netBookValue += nbv;
      annualizedRunRate += estimateAnnualRunRate(a);
      if ((a.book_method || 'SLM') === 'WDV') wdvCount += 1;
      else slmCount += 1;
    }

    return {
      assetCount: scopedAssets.length,
      grossCost,
      depreciableCost,
      residualValue,
      accumulatedDepreciation,
      netBookValue,
      annualizedRunRate,
      depreciatedPct: grossCost > 0 ? (accumulatedDepreciation / grossCost) * 100 : 0,
      slmCount,
      wdvCount,
    };
  }, [scopedAssets]);

  // Multi-Dimensional Rollup Table (Category / Site / Company / Department) with nested asset arrays
  const rollupRows = useMemo<RollupRow[]>(() => {
    if (rollupBy === 'ASSET') return [];
    const map = new Map<string, RollupRow>();

    for (const a of scopedAssets) {
      let key = '';
      let label = '';
      let sublabel = '';

      if (rollupBy === 'CATEGORY') {
        key = String(a.category_id || 'uncat');
        label = a.category_name || 'Uncategorized';
        sublabel = a.asset_domain === 'EAM' ? 'EAM · Plant & Facility' : 'ITAM · IT Hardware';
      } else if (rollupBy === 'SITE') {
        key = String(a.site_id || 'unassigned');
        label = a.site_name || 'Unassigned Site';
        sublabel = companyNameMap.get(Number(a.company_id)) || a.company_name || 'Operating Entity';
      } else if (rollupBy === 'COMPANY') {
        key = String(a.company_id || 'default');
        label = companyNameMap.get(Number(a.company_id)) || a.company_name || `Company #${a.company_id}`;
        sublabel = 'Legal Entity (Companies Act Sch II)';
      } else {
        key = String(a.department_id || 'unassigned');
        label = a.department_name || 'Unassigned Department';
        sublabel = a.site_name || 'All Sites';
      }

      const cost = Number(a.acquisition_cost || 0);
      const residual = Number(a.residual_value ?? Math.round(cost * 0.05));
      const depBase = Math.max(0, cost - residual);
      const accDep = Number(a.accumulatedDepreciation ?? 0);
      const nbv = Number(a.netBookValue ?? Math.max(0, cost - accDep));
      const annualCharge = estimateAnnualRunRate(a);
      const isWdv = (a.book_method || 'SLM') === 'WDV';

      const existing = map.get(key) || {
        key,
        label,
        sublabel,
        assetCount: 0,
        grossCost: 0,
        depreciableCost: 0,
        residualValue: 0,
        accumulatedDepreciation: 0,
        netBookValue: 0,
        annualizedRunRate: 0,
        depreciatedPct: 0,
        slmCount: 0,
        wdvCount: 0,
        assets: [],
      };

      existing.assetCount += 1;
      existing.grossCost += cost;
      existing.depreciableCost += depBase;
      existing.residualValue += residual;
      existing.accumulatedDepreciation += accDep;
      existing.netBookValue += nbv;
      existing.annualizedRunRate += annualCharge;
      if (isWdv) existing.wdvCount += 1;
      else existing.slmCount += 1;
      existing.depreciatedPct = existing.grossCost > 0 ? (existing.accumulatedDepreciation / existing.grossCost) * 100 : 0;
      existing.assets.push(a);

      map.set(key, existing);
    }

    return Array.from(map.values()).sort((a, b) => b.grossCost - a.grossCost);
  }, [scopedAssets, rollupBy, companyNameMap]);

  // Keep selectedGroupKey aligned when dimension or scope changes
  useEffect(() => {
    if (rollupBy === 'ASSET' || rollupRows.length === 0) {
      setSelectedGroupKey(null);
      return;
    }
    setSelectedGroupKey((prev) =>
      prev && rollupRows.some((r) => r.key === prev) ? prev : rollupRows[0].key
    );
  }, [rollupBy, rollupRows]);

  const selectedGroup = useMemo(
    () => rollupRows.find((r) => r.key === selectedGroupKey) || rollupRows[0] || null,
    [rollupRows, selectedGroupKey]
  );

  // Keep selectedAssetId valid when filters change
  useEffect(() => {
    if (scopedAssets.length > 0 && !scopedAssets.some((a) => a.id === selectedAssetId)) {
      setSelectedAssetId(scopedAssets[0].id);
    }
  }, [scopedAssets, selectedAssetId]);

  const loadAssetCalculation = async (assetId: number) => {
    try {
      setLoading(true);
      setCalcError(null);
      const bookParam = selectedBookId ? `&financial_book_id=${selectedBookId}` : '';
      const data = await fetchJson<any>(`/api/financials/asset/${assetId}/calculation?as_of_date=${asOfDate}${bookParam}`);
      setActiveAssetData(data);
    } catch (err: any) {
      setActiveAssetData(null);
      setCalcError(err.message || 'Financial profile not available for this asset in the selected book.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (viewMode === 'modeling' && selectedAssetId) {
      loadAssetCalculation(selectedAssetId);
    }
  }, [selectedAssetId, asOfDate, viewMode, selectedBookId]);

  const handleSetBookMethod = async (targetMethod: 'SLM' | 'WDV') => {
    if (!switchReason.trim()) {
      setStatusFeedback({
        type: 'error',
        message: 'Please enter a management justification / change reason below before switching book method (FR-G-004).',
      });
      return;
    }

    try {
      setIsSwitching(true);
      setStatusFeedback(null);
      await fetchJson(`/api/financials/asset/${selectedAssetId}/profile`, {
        method: 'PUT',
        body: JSON.stringify({
          financial_book_id: selectedBookId ?? undefined,
          book_method: targetMethod,
          change_reason: switchReason,
        }),
      });

      setStatusFeedback({
        type: 'success',
        message: `Updated official book method to ${targetMethod}${selectedBook ? ` (${selectedBook.book_code})` : ''}. A new auditable profile revision has been recorded.`,
      });
      setSwitchReason('');
      await loadAssetCalculation(selectedAssetId);
    } catch (err: any) {
      setStatusFeedback({
        type: 'error',
        message: `Failed to update book method: ${err.message}`,
      });
    } finally {
      setIsSwitching(false);
    }
  };

  // High-value assets: cost >= 100,000 INR within active scope
  const highValueAssets = useMemo(() => {
    return scopedAssets
      .filter((a) => Number(a.acquisition_cost) >= 100000)
      .sort((a, b) => Number(b.acquisition_cost) - Number(a.acquisition_cost));
  }, [scopedAssets]);

  const filteredList = useMemo(() => {
    return scopedAssets.filter((a) => {
      if (quickFilterHighValue && Number(a.acquisition_cost) < 100000) {
        return false;
      }
      if (!searchTerm) return true;
      const s = searchTerm.toLowerCase();
      return (
        a.asset_number.toLowerCase().includes(s) ||
        a.name.toLowerCase().includes(s) ||
        (a.serial_number && a.serial_number.toLowerCase().includes(s)) ||
        (a.site_name && a.site_name.toLowerCase().includes(s)) ||
        (a.category_name && a.category_name.toLowerCase().includes(s)) ||
        (a.assigned_employee_name && a.assigned_employee_name.toLowerCase().includes(s))
      );
    });
  }, [scopedAssets, searchTerm, quickFilterHighValue]);

  const selectedAsset = scopedAssets.find((a) => a.id === selectedAssetId) || scopedAssets[0] || assets[0];
  const profile = activeAssetData?.activeProfile;
  const slm = activeAssetData?.slmComparison;
  const wdv = activeAssetData?.wdvComparison;
  const activeMethod: 'SLM' | 'WDV' = profile?.book_method === 'WDV' ? 'WDV' : 'SLM';
  const activeCalc = activeAssetData?.calculation || (activeMethod === 'WDV' ? wdv : slm);

  // Build Recharts data series for the depreciation curve
  const chartData = useMemo(() => {
    if (!wdv?.monthlySchedule || wdv.monthlySchedule.length === 0) return [];

    const slmMap = new Map<number, number>(
      (slm?.monthlySchedule || []).map((p: any) => [Number(p.periodIndex), Number(p.closingNbv)])
    );
    const slmChargeMap = new Map<number, number>(
      (slm?.monthlySchedule || []).map((p: any) => [Number(p.periodIndex), Number(p.charge)])
    );
    const asOfTimestamp = new Date(asOfDate).getTime();

    const allPoints = wdv.monthlySchedule.map((p: any) => {
      const periodStartTime = new Date(p.periodStart).getTime();
      const isPastOrCurrent = periodStartTime <= asOfTimestamp;
      const slmNbv = slmMap.get(p.periodIndex) ?? Number(p.closingNbv);

      return {
        periodIndex: p.periodIndex,
        periodLabel: p.periodLabel,
        periodStart: p.periodStart,
        wdvNbv: Math.round(Number(p.closingNbv)),
        wdvCharge: Math.round(Number(p.charge)),
        slmNbv: Math.round(Number(slmNbv)),
        slmCharge: Math.round(Number(slmChargeMap.get(p.periodIndex) ?? 0)),
        residualFloor: Math.round(Number(profile?.residual_value || 0)),
        isPastOrCurrent,
      };
    });

    if (curveScope === 'REMAINING') {
      const remainingPoints = allPoints.filter((pt: any) => !pt.isPastOrCurrent);
      const currentPoint = allPoints.filter((pt: any) => pt.isPastOrCurrent).slice(-1)[0];
      return currentPoint ? [currentPoint, ...remainingPoints] : remainingPoints;
    }

    return allPoints;
  }, [wdv, slm, profile, asOfDate, curveScope]);

  const currentValuationPoint = useMemo(() => {
    if (!chartData || chartData.length === 0) return null;
    const pastPoints = chartData.filter((p: any) => p.isPastOrCurrent);
    return pastPoints.length > 0 ? pastPoints[pastPoints.length - 1] : chartData[0];
  }, [chartData]);

  // Exports
  const exportAssetRows = (rows: Asset[], filename: string) => {
    exportToCsv({
      filename,
      data: rows,
      columns: [
        { header: 'Asset #', accessor: (a) => a.asset_number },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Company', accessor: (a) => companyNameMap.get(Number(a.company_id)) || a.company_name || '' },
        { header: 'Site / Plant', accessor: (a) => a.site_name || 'Unassigned' },
        { header: 'Department', accessor: (a) => a.department_name || 'Unassigned' },
        { header: 'Asset Category', accessor: (a) => a.category_name || 'Uncategorized' },
        { header: 'Domain', accessor: (a) => a.asset_domain || 'ITAM' },
        { header: 'Status', accessor: (a) => a.status },
        { header: 'Acquisition Date', accessor: (a) => a.acquisition_date || '' },
        { header: 'Book Method', accessor: (a) => a.book_method || 'SLM' },
        { header: 'Useful Life (Months)', accessor: (a) => a.useful_life_months || 60 },
        { header: 'Gross Acquisition Cost (INR)', accessor: (a) => Math.round(Number(a.acquisition_cost || 0)) },
        { header: 'Residual Value (INR)', accessor: (a) => Math.round(Number(a.residual_value ?? Number(a.acquisition_cost || 0) * 0.05)) },
        { header: 'Accumulated Depreciation (INR)', accessor: (a) => Math.round(Number(a.accumulatedDepreciation ?? 0)) },
        { header: 'Net Book Value (INR)', accessor: (a) => Math.round(Number(a.netBookValue ?? a.acquisition_cost ?? 0)) },
        { header: 'Est. Annual Charge (INR)', accessor: (a) => estimateAnnualRunRate(a) },
      ],
    });
  };

  const handleExportCurrentSchedule = () => {
    if (rollupBy === 'ASSET') {
      exportAssetRows(scopedAssets, `InAsset_Schedule_II_Asset_Ledger_${asOfDate}`);
      return;
    }

    const dimensionHeader =
      rollupBy === 'CATEGORY'
        ? 'Asset Category (Schedule II Class)'
        : rollupBy === 'SITE'
        ? 'Site / Plant Location'
        : rollupBy === 'COMPANY'
        ? 'Legal Entity / Company'
        : 'Department / Cost Center';

    const rowsWithTotal: RollupRow[] = [
      ...rollupRows,
      {
        key: 'TOTAL',
        label: 'GRAND TOTAL',
        sublabel: `As of ${asOfDate}`,
        assetCount: portfolioTotals.assetCount,
        grossCost: portfolioTotals.grossCost,
        depreciableCost: portfolioTotals.depreciableCost,
        residualValue: portfolioTotals.residualValue,
        accumulatedDepreciation: portfolioTotals.accumulatedDepreciation,
        netBookValue: portfolioTotals.netBookValue,
        annualizedRunRate: portfolioTotals.annualizedRunRate,
        depreciatedPct: portfolioTotals.depreciatedPct,
        slmCount: portfolioTotals.slmCount,
        wdvCount: portfolioTotals.wdvCount,
        assets: [],
      },
    ];

    exportToCsv({
      filename: `InAsset_Book_Schedule_By_${rollupBy}_${asOfDate}`,
      data: rowsWithTotal,
      columns: [
        { header: dimensionHeader, accessor: (r) => r.label },
        { header: 'Context / Group', accessor: (r) => r.sublabel || '' },
        { header: 'Asset Count', accessor: (r) => r.assetCount },
        { header: 'SLM Assets', accessor: (r) => r.slmCount },
        { header: 'WDV Assets', accessor: (r) => r.wdvCount },
        { header: 'Gross Block / Acquisition Cost (INR)', accessor: (r) => Math.round(r.grossCost) },
        { header: 'Residual Value Floor (INR)', accessor: (r) => Math.round(r.residualValue) },
        { header: 'Depreciable Base (INR)', accessor: (r) => Math.round(r.depreciableCost) },
        { header: 'Accumulated Depreciation (INR)', accessor: (r) => Math.round(r.accumulatedDepreciation) },
        { header: 'Net Book Value - NBV (INR)', accessor: (r) => Math.round(r.netBookValue) },
        { header: '% Depreciated', accessor: (r) => `${r.depreciatedPct.toFixed(1)}%` },
        { header: 'Est. Annual Dep. Run-Rate (INR)', accessor: (r) => Math.round(r.annualizedRunRate) },
      ],
    });
  };

  const handleExportFullAssetAudit = () => {
    exportAssetRows(scopedAssets, `InAsset_Schedule_II_Asset_Ledger_${asOfDate}`);
  };

  const handleExportSelectedGroupCsv = () => {
    if (!selectedGroup) return;
    exportAssetRows(
      selectedGroup.assets,
      `InAsset_Book_Schedule_${rollupBy}_${selectedGroup.label}_${asOfDate}`
    );
  };

  const handleExportMonthlyCurveCsv = () => {
    if (!selectedAsset || chartData.length === 0) return;
    exportToCsv({
      filename: `InAsset_Monthly_Schedule_${selectedAsset.asset_number}_${asOfDate}`,
      data: chartData,
      columns: [
        { header: 'Month #', accessor: (p: any) => p.periodIndex },
        { header: 'Period', accessor: (p: any) => p.periodLabel },
        { header: 'Period Start', accessor: (p: any) => p.periodStart },
        { header: 'SLM Monthly Charge (INR)', accessor: (p: any) => p.slmCharge },
        { header: 'SLM Closing NBV (INR)', accessor: (p: any) => p.slmNbv },
        { header: 'WDV Monthly Charge (INR)', accessor: (p: any) => p.wdvCharge },
        { header: 'WDV Closing NBV (INR)', accessor: (p: any) => p.wdvNbv },
        { header: 'Residual Floor (INR)', accessor: (p: any) => p.residualFloor },
      ],
    });
  };

  return (
    <div className="space-y-5">
      {/* Compact Mode Switcher & Export Bar (No redundant scope filter row) */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 sm:self-start lg:self-auto">
          <button
            type="button"
            aria-pressed={viewMode === 'rollup'}
            onClick={() => setViewMode('rollup')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-left text-xs font-semibold transition cursor-pointer ${
              viewMode === 'rollup'
                ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <Table2 className="w-3.5 h-3.5 shrink-0" />
            <span>Statutory Schedule &amp; Rollups</span>
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'modeling'}
            onClick={() => setViewMode('modeling')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-left text-xs font-semibold transition cursor-pointer ${
              viewMode === 'modeling'
                ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            <LineChartIcon className="w-3.5 h-3.5 shrink-0" />
            <span>Asset Curve &amp; SLM/WDV Modeling</span>
          </button>
        </div>

        <div className="flex min-w-0 items-center gap-2 flex-wrap">
          <StatutoryRuleTrigger
            category="COMPANIES_ACT"
            label="Finance Rule Book"
            ruleBookRef="CA 2013 Sch II · Ind AS 16"
            pageTitleHint="Financial Centre — Schedule II SLM / WDV & Residual Rules"
          />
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

          {viewMode === 'rollup' ? (
            <>
              <button
                type="button"
                onClick={handleExportCurrentSchedule}
                title="Export the currently selected grouped Schedule II table (by Category, Site, Company, Department or Asset) as CSV"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs transition cursor-pointer whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export {rollupBy === 'ASSET' ? 'Asset Ledger' : `By ${rollupBy.charAt(0) + rollupBy.slice(1).toLowerCase()}`} CSV</span>
              </button>
              <button
                type="button"
                title="Export the full active book depreciation schedule in formatted Excel (.xlsx) for the selected Financial Book"
                onClick={() => {
                  const params = new URLSearchParams({ as_of_date: asOfDate });
                  if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
                  if (selectedBookId) params.set('financial_book_id', String(selectedBookId));
                  const suffix = selectedBook?.book_code ? `_${selectedBook.book_code}` : '';
                  downloadAuthenticatedFile(
                    `/api/financials/export-schedule.xlsx?${params.toString()}`,
                    `Depreciation_Schedule${suffix}_${asOfDate}.xlsx`
                  ).catch((err) => setStatusFeedback({ type: 'error', message: err.message }));
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 transition cursor-pointer whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Book Schedule (.xlsx)</span>
              </button>
              {rollupBy !== 'ASSET' && (
                <button
                  type="button"
                  onClick={handleExportFullAssetAudit}
                  title="Export individual asset-level Schedule II ledger rows (every asset in current scope) as CSV"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Full Asset Audit CSV</span>
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={handleExportMonthlyCurveCsv}
              disabled={chartData.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export Monthly Amortization CSV</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition cursor-pointer print:hidden whitespace-nowrap"
          >
            <Printer className="w-3.5 h-3.5 text-slate-500" />
            <span>Print</span>
          </button>
        </div>
      </div>

      {/* 4 Scoped Schedule II Executive KPI Cards */}
      <div className="ap-kpi-grid gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Gross Block (Acquisition Cost)
          </div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 whitespace-nowrap">
            {formatShortINR(portfolioTotals.grossCost)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center justify-between flex-wrap gap-x-2">
            <span>{portfolioTotals.assetCount} assets</span>
            <span>{portfolioTotals.slmCount} SLM · {portfolioTotals.wdvCount} WDV</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
            Accumulated Depreciation
          </div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-300 whitespace-nowrap">
            {formatShortINR(portfolioTotals.accumulatedDepreciation)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums flex items-center justify-between flex-wrap gap-x-2">
            <span>{portfolioTotals.depreciatedPct.toFixed(1)}% of Gross Block</span>
            <span>Residual: {formatShortINR(portfolioTotals.residualValue)}</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
            Closing Net Book Value (NBV)
          </div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
            {formatShortINR(portfolioTotals.netBookValue)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Carrying amount as of {asOfDate}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs min-w-0">
          <div className="text-[11px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
            Est. Annual Book Charge
          </div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
            {formatShortINR(portfolioTotals.annualizedRunRate)}
            <span className="text-xs font-normal text-slate-400">/yr</span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            ~{formatShortINR(portfolioTotals.annualizedRunRate / 12)}/mo P&amp;L impact
          </div>
        </div>
      </div>

      {/* ================================================================= */}
      {/* VIEW 1: STATUTORY SCHEDULE & MULTI-DIMENSIONAL ROLLUPS            */}
      {/* ================================================================= */}
      {viewMode === 'rollup' && (
        <div className="space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-2xs">
            {/* Table Header Bar: Dimension Switcher + Inline Method/Disposed Controls */}
            <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Layers className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Companies Act Schedule II — Fixed Asset Rollup
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {rollupBy === 'ASSET'
                      ? 'Complete asset-level depreciation ledger matching active entity scope.'
                      : 'Click any item in the first column to inspect its individual asset breakdown below.'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                {/* Inline Book Method & Disposed Toggles */}
                <select
                  value={methodFilter}
                  onChange={(e) => setMethodFilter(e.target.value as 'ALL' | 'SLM' | 'WDV')}
                  aria-label="Filter by Book Method"
                  className="px-2.5 py-1.5 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <option value="ALL">SLM &amp; WDV</option>
                  <option value="SLM">SLM Only</option>
                  <option value="WDV">WDV Only</option>
                </select>

                <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-400 cursor-pointer whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={includeDisposed}
                    onChange={(e) => setIncludeDisposed(e.target.checked)}
                    className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>Incl. Disposed</span>
                </label>

                <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex-wrap">
                  {[
                    { id: 'CATEGORY' as RollupDimension, label: 'By Category', icon: Tag },
                    { id: 'SITE' as RollupDimension, label: 'By Site', icon: MapPin },
                    { id: 'COMPANY' as RollupDimension, label: 'By Company', icon: Building2 },
                    { id: 'DEPARTMENT' as RollupDimension, label: 'By Dept', icon: Layers },
                    { id: 'ASSET' as RollupDimension, label: 'Asset Ledger', icon: Calculator },
                  ].map((g) => {
                    const Icon = g.icon;
                    const active = rollupBy === g.id;
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => setRollupBy(g.id)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${
                          active
                            ? 'bg-emerald-600 text-white shadow-2xs'
                            : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        <Icon className="w-3 h-3" />
                        <span>{g.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {rollupBy !== 'ASSET' ? (
              <div className="ap-table-scroll">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                    <tr>
                      <th className="px-4 py-2.5 whitespace-nowrap">
                        {rollupBy === 'CATEGORY'
                          ? 'Asset Category (Click to Drill Down)'
                          : rollupBy === 'SITE'
                          ? 'Site / Plant (Click to Drill Down)'
                          : rollupBy === 'COMPANY'
                          ? 'Legal Entity (Click to Drill Down)'
                          : 'Department (Click to Drill Down)'}
                      </th>
                      <th className="px-3 py-2.5 text-center whitespace-nowrap">Assets</th>
                      <th className="px-3 py-2.5 text-center whitespace-nowrap">SLM / WDV</th>
                      <th className="px-4 py-2.5 text-right whitespace-nowrap">Gross Block</th>
                      <th className="px-4 py-2.5 text-right whitespace-nowrap">Residual Floor</th>
                      <th className="px-4 py-2.5 text-right text-amber-700 dark:text-amber-300 whitespace-nowrap">Accum. Dep.</th>
                      <th className="px-4 py-2.5 text-right text-emerald-700 dark:text-emerald-300 whitespace-nowrap">Net Book Value</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">% Dep.</th>
                      <th className="px-4 py-2.5 text-right text-indigo-700 dark:text-indigo-300 whitespace-nowrap">Est. Annual Charge</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                    {rollupRows.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="px-4 py-10 text-center text-slate-400">
                          No assets match the active company or book method selection.
                        </td>
                      </tr>
                    ) : (
                      rollupRows.map((row) => {
                        const isSelected = selectedGroup?.key === row.key;
                        return (
                          <tr
                            key={row.key}
                            onClick={() => setSelectedGroupKey(row.key)}
                            className={`cursor-pointer transition ${
                              isSelected
                                ? 'bg-emerald-50/70 dark:bg-emerald-950/30'
                                : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/50'
                            }`}
                          >
                            <td className="px-4 py-3">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedGroupKey(row.key);
                                }}
                                className="group text-left inline-flex items-start gap-1.5 cursor-pointer"
                              >
                                <ChevronRight
                                  className={`w-3.5 h-3.5 mt-0.5 shrink-0 transition-transform ${
                                    isSelected
                                      ? 'text-emerald-600 dark:text-emerald-400 rotate-90'
                                      : 'text-slate-400 group-hover:text-emerald-600 group-hover:translate-x-0.5'
                                  }`}
                                />
                                <div>
                                  <div
                                    className={`font-semibold transition ${
                                      isSelected
                                        ? 'text-emerald-700 dark:text-emerald-300 underline decoration-emerald-400/70 underline-offset-2'
                                        : 'text-indigo-700 dark:text-indigo-300 group-hover:underline underline-offset-2'
                                    }`}
                                  >
                                    {row.label}
                                  </div>
                                  {row.sublabel && (
                                    <div className="text-[10px] text-slate-400">{row.sublabel}</div>
                                  )}
                                </div>
                              </button>
                            </td>
                            <td className="px-3 py-3 text-center font-mono font-semibold text-slate-700 dark:text-slate-300">
                              {row.assetCount}
                            </td>
                            <td className="px-3 py-3 text-center font-mono text-[11px] text-slate-500">
                              {row.slmCount} / {row.wdvCount}
                            </td>
                            <td className="px-4 py-3 text-right font-mono font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
                              {formatINR(row.grossCost)}
                            </td>
                            <td className="px-4 py-3 text-right font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                              {formatINR(row.residualValue)}
                            </td>
                            <td className="px-4 py-3 text-right font-mono text-amber-700 dark:text-amber-300 whitespace-nowrap">
                              {formatINR(row.accumulatedDepreciation)}
                            </td>
                            <td className="px-4 py-3 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                              {formatINR(row.netBookValue)}
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              {row.depreciatedPct.toFixed(1)}%
                            </td>
                            <td className="px-4 py-3 text-right font-mono text-indigo-700 dark:text-indigo-300 font-semibold whitespace-nowrap">
                              {formatINR(row.annualizedRunRate)}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  {rollupRows.length > 0 && (
                    <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                      <tr>
                        <td className="px-4 py-3 text-slate-900 dark:text-white uppercase text-[11px]">
                          Grand Total ({rollupRows.length} groups)
                        </td>
                        <td className="px-3 py-3 text-center font-mono text-slate-900 dark:text-white">
                          {portfolioTotals.assetCount}
                        </td>
                        <td className="px-3 py-3 text-center font-mono text-[11px] text-slate-600 dark:text-slate-300">
                          {portfolioTotals.slmCount} / {portfolioTotals.wdvCount}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-900 dark:text-white whitespace-nowrap">
                          {formatINR(portfolioTotals.grossCost)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.residualValue)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.accumulatedDepreciation)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.netBookValue)}
                        </td>
                        <td className="px-3 py-3 text-right font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {portfolioTotals.depreciatedPct.toFixed(1)}%
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-indigo-800 dark:text-indigo-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.annualizedRunRate)}
                        </td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            ) : (
              <div className="ap-table-scroll">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                    <tr>
                      <th className="px-4 py-2.5 whitespace-nowrap">Asset # &amp; Name</th>
                      <th className="px-3 py-2.5 whitespace-nowrap">Category &amp; Site</th>
                      <th className="px-3 py-2.5 text-center whitespace-nowrap">Method</th>
                      <th className="px-4 py-2.5 text-right whitespace-nowrap">Gross Cost</th>
                      <th className="px-4 py-2.5 text-right text-amber-700 dark:text-amber-300 whitespace-nowrap">Accum. Dep.</th>
                      <th className="px-4 py-2.5 text-right text-emerald-700 dark:text-emerald-300 whitespace-nowrap">Book NBV</th>
                      <th className="px-4 py-2.5 text-right text-indigo-700 dark:text-indigo-300 whitespace-nowrap">Annual Charge</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">Curve</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                    {scopedAssets.map((a) => {
                      const cost = Number(a.acquisition_cost || 0);
                      const accDep = Number(a.accumulatedDepreciation ?? 0);
                      const nbv = Number(a.netBookValue ?? Math.max(0, cost - accDep));
                      return (
                        <tr key={a.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition">
                          <td className="px-4 py-2.5">
                            <button
                              type="button"
                              onClick={() => onSelectAsset(a.id)}
                              className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer inline-flex items-center gap-1"
                            >
                              <span>{a.asset_number}</span>
                              <ExternalLink className="w-3 h-3 opacity-60" />
                            </button>
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-[220px]">
                              {a.name}
                            </div>
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="text-slate-800 dark:text-slate-200">{a.category_name || '—'}</div>
                            <div className="text-[10px] text-slate-400">
                              {a.site_name || 'Unassigned'} · {a.department_name || 'Shared'}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                                (a.book_method || 'SLM') === 'WDV'
                                  ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                              }`}
                            >
                              {a.book_method || 'SLM'}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono whitespace-nowrap">{formatINR(cost)}</td>
                          <td className="px-4 py-2.5 text-right font-mono text-amber-700 dark:text-amber-300 whitespace-nowrap">
                            {formatINR(accDep)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                            {formatINR(nbv)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                            {formatINR(estimateAnnualRunRate(a))}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAssetId(a.id);
                                setViewMode('modeling');
                              }}
                              className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 cursor-pointer whitespace-nowrap"
                            >
                              Model Curve
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  {scopedAssets.length > 0 && (
                    <tfoot className="bg-slate-100/90 dark:bg-slate-800/90 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                      <tr>
                        <td colSpan={3} className="px-4 py-3 text-slate-900 dark:text-white uppercase text-[11px]">
                          Ledger Total ({scopedAssets.length} Assets)
                        </td>
                        <td className="px-4 py-3 text-right font-mono whitespace-nowrap">{formatINR(portfolioTotals.grossCost)}</td>
                        <td className="px-4 py-3 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.accumulatedDepreciation)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.netBookValue)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-indigo-800 dark:text-indigo-300 whitespace-nowrap">
                          {formatINR(portfolioTotals.annualizedRunRate)}
                        </td>
                        <td />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            )}
          </div>

          {/* Drill-Down Panel: Individual Asset Breakdown for Clicked Consolidated Row */}
          {rollupBy !== 'ASSET' && selectedGroup && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-2xs">
              <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider">
                    Individual Asset Breakdown · {rollupBy === 'CATEGORY' ? 'Category' : rollupBy === 'SITE' ? 'Site / Plant' : rollupBy === 'COMPANY' ? 'Legal Entity' : 'Department'}
                  </div>
                  <h4 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                    {selectedGroup.label}{' '}
                    <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                      ({selectedGroup.assetCount} asset{selectedGroup.assetCount === 1 ? '' : 's'})
                    </span>
                  </h4>
                </div>

                <button
                  type="button"
                  onClick={handleExportSelectedGroupCsv}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer whitespace-nowrap self-start sm:self-center"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Export Group CSV</span>
                </button>
              </div>

              <div className="ap-table-scroll">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-100/70 dark:bg-slate-800/70 text-slate-600 dark:text-slate-400 font-semibold border-b border-slate-200 dark:border-slate-800 uppercase text-[10px]">
                    <tr>
                      <th className="px-4 py-2.5 whitespace-nowrap">Asset # &amp; Name</th>
                      <th className="px-3 py-2.5 whitespace-nowrap">Site / Category</th>
                      <th className="px-3 py-2.5 whitespace-nowrap">Acq. Date</th>
                      <th className="px-3 py-2.5 text-center whitespace-nowrap">Method</th>
                      <th className="px-4 py-2.5 text-right whitespace-nowrap">Gross Cost</th>
                      <th className="px-4 py-2.5 text-right text-amber-700 dark:text-amber-300 whitespace-nowrap">Accum. Dep.</th>
                      <th className="px-4 py-2.5 text-right text-emerald-700 dark:text-emerald-300 whitespace-nowrap">Closing NBV</th>
                      <th className="px-4 py-2.5 text-right text-indigo-700 dark:text-indigo-300 whitespace-nowrap">Annual Charge</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 tabular-nums">
                    {selectedGroup.assets.map((a) => {
                      const cost = Number(a.acquisition_cost || 0);
                      const accDep = Number(a.accumulatedDepreciation ?? 0);
                      const nbv = Number(a.netBookValue ?? Math.max(0, cost - accDep));
                      return (
                        <tr key={a.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition">
                          <td className="px-4 py-2.5">
                            <button
                              type="button"
                              onClick={() => onSelectAsset(a.id)}
                              className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer inline-flex items-center gap-1"
                            >
                              <span>{a.asset_number}</span>
                              <ExternalLink className="w-3 h-3 opacity-60" />
                            </button>
                            <div className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-[240px]">
                              {a.name}
                            </div>
                          </td>
                          <td className="px-3 py-2.5">
                            <div className="text-slate-800 dark:text-slate-200">{a.site_name || 'Unassigned'}</div>
                            <div className="text-[10px] text-slate-400">{a.category_name || '—'}</div>
                          </td>
                          <td className="px-3 py-2.5 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                            {a.acquisition_date || '—'}
                          </td>
                          <td className="px-3 py-2.5 text-center">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                                (a.book_method || 'SLM') === 'WDV'
                                  ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                              }`}
                            >
                              {a.book_method || 'SLM'}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono whitespace-nowrap">{formatINR(cost)}</td>
                          <td className="px-4 py-2.5 text-right font-mono text-amber-700 dark:text-amber-300 whitespace-nowrap">
                            {formatINR(accDep)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                            {formatINR(nbv)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                            {formatINR(estimateAnnualRunRate(a))}
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedAssetId(a.id);
                                setViewMode('modeling');
                              }}
                              className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 cursor-pointer whitespace-nowrap"
                            >
                              Model Curve
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot className="bg-slate-100/80 dark:bg-slate-800/80 border-t-2 border-slate-300 dark:border-slate-700 font-bold tabular-nums">
                    <tr>
                      <td colSpan={4} className="px-4 py-2.5 text-slate-900 dark:text-white uppercase text-[11px]">
                        Group Subtotal — {selectedGroup.label}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono whitespace-nowrap">
                        {formatINR(selectedGroup.grossCost)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-amber-800 dark:text-amber-300 whitespace-nowrap">
                        {formatINR(selectedGroup.accumulatedDepreciation)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                        {formatINR(selectedGroup.netBookValue)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-indigo-800 dark:text-indigo-300 whitespace-nowrap">
                        {formatINR(selectedGroup.annualizedRunRate)}
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* VIEW 2: ASSET-LEVEL CURVE & SLM/WDV MODELING                      */}
      {/* ================================================================= */}
      {viewMode === 'modeling' && (
        <div className="space-y-5">
          {statusFeedback && (
            <div
              className={`p-3.5 rounded-xl border text-xs flex items-center gap-2 ${
                statusFeedback.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                  : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
              }`}
            >
              {statusFeedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
              )}
              <span>{statusFeedback.message}</span>
            </div>
          )}

          {/* High-Value Asset Quick Selector Strip */}
          <div className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <Award className="w-4 h-4 text-amber-500" />
                <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                  High-Value Capital Assets Quick Select (Cost &ge; ₹1,00,000)
                </span>
              </div>
              <button
                type="button"
                onClick={() => setQuickFilterHighValue(!quickFilterHighValue)}
                className={`text-[11px] font-semibold px-2.5 py-1 rounded-md cursor-pointer transition border ${
                  quickFilterHighValue
                    ? 'bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                    : 'bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {quickFilterHighValue ? '✓ Showing High-Value Only' : 'Filter Asset List'}
              </button>
            </div>

            <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-thin">
              {highValueAssets.map((asset) => {
                const isSelected = asset.id === selectedAssetId;
                return (
                  <button
                    key={asset.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedAssetId(asset.id)}
                    className={`max-w-full px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer shrink-0 flex items-center gap-2 border ${
                      isSelected
                        ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                        : 'bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    <span className={`shrink-0 font-mono text-[11px] ${isSelected ? 'text-indigo-100' : 'text-slate-500 dark:text-slate-400'}`}>
                      {asset.asset_number}
                    </span>
                    <span className="min-w-0 truncate max-w-[160px]" title={asset.name}>{asset.name}</span>
                    <span className={`shrink-0 font-mono font-semibold text-[11px] tabular-nums ${isSelected ? 'text-emerald-200' : 'text-emerald-700 dark:text-emerald-300'}`}>
                      {formatShortINR(Number(asset.acquisition_cost))}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2-Column Layout: Asset Selector on Left, Financial Inspector & Recharts Curve on Right */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Left Col: Asset Search & Picker */}
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs space-y-3">
              <div className="flex items-center justify-between pb-1">
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                  Asset Directory ({filteredList.length})
                </span>
                {quickFilterHighValue && (
                  <span className="text-[10px] font-mono font-semibold px-1.5 py-0.2 rounded bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                    High Value
                  </span>
                )}
              </div>

              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  placeholder="Search asset #, serial, site, category..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full pl-9 pr-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div className="max-h-[680px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                {filteredList.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => setSelectedAssetId(a.id)}
                    className={`w-full text-left p-3 rounded-lg transition cursor-pointer flex flex-col gap-1 ${
                      selectedAssetId === a.id
                        ? 'bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 ring-1 ring-indigo-400/40'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-bold text-indigo-600 dark:text-indigo-400">{a.asset_number}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                          a.book_method === 'WDV'
                            ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {a.book_method || 'SLM'}
                      </span>
                    </div>
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">{a.name}</div>
                    <div className="flex justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                      <span>Cost: {formatShortINR(Number(a.acquisition_cost))}</span>
                      <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                        NBV: {formatShortINR(Number(a.netBookValue ?? a.acquisition_cost))}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            {/* Right 2 Cols: Recharts Depreciation Curve & Side-by-Side SLM vs WDV */}
            <div className="lg:col-span-2 space-y-6">
              {loading && !activeAssetData ? (
                <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-12 text-center text-slate-400 text-xs">
                  <Clock className="w-6 h-6 animate-spin mx-auto mb-2 text-indigo-600 dark:text-indigo-400" />
                  Loading authoritative financial depreciation profile...
                </div>
              ) : calcError && !activeAssetData ? (
                <div className="bg-amber-50 dark:bg-amber-950/45 rounded-xl border border-amber-200 dark:border-amber-800/70 p-8 text-center text-amber-900 dark:text-amber-200 text-xs space-y-2">
                  <div className="font-bold text-sm">Financial Calculation Unavailable</div>
                  <p className="text-amber-800 dark:text-amber-300">{calcError}</p>
                </div>
              ) : (
                <>
                  {/* Selected Asset Header */}
                  <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs flex items-center justify-between gap-4 flex-wrap">
                    <div>
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        <span className="font-mono text-sm font-bold text-indigo-600 dark:text-indigo-400">{selectedAsset?.asset_number}</span>
                        <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">• {selectedAsset?.category_name}</span>
                        <span className="text-xs text-slate-400">({selectedAsset?.site_name})</span>
                      </div>
                      <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{selectedAsset?.name}</h2>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>
                          Custodian: <strong className="text-slate-800 dark:text-slate-200">{selectedAsset?.assigned_employee_name || 'Unassigned'}</strong>
                        </span>
                        <span>
                          • Capitalized: <strong className="font-mono text-slate-800 dark:text-slate-200">{profile?.capitalization_date || selectedAsset?.acquisition_date}</strong>
                        </span>
                        <span>
                          • Useful Life: <strong className="font-mono text-slate-800 dark:text-slate-200">{profile?.useful_life_months ?? selectedAsset?.useful_life_months ?? '—'} Months</strong>
                        </span>
                      </div>
                    </div>

                    {selectedAsset && (
                      <button
                        type="button"
                        onClick={() => onSelectAsset(selectedAsset.id)}
                        className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer shadow-xs"
                      >
                        <span>Open Full Asset Hub</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* RECHARTS DEPRECIATION CURVE COMPONENT */}
                  <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 shadow-xs space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
                      <div>
                        <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                          <LineChartIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                          Depreciation Curve: WDV vs SLM (Active Book: {activeMethod})
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Visualizing reducing balance (WDV) and straight-line (SLM) curves down to the residual floor ({formatINR(profile?.residual_value || 0)}).
                        </p>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap">
                        <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-800 p-0.5 bg-slate-50 dark:bg-slate-800/60 text-[11px]">
                          <button
                            type="button"
                            onClick={() => setCurveScope('FULL')}
                            className={`px-2.5 py-1 rounded-md font-semibold transition cursor-pointer ${
                              curveScope === 'FULL'
                                ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                                : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                          >
                            Full Lifecycle
                          </button>
                          <button
                            type="button"
                            onClick={() => setCurveScope('REMAINING')}
                            className={`px-2.5 py-1 rounded-md font-semibold transition cursor-pointer ${
                              curveScope === 'REMAINING'
                                ? 'bg-white dark:bg-slate-900 text-indigo-600 dark:text-indigo-400 shadow-xs'
                                : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                          >
                            Remaining Life
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => setShowSlmComparison(!showSlmComparison)}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                            showSlmComparison
                              ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800/70'
                              : 'bg-slate-50 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-800'
                          }`}
                        >
                          {showSlmComparison ? '✓ SLM Line On' : '+ Compare SLM'}
                        </button>
                      </div>
                    </div>

                    <div className="h-72 w-full pt-2">
                      {chartData.length > 0 ? (
                        <ResponsiveContainer width="100%" height="100%">
                          <ComposedChart data={chartData} margin={{ top: 10, right: 25, left: 10, bottom: 20 }}>
                            <defs>
                              <linearGradient id="wdvAreaGradient" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="5%" stopColor="#4f46e5" stopOpacity={0.2} />
                                <stop offset="95%" stopColor="#4f46e5" stopOpacity={0.0} />
                              </linearGradient>
                            </defs>
                            <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.22} vertical={false} />
                            <XAxis
                              dataKey="periodLabel"
                              tick={{ fontSize: 10, fill: '#94a3b8' }}
                              tickLine={false}
                              axisLine={{ stroke: '#94a3b8', strokeOpacity: 0.35 }}
                              interval="preserveStartEnd"
                            />
                            <YAxis
                              tick={{ fontSize: 10, fill: '#94a3b8' }}
                              tickLine={false}
                              axisLine={{ stroke: '#94a3b8', strokeOpacity: 0.35 }}
                              tickFormatter={(val) => formatShortINR(val)}
                            />
                            <Tooltip
                              content={({ active, payload }) => {
                                if (!active || !payload || payload.length === 0) return null;
                                const d = payload[0].payload;
                                return (
                                  <div className="bg-slate-900 text-white p-3 rounded-xl shadow-xl text-xs space-y-1.5 border border-slate-700 min-w-[210px]">
                                    <div className="font-bold text-slate-200 flex items-center justify-between border-b border-slate-700 pb-1">
                                      <span>{d.periodLabel}</span>
                                      <span className="text-[10px] font-mono text-slate-400">Month #{d.periodIndex}</span>
                                    </div>
                                    <div className="space-y-1 font-mono text-[11px] pt-1">
                                      <div className="flex justify-between text-indigo-300">
                                        <span>WDV Net Book Value:</span>
                                        <span className="font-bold">{formatINR(d.wdvNbv)}</span>
                                      </div>
                                      <div className="flex justify-between text-slate-400 text-[10px]">
                                        <span>Monthly WDV Charge:</span>
                                        <span>{formatINR(d.wdvCharge)}</span>
                                      </div>
                                      {showSlmComparison && (
                                        <>
                                          <div className="flex justify-between text-emerald-300 border-t border-slate-800 pt-1">
                                            <span>SLM Net Book Value:</span>
                                            <span className="font-bold">{formatINR(d.slmNbv)}</span>
                                          </div>
                                          <div className="flex justify-between text-slate-400 text-[10px]">
                                            <span>Monthly SLM Charge:</span>
                                            <span>{formatINR(d.slmCharge)}</span>
                                          </div>
                                        </>
                                      )}
                                      <div className="flex justify-between text-rose-400 text-[10px] border-t border-slate-800 pt-1">
                                        <span>Residual Value Floor:</span>
                                        <span>{formatINR(d.residualFloor)}</span>
                                      </div>
                                    </div>
                                  </div>
                                );
                              }}
                            />
                            <Legend verticalAlign="top" height={36} wrapperStyle={{ fontSize: 11, paddingBottom: 6 }} />

                            {profile?.residual_value && (
                              <ReferenceLine
                                y={Number(profile.residual_value)}
                                stroke="#e11d48"
                                strokeDasharray="4 4"
                                label={{
                                  value: `Salvage Floor (${formatShortINR(Number(profile.residual_value))})`,
                                  fill: '#e11d48',
                                  fontSize: 10,
                                  position: 'insideBottomRight',
                                }}
                              />
                            )}

                            {currentValuationPoint && (
                              <ReferenceLine
                                x={currentValuationPoint.periodLabel}
                                stroke="#f59e0b"
                                strokeDasharray="3 3"
                                label={{
                                  value: 'As-Of Date',
                                  fill: '#f59e0b',
                                  fontSize: 10,
                                  position: 'top',
                                }}
                              />
                            )}

                            <Area
                              type="monotone"
                              dataKey="wdvNbv"
                              name="WDV Net Book Value (Accelerated)"
                              stroke="#4f46e5"
                              strokeWidth={2.5}
                              fill="url(#wdvAreaGradient)"
                              dot={{ r: 2, fill: '#4f46e5' }}
                              activeDot={{ r: 6, fill: '#4f46e5' }}
                            />

                            {showSlmComparison && (
                              <Line
                                type="monotone"
                                dataKey="slmNbv"
                                name="Straight Line Method (SLM)"
                                stroke="#059669"
                                strokeWidth={2}
                                strokeDasharray="4 4"
                                dot={{ r: 2, fill: '#059669' }}
                                activeDot={{ r: 5, fill: '#059669' }}
                              />
                            )}
                          </ComposedChart>
                        </ResponsiveContainer>
                      ) : (
                        <div className="h-full flex items-center justify-center text-xs text-slate-400">
                          Generating curve dataset...
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-100 dark:border-slate-800 text-xs">
                      <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-lg">
                        <span className="text-[10px] text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
                          Acquisition Cost
                        </span>
                        <span className="font-mono font-bold text-slate-900 dark:text-slate-100 text-sm">
                          {formatINR(activeAssetData?.valuation?.acquisitionCost ?? selectedAsset?.acquisition_cost)}
                        </span>
                      </div>

                      <div className="p-2.5 bg-indigo-50/70 dark:bg-indigo-950/45 border border-indigo-100 dark:border-indigo-800/70 rounded-lg">
                        <span className="text-[10px] text-indigo-700 dark:text-indigo-300 uppercase tracking-wider block font-semibold">
                          Current {activeMethod} NBV
                        </span>
                        <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 text-sm">
                          {formatINR(activeCalc?.netBookValue)}
                        </span>
                      </div>

                      <div className="p-2.5 bg-amber-50/70 dark:bg-amber-950/40 border border-amber-100 dark:border-amber-800/70 rounded-lg">
                        <span className="text-[10px] text-amber-800 dark:text-amber-300 uppercase tracking-wider block font-semibold">
                          Accumulated Dep.
                        </span>
                        <span className="font-mono font-bold text-amber-800 dark:text-amber-300 text-sm">
                          {formatINR(activeCalc?.accumulatedDepreciation)}
                        </span>
                      </div>

                      <div className="p-2.5 bg-emerald-50/70 dark:bg-emerald-950/45 border border-emerald-100 dark:border-emerald-800/70 rounded-lg">
                        <span className="text-[10px] text-emerald-800 dark:text-emerald-300 uppercase tracking-wider block font-semibold">
                          Remaining Life
                        </span>
                        <span className="font-mono font-bold text-emerald-800 dark:text-emerald-300 text-sm">
                          {activeCalc?.remainingLifeMonths ?? 0} Months
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Side-by-Side SLM vs WDV Comparison Cards */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                    <div
                      className={`bg-white dark:bg-slate-900 rounded-xl p-5 border shadow-xs space-y-4 ${
                        profile?.book_method === 'SLM' ? 'ring-2 ring-indigo-500 border-indigo-500' : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">Straight Line Method (SLM)</h3>
                          <p className="text-[11px] text-slate-400">Linear amortized over useful life</p>
                        </div>
                        {profile?.book_method === 'SLM' ? (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-600 text-white">ACTIVE BOOK</span>
                        ) : (
                          currentUser?.role_code !== 'Viewer' && (
                            <button
                              type="button"
                              onClick={() => handleSetBookMethod('SLM')}
                              disabled={isSwitching}
                              className="px-2.5 py-1 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70 rounded text-[11px] font-semibold cursor-pointer"
                            >
                              Set as Book
                            </button>
                          )
                        )}
                      </div>

                      <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs font-mono">
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Depreciable Basis:</span>
                          <span className="font-bold text-slate-800 dark:text-slate-200">{formatINR(slm?.depreciableCost ?? profile?.depreciable_cost)}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Residual Value Floor:</span>
                          <span className="font-bold text-slate-800 dark:text-slate-200">{formatINR(slm?.residualValue)}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Monthly Depreciation:</span>
                          <span className="font-bold text-indigo-600 dark:text-indigo-400">{formatINR(slm?.monthlyChargeRate)}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Accumulated to Date:</span>
                          <span className="font-bold text-amber-600 dark:text-amber-400">{formatINR(slm?.accumulatedDepreciation)}</span>
                        </div>
                        <div className="flex justify-between py-1 pt-2 border-t border-slate-200 dark:border-slate-800 text-sm">
                          <span className="font-bold text-slate-700 dark:text-slate-300">Closing NBV:</span>
                          <span className="font-extrabold text-emerald-600 dark:text-emerald-400">{formatINR(slm?.netBookValue)}</span>
                        </div>
                      </div>
                    </div>

                    <div
                      className={`bg-white dark:bg-slate-900 rounded-xl p-5 border shadow-xs space-y-4 ${
                        profile?.book_method === 'WDV' ? 'ring-2 ring-indigo-500 border-indigo-500' : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">Written Down Value (WDV)</h3>
                          <p className="text-[11px] text-slate-400">Accelerated compounding reducing balance</p>
                        </div>
                        {profile?.book_method === 'WDV' ? (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-600 text-white">ACTIVE BOOK</span>
                        ) : (
                          currentUser?.role_code !== 'Viewer' && (
                            <button
                              type="button"
                              onClick={() => handleSetBookMethod('WDV')}
                              disabled={isSwitching}
                              className="px-2.5 py-1 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70 rounded text-[11px] font-semibold cursor-pointer"
                            >
                              Set as Book
                            </button>
                          )
                        )}
                      </div>

                      <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs font-mono">
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Annual Rate / Monthly:</span>
                          <span className="font-bold text-slate-800 dark:text-slate-200">
                            {(Number(profile?.book_wdv_rate || 0.4) * 100).toFixed(0)}% / 12
                          </span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Residual Value Floor:</span>
                          <span className="font-bold text-slate-800 dark:text-slate-200">{formatINR(wdv?.residualValue)}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Current Monthly Charge:</span>
                          <span className="font-bold text-indigo-600 dark:text-indigo-400">{formatINR(wdv?.monthlyChargeRate)}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-50 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Accumulated to Date:</span>
                          <span className="font-bold text-amber-600 dark:text-amber-400">{formatINR(wdv?.accumulatedDepreciation)}</span>
                        </div>
                        <div className="flex justify-between py-1 pt-2 border-t border-slate-200 dark:border-slate-800 text-sm">
                          <span className="font-bold text-slate-700 dark:text-slate-300">Closing NBV:</span>
                          <span className="font-extrabold text-emerald-600 dark:text-emerald-400">{formatINR(wdv?.netBookValue)}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {currentUser?.role_code !== 'Viewer' && (
                    <div className="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                      <label className="text-xs font-bold text-slate-700 dark:text-slate-300 block">
                        Change Justification for Setting Book Method (Mandatory per FR-G-004)
                      </label>
                      <input
                        type="text"
                        value={switchReason}
                        onChange={(e) => setSwitchReason(e.target.value)}
                        placeholder="Enter management reason before clicking 'Set as Book' above..."
                        className="w-full text-xs p-2.5 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default FinancialCentreView;
