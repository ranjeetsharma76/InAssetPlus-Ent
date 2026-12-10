import React, { useState, useMemo } from 'react';
import { Asset, User } from '../types/inasset.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { fetchJson } from '../lib/api.ts';
import { CurrencyInput } from '../components/ui/CurrencyInput.tsx';
import { appToast } from '../components/ui/FeedbackProvider.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { evaluateAssetLifecycle } from '../../shared/lifecyclePolicy.ts';
import {
  Hourglass,
  Clock,
  Download,
  Filter,
  CheckCircle2,
  AlertTriangle,
  Layers,
  ShieldCheck,
  RotateCcw,
  RefreshCw,
  X,
  FileText,
} from 'lucide-react';

interface AssetAgeLifecycleViewProps {
  assets: Asset[];
  currentUser: User | null;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  asOfDate: string;
}

export const AssetAgeLifecycleView: React.FC<AssetAgeLifecycleViewProps> = ({
  assets,
  currentUser,
  onSelectAsset,
  onOpenDisposalModal,
  asOfDate,
}) => {
  // Filters
  const [selectedCategory, setSelectedCategory] = useState<number | 'ALL'>('ALL');
  const [selectedSite, setSelectedSite] = useState<number | 'ALL'>('ALL');
  const [selectedCohortFilter, setSelectedCohortFilter] = useState<'ALL' | 'UNDER_1' | '1_TO_3' | '3_TO_5' | 'OVER_5'>('ALL');

  // Replacement Planning Modal State
  const [planningAsset, setPlanningAsset] = useState<Asset | null>(null);
  const [replacementType, setReplacementType] = useState('DIRECT_REFRESH');
  const [replacementPriority, setReplacementPriority] = useState('HIGH');
  const [budgetEstimate, setBudgetEstimate] = useState('');
  const [planningNotes, setPlanningNotes] = useState('');
  const [isSubmittingPlan, setIsSubmittingPlan] = useState(false);

  const canPlanReplacement =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'AssetManager';

  const formatINR = (val: number | string | undefined) => {
    const num = Number(val) || 0;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(num);
  };

  const activeFleet = useMemo(() => {
    return assets.filter((a) => a.status !== 'DISPOSED');
  }, [assets]);

  // Distinct Categories & Sites
  const distinctCategories = useMemo(() => {
    const map = new Map<number, string>();
    activeFleet.forEach((a) => {
      if (a.category_id && a.category_name) map.set(a.category_id, a.category_name);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [activeFleet]);

  const distinctSites = useMemo(() => {
    const map = new Map<number, string>();
    activeFleet.forEach((a) => {
      if (a.site_id && a.site_name) map.set(a.site_id, a.site_name);
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [activeFleet]);

  // Dynamic Filtering based on Category & Site
  const filteredFleet = useMemo(() => {
    return activeFleet.filter((a) => {
      if (selectedCategory !== 'ALL' && a.category_id !== selectedCategory) return false;
      if (selectedSite !== 'ALL' && a.site_id !== selectedSite) return false;
      return true;
    });
  }, [activeFleet, selectedCategory, selectedSite]);

  // Compute 4 Cohorts dynamically
  const { cohorts, totalSpend, kpis } = useMemo(() => {
    const asOfTime = new Date(asOfDate).getTime();

    const c1 = { id: 'UNDER_1', label: 'Less than 1 Year', color: '#10b981', count: 0, cost: 0, assets: [] as Asset[] };
    const c2 = { id: '1_TO_3', label: '1 – 3 Years', color: '#3b82f6', count: 0, cost: 0, assets: [] as Asset[] };
    const c3 = { id: '3_TO_5', label: '3 – 5 Years', color: '#f59e0b', count: 0, cost: 0, assets: [] as Asset[] };
    const c4 = { id: 'OVER_5', label: 'More than 5 Years', color: '#ef4444', count: 0, cost: 0, assets: [] as Asset[] };

    let total = 0;

    for (const a of filteredFleet) {
      const acqDate = a.acquisition_date || '2023-01-01';
      const acqTime = new Date(acqDate).getTime();
      const ageDays = Math.max(0, Math.floor((asOfTime - acqTime) / (1000 * 60 * 60 * 24)));
      const ageYears = ageDays / 365.25;
      const cost = Number(a.acquisition_cost) || 0;
      total += cost;

      if (ageYears < 1) {
        c1.count++;
        c1.cost += cost;
        c1.assets.push(a);
      } else if (ageYears < 3) {
        c2.count++;
        c2.cost += cost;
        c2.assets.push(a);
      } else if (ageYears < 5) {
        c3.count++;
        c3.cost += cost;
        c3.assets.push(a);
      } else {
        c4.count++;
        c4.cost += cost;
        c4.assets.push(a);
      }
    }

    const totalCount = filteredFleet.length;
    const primeCount = c1.count + c2.count;
    const primePct = totalCount > 0 ? Math.round((primeCount / totalCount) * 100) : 0;

    let policyEolCandidates = 0;
    let policyAgingAssets = 0;
    for (const a of filteredFleet) {
      const lc = evaluateAssetLifecycle(a, asOfDate);
      if (lc.lifecycleStatus === 'EOL_OVERDUE' || lc.lifecycleStatus === 'EOL_IMMINENT') {
        policyEolCandidates++;
      } else if (lc.lifecycleStatus === 'EOL_UPCOMING' || lc.ageCohort === '3_TO_5') {
        policyAgingAssets++;
      }
    }

    const list = [
      { ...c1, percentage: totalCount > 0 ? Math.round((c1.count / totalCount) * 100) : 0 },
      { ...c2, percentage: totalCount > 0 ? Math.round((c2.count / totalCount) * 100) : 0 },
      { ...c3, percentage: totalCount > 0 ? Math.round((c3.count / totalCount) * 100) : 0 },
      { ...c4, percentage: totalCount > 0 ? Math.round((c4.count / totalCount) * 100) : 0 },
    ];

    return {
      cohorts: list,
      totalSpend: total,
      kpis: {
        totalAssets: totalCount,
        primePct,
        agingAssets: policyAgingAssets,
        eolCandidates: policyEolCandidates,
      },
    };
  }, [filteredFleet, asOfDate]);

  // Asset Replacement Planning List (filtered by cohort selection and search)
  const replacementCandidates = useMemo(() => {
    let list: Asset[] = [];
    if (selectedCohortFilter === 'ALL') {
      // By default prioritize aging (>3 yrs) then rest
      list = [...cohorts[3].assets, ...cohorts[2].assets, ...cohorts[1].assets, ...cohorts[0].assets];
    } else if (selectedCohortFilter === 'OVER_5') {
      list = cohorts[3].assets;
    } else if (selectedCohortFilter === '3_TO_5') {
      list = cohorts[2].assets;
    } else if (selectedCohortFilter === '1_TO_3') {
      list = cohorts[1].assets;
    } else if (selectedCohortFilter === 'UNDER_1') {
      list = cohorts[0].assets;
    }

    return list;
  }, [cohorts, selectedCohortFilter]);

  const computeAgeYears = (acqDate?: string | null) => {
    const acq = acqDate ? new Date(acqDate).getTime() : new Date('2023-01-01').getTime();
    const ageDays = Math.max(0, Math.floor((new Date(asOfDate).getTime() - acq) / (1000 * 60 * 60 * 24)));
    return Number((ageDays / 365.25).toFixed(1));
  };

  const replacementColumns: ExtendedColumnDefinition<Asset>[] = useMemo(
    () => [
      {
        id: 'asset_number',
        label: 'Asset ID / Tag',
        accessor: (a) => `${a.asset_number} ${a.asset_tag || ''}`,
        filterType: 'text',
        minWidth: 145,
        cell: (asset) => (
          <div>
            <button
              onClick={() => onSelectAsset(asset.id)}
              className="font-mono font-bold text-indigo-600 dark:text-indigo-400 hover:underline block cursor-pointer"
            >
              {asset.asset_number}
            </button>
            {asset.asset_tag && (
              <span className="text-[10px] font-mono text-slate-400">{asset.asset_tag}</span>
            )}
          </div>
        ),
      },
      {
        id: 'name',
        label: 'Asset Name',
        accessor: (a) => a.name,
        filterType: 'text',
        minWidth: 200,
        cell: (asset) => <span className="font-semibold text-slate-900 dark:text-slate-100 max-w-xs truncate block">{asset.name}</span>,
      },
      {
        id: 'category_name',
        label: 'Category',
        accessor: (a) => a.category_name || '',
        filterType: 'select',
        minWidth: 130,
        cell: (asset) => <span className="text-slate-600 dark:text-slate-400">{asset.category_name}</span>,
      },
      {
        id: 'assigned_employee_name',
        label: 'Assigned User',
        accessor: (a) => a.assigned_employee_name || 'Unassigned',
        filterType: 'text',
        minWidth: 140,
        cell: (asset) => <span className="font-medium text-slate-800 dark:text-slate-200">{asset.assigned_employee_name || 'Unassigned'}</span>,
      },
      {
        id: 'site_name',
        label: 'Location',
        accessor: (a) => a.site_name || 'Central',
        filterType: 'select',
        minWidth: 130,
        cell: (asset) => <span className="text-slate-500 dark:text-slate-400">{asset.site_name || 'Central'}</span>,
      },
      {
        id: 'acquisition_date',
        label: 'Purchase Date',
        accessor: (a) => a.acquisition_date || '',
        filterType: 'dateRange',
        minWidth: 120,
        cell: (asset) => <span className="font-mono text-slate-600 dark:text-slate-400 tabular-nums">{asset.acquisition_date || '—'}</span>,
      },
      {
        id: 'age_years',
        label: 'Asset Age',
        accessor: (a) => computeAgeYears(a.acquisition_date),
        filterType: 'numberRange',
        minWidth: 100,
        cell: (asset) => (
          <span className="font-mono font-bold text-slate-800 dark:text-slate-200 tabular-nums">
            {computeAgeYears(asset.acquisition_date).toFixed(1)} yrs
          </span>
        ),
      },
      {
        id: 'acquisition_cost',
        label: 'Acquisition Cost',
        accessor: (a) => Number(a.acquisition_cost) || 0,
        filterType: 'numberRange',
        align: 'right',
        minWidth: 130,
        cell: (asset) => <span className="font-mono text-slate-800 dark:text-slate-200 tabular-nums">{formatINR(asset.acquisition_cost)}</span>,
      },
      {
        id: 'vintage_band',
        label: 'Lifecycle Policy Band',
        accessor: (a) => evaluateAssetLifecycle(a, asOfDate).lifecycleBandLabel,
        filterType: 'select',
        minWidth: 160,
        cell: (asset) => {
          const lc = evaluateAssetLifecycle(asset, asOfDate);
          const toneClass =
            lc.lifecycleStatus === 'EOL_OVERDUE'
              ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70'
              : lc.lifecycleStatus === 'EOL_IMMINENT'
              ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70'
              : lc.lifecycleStatus === 'LEASED_CONTRACT'
              ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70'
              : lc.lifecycleStatus === 'EOL_UPCOMING'
              ? 'bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300 border border-sky-200 dark:border-sky-800/70'
              : 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70';
          return (
            <div className="space-y-0.5">
              <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${toneClass}`}>
                {lc.lifecycleBandLabel}
              </span>
              {!lc.isLeasedOrRented && (
                <div className="text-[10px] font-mono text-slate-400">
                  {lc.elapsedPercent}% of {lc.usefulLifeMonths}m life
                </div>
              )}
            </div>
          );
        },
      },
      ...(canPlanReplacement
        ? [
            {
              id: 'action',
              label: 'Action',
              accessor: () => '',
              sortable: false,
              align: 'right' as const,
              minWidth: 195,
              cell: (asset: Asset) => (
                <button
                  onClick={() => handleOpenPlanModal(asset)}
                  className="px-2.5 py-1 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 rounded-md font-semibold text-[11px] border border-indigo-200 dark:border-indigo-800/70 transition cursor-pointer"
                >
                  Initiate Replacement Planning
                </button>
              ),
            },
          ]
        : []),
    ],
    [asOfDate, canPlanReplacement]
  );

  // Centralized CSV Export Action
  const handleExportCsv = () => {
    exportToCsv({
      data: replacementCandidates,
      filename: `Asset_Age_Lifecycle_Report_${asOfDate}.csv`,
      columns: [
        { header: 'Asset ID', accessor: (a) => a.id },
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Tag', accessor: (a) => a.asset_tag || '' },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Assigned User', accessor: (a) => a.assigned_employee_name || 'Unassigned' },
        { header: 'Facility / Site', accessor: (a) => a.site_name || '' },
        { header: 'Purchase Date', accessor: (a) => a.acquisition_date || '' },
        {
          header: 'Asset Age (Years)',
          accessor: (a) => {
            const acq = a.acquisition_date ? new Date(a.acquisition_date).getTime() : new Date('2023-01-01').getTime();
            const ageDays = Math.max(0, Math.floor((new Date(asOfDate).getTime() - acq) / (1000 * 60 * 60 * 24)));
            return (ageDays / 365.25).toFixed(1);
          },
        },
        { header: 'Acquisition Cost (INR)', accessor: (a) => Number(a.acquisition_cost || 0).toFixed(2) },
        { header: 'Condition', accessor: (a) => a.condition_code || 'GOOD' },
        { header: 'Lifecycle Status', accessor: (a) => a.status },
      ],
    });
  };

  const handleOpenPlanModal = (asset: Asset) => {
    setPlanningAsset(asset);
    setBudgetEstimate(String(Math.round(Number(asset.acquisition_cost) * 1.15 || 50000)));
    setReplacementType('DIRECT_REFRESH');
    setReplacementPriority('HIGH');
    setPlanningNotes(`Target replacement planning initiated on ${asOfDate}. Asset vintage requires planned refresh.`);
  };

  const handleSaveReplacementPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planningAsset) return;
    try {
      setIsSubmittingPlan(true);
      await fetchJson(`/api/assets/${planningAsset.id}/maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service_notes: `[Replacement Planning] Type: ${replacementType}, Priority: ${replacementPriority}, Estimated Budget: INR ${budgetEstimate}. Notes: ${planningNotes}`,
        }),
      });

      appToast.success(`Replacement requisition initiated for ${planningAsset.asset_number}.`);
      setPlanningAsset(null);
    } catch (err: any) {
      appToast.error(`Failed to save replacement plan: ${err.message}`);
    } finally {
      setIsSubmittingPlan(false);
    }
  };

  return (
    <div className="space-y-6">

      {/* Section Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
            <Hourglass className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">Asset Age & Lifecycle Dashboard</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Strategic fleet vintage tracking, cohort distribution analytics, and actionable replacement planning
            </p>
          </div>
        </div>
      </div>

      {/* A. KPI SUMMARY (4 Cards) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Total Assets */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Assets</span>
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
              <Layers className="w-4 h-4" />
            </div>
          </div>
          <div>
            <div className="text-3xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">{kpis.totalAssets}</div>
            <div className="text-xs text-slate-400 mt-1">Filtered active hardware portfolio</div>
          </div>
        </div>

        {/* Prime Operational % */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Prime Operational %</span>
            <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
              <ShieldCheck className="w-4 h-4" />
            </div>
          </div>
          <div>
            <div className="text-3xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono">{kpis.primePct}%</div>
            <div className="text-xs text-slate-400 mt-1">Fleet aged less than 3 years</div>
          </div>
        </div>

        {/* Aging Assets */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Aging Assets</span>
            <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/45 text-amber-600 dark:text-amber-400 flex items-center justify-center">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div>
            <div className="text-3xl font-extrabold text-amber-600 dark:text-amber-400 font-mono">{kpis.agingAssets}</div>
            <div className="text-xs text-slate-400 mt-1">Assets in 3–5 year lifecycle band</div>
          </div>
        </div>

        {/* EOL Candidates */}
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between">
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">EOL Candidates</span>
            <div className="w-8 h-8 rounded-lg bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400 flex items-center justify-center">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </div>
          <div>
            <div className="text-3xl font-extrabold text-rose-600 dark:text-rose-400 font-mono tabular-nums">{kpis.eolCandidates}</div>
            <div className="text-xs text-slate-400 mt-1">Policy EOL overdue or imminent (by category useful life)</div>
          </div>
        </div>
      </div>

      {/* D. INTERACTIVE FILTER TOOLBAR */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 font-semibold">
            <Filter className="w-3.5 h-3.5 text-slate-400" />
            <span>Filters:</span>
          </div>

          {/* Category Filter */}
          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))}
            className="px-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg font-medium focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
          >
            <option value="ALL">All Categories ({activeFleet.length})</option>
            {distinctCategories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          {/* Site Filter */}
          <select
            value={selectedSite}
            onChange={(e) => setSelectedSite(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))}
            className="px-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg font-medium focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
          >
            <option value="ALL">All Facilities / Sites</option>
            {distinctSites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>

          {(selectedCategory !== 'ALL' || selectedSite !== 'ALL') && (
            <button
              onClick={() => {
                setSelectedCategory('ALL');
                setSelectedSite('ALL');
              }}
              className="text-xs text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 font-semibold flex items-center gap-1"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset Filters</span>
            </button>
          )}
        </div>

        {/* Unified CSV Export */}
        <button
          onClick={handleExportCsv}
          className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold shadow-xs transition cursor-pointer self-start md:self-auto"
          title="Download complete age & lifecycle cohort data in Excel-ready CSV"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export CSV</span>
        </button>
      </div>

      {/* B. AGE-WISE LIFECYCLE COHORT CARDS (4 Visual Brackets) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {cohorts.map((cohort) => {
          const isSelected = selectedCohortFilter === cohort.id;
          return (
            <div
              key={cohort.id}
              onClick={() => setSelectedCohortFilter(isSelected ? 'ALL' : (cohort.id as any))}
              className={`p-5 rounded-2xl border transition flex flex-col justify-between cursor-pointer ${
                isSelected
                  ? 'bg-indigo-50/50 dark:bg-indigo-950/40 border-indigo-600 shadow-md ring-2 ring-indigo-500/20'
                  : 'bg-white dark:bg-slate-900 hover:bg-slate-50/80 dark:hover:bg-slate-800/70 border-slate-200 dark:border-slate-800 shadow-xs'
              }`}
            >
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className={`font-bold text-sm ${isSelected ? 'text-indigo-900 dark:text-indigo-200' : 'text-slate-900 dark:text-slate-100'}`}>
                    {cohort.label}
                  </span>
                  <span className="w-3 h-3 rounded-full" style={{ backgroundColor: cohort.color }}></span>
                </div>
                <div className="text-xs mb-3 text-slate-500 dark:text-slate-400">
                  {cohort.id === 'UNDER_1' && 'New Active Deployments'}
                  {cohort.id === '1_TO_3' && 'Prime Operational Fleet'}
                  {cohort.id === '3_TO_5' && 'Aging / Planned Refresh'}
                  {cohort.id === 'OVER_5' && 'End-of-Life / Scrap Candidates'}
                </div>

                <div className="flex items-baseline gap-2">
                  <span className="text-3xl font-extrabold font-mono text-slate-900 dark:text-slate-100 tabular-nums">
                    {cohort.count}
                  </span>
                  <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    units ({cohort.percentage}%)
                  </span>
                </div>

                {/* Progress bar */}
                <div className="w-full h-2 rounded-full my-3 overflow-hidden bg-slate-100 dark:bg-slate-800">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${cohort.percentage}%`,
                      backgroundColor: cohort.color,
                    }}
                  ></div>
                </div>
              </div>

              <div className={`pt-3 border-t text-xs flex items-center justify-between ${
                isSelected ? 'border-indigo-200 dark:border-indigo-800/70 text-indigo-700 dark:text-indigo-300' : 'border-slate-100 dark:border-slate-800 text-slate-500 dark:text-slate-400'
              }`}>
                <span>Capital Spend:</span>
                <span className="font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatINR(cohort.cost)}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {/* C. FLEET VINTAGE COMPOSITION (Multi-Colour Horizontal Meter) */}
      <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-3">
        <div className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-300 font-bold flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span>Fleet Vintage Composition</span>
            <span className="text-slate-400 font-normal">({filteredFleet.length} Total Units)</span>
          </div>
          <span className="font-mono text-slate-500 dark:text-slate-400">
            Total Capital Value: <strong className="text-slate-800 dark:text-slate-200">{formatINR(totalSpend)}</strong>
          </span>
        </div>

        <div className="w-full h-4 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden flex shadow-inner">
          {cohorts.map((c) => {
            if (c.percentage === 0) return null;
            return (
              <div
                key={c.id}
                style={{
                  width: `${c.percentage}%`,
                  backgroundColor: c.color,
                }}
                title={`${c.label}: ${c.count} units (${c.percentage}%) - ${formatINR(c.cost)}`}
                className="h-full first:rounded-l-full last:rounded-r-full transition-all"
              ></div>
            );
          })}
        </div>

        <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 pt-1 flex-wrap gap-3">
          {cohorts.map((c) => (
            <div
              key={c.id}
              onClick={() => setSelectedCohortFilter(c.id as any)}
              className="flex items-center gap-1.5 cursor-pointer hover:opacity-80"
            >
              <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: c.color }}></span>
              <span className="font-medium">{c.label}:</span>
              <strong className="font-mono text-slate-800 dark:text-slate-200">{c.count}</strong>
              <span className="text-slate-400">({c.percentage}%)</span>
            </div>
          ))}
          {selectedCohortFilter !== 'ALL' && (
            <button
              onClick={() => setSelectedCohortFilter('ALL')}
              className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline font-semibold"
            >
              Show All Cohorts
            </button>
          )}
        </div>
      </div>

      {/* E. ASSET REPLACEMENT PLANNING (InAssetDataGrid) */}
      <div className="space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">Asset Replacement Planning</h3>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70 text-[10px] font-mono font-bold">
                {replacementCandidates.length} Candidates
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Equipment identified for lifecycle refresh, vendor lease return, or scrap decommissioning.
            </p>
          </div>
        </div>

        <InAssetDataGrid
          moduleKey="lifecycle_replacement_candidates"
          userId={currentUser?.id}
          data={replacementCandidates}
          columns={replacementColumns}
          keyField="id"
          defaultSortField="age_years"
          defaultSortDirection="desc"
          onExportCsv={handleExportCsv}
          searchPlaceholder="Search replacement candidates by tag, model, user, site..."
          emptyMessage="No assets found in the selected cohort or filter criteria."
        />
      </div>

      {/* Replacement Planning Action Modal */}
      {planningAsset && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-800/60">
              <div className="flex items-center gap-2">
                <FileText className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">Initiate Replacement Planning</h3>
              </div>
              <button onClick={() => setPlanningAsset(null)} className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveReplacementPlan} className="p-5 space-y-4 text-xs">
              <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                <div className="font-mono font-bold text-indigo-600 dark:text-indigo-400 text-sm">{planningAsset.asset_number}</div>
                <div className="font-semibold text-slate-800 dark:text-slate-200">{planningAsset.name}</div>
                <div className="text-slate-500 dark:text-slate-400 text-[11px] mt-0.5">
                  Custodian: {planningAsset.assigned_employee_name || 'Unassigned'} • Site: {planningAsset.site_name}
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Requisition Strategy</label>
                <select
                  value={replacementType}
                  onChange={(e) => setReplacementType(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 font-medium"
                >
                  <option value="DIRECT_REFRESH">Direct Hardware Refresh (New Model)</option>
                  <option value="LEASE_BUYBACK">Lease Return & Upgrade</option>
                  <option value="DECOMMISSION_SCRAP">Decommission & Retire to Scrap</option>
                  <option value="TRANSFER_SECONDARY">Reassign to Low-Demand Task</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Planning Priority</label>
                <select
                  value={replacementPriority}
                  onChange={(e) => setReplacementPriority(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 font-medium"
                >
                  <option value="CRITICAL">Critical (Immediate Operational Risk)</option>
                  <option value="HIGH">High (Next Financial Quarter)</option>
                  <option value="MEDIUM">Medium (Annual Budget Cycle)</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                  Budget Allocation Estimate
                </label>
                <CurrencyInput
                  currencyCode="INR"
                  value={budgetEstimate}
                  onChange={(e) => setBudgetEstimate(e.target.value)}
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Replacement Justification & Notes</label>
                <textarea
                  rows={3}
                  value={planningNotes}
                  onChange={(e) => setPlanningNotes(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setPlanningAsset(null)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingPlan}
                  className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold transition flex items-center gap-1.5 shadow-xs"
                >
                  {isSubmittingPlan && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>Record Requisition</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
