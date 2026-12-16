import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  TrendingUp,
  Layers,
  Laptop,
  Factory,
  Landmark,
  SlidersHorizontal,
  RotateCcw,
  Download,
  ShieldCheck,
  CalendarClock,
  RefreshCw,
  Target,
  Plus,
  ExternalLink,
  Sparkles,
  ArrowUpRight,
  FileSpreadsheet,
  Calculator,
  LockKeyhole,
  AlertTriangle,
  Printer,
  ListPlus,
  Pencil,
  Scale,
} from 'lucide-react';
import {
  Department,
  InAssetAppId,
  Site,
  User,
} from '../types/inasset.ts';
import {
  BudgetDepartmentVariance,
  BudgetDomainFilter,
  BudgetForecastItem,
  BudgetForecastResponse,
  BudgetRefreshItem,
  BudgetRenewalCalendarItem,
  ItamYoyProcurementResponse,
} from '../types/itamEam.ts';
import { fetchJson } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { InAssetPageHeader, InAssetPageTab } from '../components/layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { BudgetForecastCharts, formatBudgetINR } from '../components/budget/BudgetForecastCharts.tsx';
import { ItamYoyProcurementChart } from '../components/itam/ItamYoyProcurementChart.tsx';
import { BudgetTargetModal } from '../components/budget/BudgetTargetModal.tsx';
import { BudgetForecastItemModal } from '../components/budget/BudgetForecastItemModal.tsx';
import { BudgetPrintReportModal } from '../components/budget/BudgetPrintReportModal.tsx';
import { CapexControlGovernancePanel } from '../components/budget/CapexControlGovernancePanel.tsx';
import { StatutoryRuleTrigger } from '../components/help/StatutoryRuleTrigger.tsx';

interface BudgetForecastViewProps {
  currentUser: User;
  selectedCompanyId: number | null;
  asOfDate: string;
  departments: Department[];
  sites: Site[];
  initialDomain?: BudgetDomainFilter;
  onSelectAsset: (assetId: number) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onOpenContracts?: () => void;
}

type ForecastSubTab = 'overview' | 'items' | 'refresh' | 'renewals' | 'targets' | 'capex-governance';

const FISCAL_YEARS = [
  { id: '2026-27', label: 'FY 2026-27 (Active)' },
  { id: '2027-28', label: 'FY 2027-28 (Next Plan)' },
  { id: '2028-29', label: 'FY 2028-29 (Outlook)' },
];

export const BudgetForecastView: React.FC<BudgetForecastViewProps> = ({
  currentUser,
  selectedCompanyId,
  asOfDate,
  departments,
  sites,
  initialDomain = 'ALL',
  onSelectAsset,
  onOpenApp,
  onOpenContracts,
}) => {
  const [domain, setDomain] = useState<BudgetDomainFilter>(initialDomain);
  const [fiscalYear, setFiscalYear] = useState<string>('2026-27');
  const [subTab, setSubTab] = useState<ForecastSubTab>('overview');

  // What-If Scenario Controls
  const [itamRefreshYears, setItamRefreshYears] = useState<number>(4);
  const [eamRefreshYears, setEamRefreshYears] = useState<number>(10);
  const [escalationPct, setEscalationPct] = useState<number>(7);
  const [headcountGrowth, setHeadcountGrowth] = useState<number>(0);

  const [forecast, setForecast] = useState<BudgetForecastResponse | null>(null);
  const [yoyItam, setYoyItam] = useState<ItamYoyProcurementResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Target Modal state
  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [editingTarget, setEditingTarget] = useState<BudgetDepartmentVariance | null>(null);

  // Custom Forecast Item & Print Report Modal state
  const [itemModalOpen, setItemModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<BudgetForecastItem | null>(null);
  const [printModalOpen, setPrintModalOpen] = useState(false);

  const canEditTargets = ['Administrator', 'AssetManager', 'Finance'].includes(currentUser.role_code);

  useEffect(() => {
    setDomain(initialDomain);
  }, [initialDomain]);

  const loadForecast = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (selectedCompanyId) params.set('company_id', String(selectedCompanyId));
      params.set('fiscal_year', fiscalYear);
      params.set('domain', domain);
      params.set('itam_refresh_years', String(itamRefreshYears));
      params.set('eam_refresh_years', String(eamRefreshYears));
      params.set('escalation_pct', String(escalationPct));
      params.set('headcount_growth', String(headcountGrowth));

      const data = await fetchJson<BudgetForecastResponse>(`/api/budget/forecast?${params.toString()}`);
      setForecast(data);

      if (domain === 'ITAM' || domain === 'ALL') {
        const yoyQs = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
        fetchJson<ItamYoyProcurementResponse>(`/api/itam/yoy-procurement${yoyQs}`)
          .then(setYoyItam)
          .catch(() => setYoyItam(null));
      } else {
        setYoyItam(null);
      }
    } catch (err: any) {
      setError(err.message || 'Unable to load budget forecast');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, fiscalYear, domain, itamRefreshYears, eamRefreshYears, escalationPct, headcountGrowth]);

  useEffect(() => {
    loadForecast();
  }, [loadForecast]);

  const handleResetScenario = () => {
    setItamRefreshYears(4);
    setEamRefreshYears(10);
    setEscalationPct(7);
    setHeadcountGrowth(0);
  };

  const handleExportSummaryCsv = () => {
    if (!forecast) return;
    exportToCsv({
      filename: `InAsset_Budget_CashFlow_FY${forecast.fiscal_year}_${forecast.domain}`,
      data: forecast.monthly_cashflow,
      columns: [
        { header: 'Month', accessor: (m) => m.label },
        { header: 'Quarter', accessor: (m) => m.quarter },
        { header: 'Refresh CapEx', accessor: (m) => m.hw_refresh_capex },
        { header: 'New Hire CapEx', accessor: (m) => m.new_hire_capex },
        { header: 'Planned CapEx Projects', accessor: (m) => m.custom_capex || 0 },
        { header: 'Cloud IaaS OpEx', accessor: (m) => m.cloud_iaas_opex },
        { header: 'SaaS / SAM OpEx', accessor: (m) => m.saas_sam_opex },
        { header: 'WAN / ISP OpEx', accessor: (m) => m.wan_links_opex },
        { header: 'Master AMC / SLA OpEx', accessor: (m) => m.master_amc_opex },
        { header: 'Equipment Lease OpEx', accessor: (m) => m.equipment_lease_opex },
        { header: 'EAM MRO OpEx', accessor: (m) => m.eam_mro_opex },
        { header: 'Planned OpEx Initiatives', accessor: (m) => m.custom_opex || 0 },
        { header: 'Total CapEx', accessor: (m) => m.total_capex },
        { header: 'Total OpEx', accessor: (m) => m.total_opex },
        { header: 'Total Cash Outflow', accessor: (m) => m.total_outflow },
      ],
    });
  };

  const handleExportCustomItemsCsv = () => {
    if (!forecast) return;
    exportToCsv({
      filename: `Planned_Forecast_Items_FY${forecast.fiscal_year}_${forecast.domain}`,
      data: forecast.custom_items || [],
      columns: [
        { header: 'Title', accessor: (r) => r.title },
        { header: 'Domain', accessor: (r) => r.asset_domain },
        { header: 'Expense Type', accessor: (r) => r.expense_type },
        { header: 'Category', accessor: (r) => r.category },
        { header: 'Department', accessor: (r) => r.department_name || 'Unallocated' },
        { header: 'Site', accessor: (r) => r.site_name || 'All Sites' },
        { header: 'Start Month', accessor: (r) => r.planned_month },
        { header: 'Billing Cadence', accessor: (r) => r.billing_cycle },
        { header: 'Quantity', accessor: (r) => r.quantity },
        { header: 'Unit Cost (INR)', accessor: (r) => r.unit_cost },
        { header: 'Cycle Amount (INR)', accessor: (r) => r.amount },
        { header: `FY ${forecast.fiscal_year} Total (INR)`, accessor: (r) => r.fy_total_impact ?? r.scheduled_fy_total ?? r.amount },
        { header: 'Priority', accessor: (r) => r.priority },
        { header: 'Approval Status', accessor: (r) => r.approval_status },
      ],
    });
  };

  const handleExportRefreshCsv = () => {
    if (!forecast) return;
    exportToCsv({
      filename: `Refresh_CapEx_Pipeline_FY${forecast.fiscal_year}_${forecast.domain}`,
      data: forecast.refresh_pipeline,
      columns: [
        { header: 'Domain', accessor: (r) => r.asset_domain },
        { header: 'Asset #', accessor: (r) => r.asset_number },
        { header: 'Asset Name', accessor: (r) => r.name },
        { header: 'Category', accessor: (r) => r.category_name },
        { header: 'Department', accessor: (r) => r.department_name },
        { header: 'Site', accessor: (r) => r.site_name },
        { header: 'Priority', accessor: (r) => r.priority },
        { header: 'Target Month', accessor: (r) => `${r.target_quarter} ${r.target_month_label}` },
        { header: 'Due Date', accessor: (r) => r.refresh_due_date },
        { header: 'Age (Years)', accessor: (r) => r.age_years },
        { header: 'Est. Book NBV (INR)', accessor: (r) => r.estimated_nbv },
        { header: 'Replacement CapEx (INR)', accessor: (r) => r.replacement_cost },
      ],
    });
  };

  const handleExportRenewalsCsv = () => {
    if (!forecast) return;
    exportToCsv({
      filename: `Renewal_Lease_Calendar_FY${forecast.fiscal_year}_${forecast.domain}`,
      data: forecast.renewal_calendar,
      columns: [
        { header: 'Domain', accessor: (r) => r.asset_domain },
        { header: 'Reference #', accessor: (r) => r.reference_number },
        { header: 'Title', accessor: (r) => r.title },
        { header: 'Action Type', accessor: (r) => r.action_label },
        { header: 'Vendor / Provider', accessor: (r) => r.vendor_name },
        { header: 'Site / Bandwidth', accessor: (r) => r.bandwidth || r.site_name },
        { header: 'Billing Cycle', accessor: (r) => r.billing_cycle },
        { header: 'Recurring Cost (INR)', accessor: (r) => r.recurring_cost },
        { header: 'End Date', accessor: (r) => r.end_date },
        { header: 'Notice Deadline', accessor: (r) => r.notice_deadline_date },
        { header: `FY ${forecast.fiscal_year} Forecast (INR)`, accessor: (r) => r.forecast_fy_cost },
      ],
    });
  };

  const handleExportTargetsCsv = () => {
    if (!forecast) return;
    exportToCsv({
      filename: `Department_Budget_Variance_FY${forecast.fiscal_year}_${forecast.domain}`,
      data: forecast.department_variances,
      columns: [
        { header: 'Domain', accessor: (r) => r.asset_domain },
        { header: 'Department', accessor: (r) => r.department_name },
        { header: 'Site', accessor: (r) => r.site_name },
        { header: 'CapEx Budget (INR)', accessor: (r) => r.capex_budget },
        { header: 'CapEx Forecast (INR)', accessor: (r) => r.capex_forecast },
        { header: 'OpEx Budget (INR)', accessor: (r) => r.opex_budget },
        { header: 'OpEx Forecast (INR)', accessor: (r) => r.opex_forecast },
        { header: 'Total Approved Budget (INR)', accessor: (r) => r.total_budget },
        { header: 'Total Forecast (INR)', accessor: (r) => r.total_forecast },
        { header: 'Variance (INR)', accessor: (r) => r.variance },
        { header: 'Status', accessor: (r) => r.status },
      ],
    });
  };

  // Domain Segregation Tabs in Header
  const domainTabs: InAssetPageTab[] = useMemo(
    () => [
      {
        id: 'ALL',
        label: 'Consolidated (ITAM + EAM)',
        icon: Layers,
        count: forecast ? formatBudgetINR(forecast.domain_rollup.itam.total + forecast.domain_rollup.eam.total, true) : undefined,
      },
      {
        id: 'ITAM',
        label: 'ITAM Budget & Forecast',
        icon: Laptop,
        count: forecast ? formatBudgetINR(forecast.domain_rollup.itam.total, true) : undefined,
      },
      {
        id: 'EAM',
        label: 'EAM Budget & Forecast',
        icon: Factory,
        count: forecast ? formatBudgetINR(forecast.domain_rollup.eam.total, true) : undefined,
      },
    ],
    [forecast]
  );

  // Planned Custom Forecast Items Columns
  const customItemColumns = useMemo<ExtendedColumnDefinition<BudgetForecastItem>[]>(
    () => [
      {
        id: 'title',
        label: 'Planned Initiative / Item',
        accessor: (r) => r.title,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div>
            <div className="flex items-center gap-1.5 flex-wrap">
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
                className={`px-1.5 py-0.5 text-[10px] font-bold rounded border ${
                  r.expense_type === 'CAPEX'
                    ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800'
                    : 'bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-800'
                }`}
              >
                {r.expense_type}
              </span>
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                {r.title}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-[300px]">
              {r.description || r.category.replace(/_/g, ' ')}
            </div>
          </div>
        ),
      },
      {
        id: 'department_name',
        label: 'Department & Site',
        accessor: (r) => r.department_name || 'Unallocated',
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div className="text-xs">
            <div className="font-medium text-slate-800 dark:text-slate-200">
              {r.department_name || 'Unallocated'}
            </div>
            <div className="text-[11px] text-slate-400">{r.site_name || 'All Sites'}</div>
          </div>
        ),
      },
      {
        id: 'planned_month',
        label: 'Schedule & Cadence',
        accessor: (r) => r.planned_month,
        sortable: true,
        cell: (r) => (
          <div className="font-mono text-xs tabular-nums">
            <div className="font-semibold text-slate-800 dark:text-slate-200">{r.planned_month}</div>
            <div className="text-[10px] text-slate-400">
              {r.billing_cycle.replace(/_/g, ' ')}
            </div>
          </div>
        ),
      },
      {
        id: 'quantity',
        label: 'Qty × Unit Cost',
        accessor: (r) => r.amount,
        sortable: true,
        cell: (r) => (
          <div className="font-mono text-xs tabular-nums">
            <div className="text-slate-800 dark:text-slate-200">
              {r.quantity} × {formatBudgetINR(r.unit_cost, true)}
            </div>
            <div className="text-[10px] text-slate-400">
              {formatBudgetINR(r.amount, true)}/cycle
            </div>
          </div>
        ),
      },
      {
        id: 'approval_status',
        label: 'Priority & Status',
        accessor: (r) => r.approval_status,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Approved', value: 'APPROVED' },
          { label: 'Proposed', value: 'PROPOSED' },
          { label: 'Draft', value: 'DRAFT' },
          { label: 'Deferred (Excluded)', value: 'DEFERRED' },
        ],
        cell: (r) => (
          <div className="flex flex-col gap-1 items-start">
            <span
              className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                r.approval_status === 'APPROVED'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                  : r.approval_status === 'PROPOSED'
                  ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800'
                  : r.approval_status === 'DEFERRED'
                  ? 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                  : 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
              }`}
            >
              {r.approval_status}
            </span>
            <span className="text-[10px] text-slate-400 font-semibold">{r.priority} Priority</span>
          </div>
        ),
      },
      {
        id: 'fy_total_impact',
        label: `FY ${fiscalYear} Impact`,
        accessor: (r) => r.fy_total_impact ?? r.scheduled_fy_total ?? r.amount,
        sortable: true,
        align: 'right',
        cell: (r) => (
          <div className="text-right font-mono tabular-nums">
            <div
              className={`text-xs font-bold ${
                r.approval_status === 'DEFERRED'
                  ? 'line-through text-slate-400'
                  : r.expense_type === 'CAPEX'
                  ? 'text-indigo-700 dark:text-indigo-300'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {formatBudgetINR(r.scheduled_fy_total ?? r.amount)}
            </div>
            {r.approval_status === 'DEFERRED' ? (
              <div className="text-[10px] text-slate-400">Excluded from totals</div>
            ) : r.occurrences_in_fy > 1 ? (
              <div className="text-[10px] text-slate-400">{r.occurrences_in_fy}× in FY</div>
            ) : null}
          </div>
        ),
      },
      {
        id: 'actions',
        label: 'Action',
        accessor: (r) => r.id,
        sortable: false,
        align: 'right',
        cell: (r) =>
          canEditTargets ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditingItem(r);
                setItemModalOpen(true);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
            >
              <Pencil className="w-3 h-3" />
              <span>Edit</span>
            </button>
          ) : (
            <span className="text-[11px] text-slate-400">View</span>
          ),
      },
    ],
    [fiscalYear, canEditTargets]
  );

  // Refresh CapEx Pipeline Columns
  const refreshColumns = useMemo<ExtendedColumnDefinition<BudgetRefreshItem>[]>(
    () => [
      {
        id: 'asset_number',
        label: 'Asset #',
        accessor: (r) => r.asset_number,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div className="flex items-center gap-2">
            <span
              className={`px-1.5 py-0.5 text-[10px] font-bold rounded ${
                r.asset_domain === 'ITAM'
                  ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                  : 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
              }`}
            >
              {r.asset_domain}
            </span>
            <span className="font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400">
              {r.asset_number}
            </span>
          </div>
        ),
      },
      {
        id: 'name',
        label: 'Asset Name',
        accessor: (r) => r.name,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div>
            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">{r.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {r.category_name} · {r.department_name}
            </div>
          </div>
        ),
      },
      {
        id: 'priority',
        label: 'Refresh Window',
        accessor: (r) => r.priority,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Overdue Backlog', value: 'OVERDUE_BACKLOG' },
          { label: 'Scheduled in FY', value: 'SCHEDULED_IN_FY' },
        ],
        cell: (r) => (
          <div>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold ${
                r.priority === 'OVERDUE_BACKLOG'
                  ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70'
                  : 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70'
              }`}
            >
              {r.priority === 'OVERDUE_BACKLOG' ? 'Overdue Backlog' : `${r.target_quarter} · ${r.target_month_label}`}
            </span>
            <div className="text-[10px] text-slate-400 mt-0.5 font-mono">Due {r.refresh_due_date}</div>
          </div>
        ),
      },
      {
        id: 'age_years',
        label: 'Age / Policy',
        accessor: (r) => r.age_years,
        sortable: true,
        cell: (r) => (
          <span className="font-mono text-xs tabular-nums text-slate-700 dark:text-slate-300">
            {r.age_years.toFixed(1)} yrs <span className="text-slate-400">/ {r.refresh_policy_years}y</span>
          </span>
        ),
      },
      {
        id: 'estimated_nbv',
        label: 'Est. Book NBV',
        accessor: (r) => r.estimated_nbv,
        sortable: true,
        cell: (r) => (
          <span className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">
            {formatBudgetINR(r.estimated_nbv)}
          </span>
        ),
      },
      {
        id: 'replacement_cost',
        label: 'Forecast CapEx',
        accessor: (r) => r.replacement_cost,
        sortable: true,
        cell: (r) => (
          <span className="font-mono text-xs font-bold tabular-nums text-indigo-700 dark:text-indigo-300">
            {formatBudgetINR(r.replacement_cost)}
          </span>
        ),
      },
    ],
    []
  );

  // Renewal & Lease Return Calendar Columns
  const renewalColumns = useMemo<ExtendedColumnDefinition<BudgetRenewalCalendarItem>[]>(
    () => [
      {
        id: 'reference_number',
        label: 'Contract / Pool',
        accessor: (r) => r.reference_number,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div>
            <div className="flex items-center gap-1.5">
              <span
                className={`px-1.5 py-0.5 text-[10px] font-bold rounded ${
                  r.asset_domain === 'ITAM'
                    ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                    : 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                }`}
              >
                {r.asset_domain}
              </span>
              <span className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                {r.reference_number}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-[240px]">
              {r.title}
            </div>
          </div>
        ),
      },
      {
        id: 'action_type',
        label: 'Renewal / Action Type',
        accessor: (r) => r.action_label,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Lease Return / Renewal', value: 'Lease Return / Renewal' },
          { label: 'WAN / ISP Circuit Renewal', value: 'WAN / ISP Circuit Renewal' },
          { label: 'Cloud IaaS Cap Review', value: 'Cloud IaaS Cap Review' },
          { label: 'Master AMC / SLA Renewal', value: 'Master AMC / SLA Renewal' },
          { label: 'Software EA / SaaS Renewal', value: 'Software EA / SaaS Renewal' },
          { label: 'SAM Seat Pool Renewal', value: 'SAM Seat Pool Renewal' },
        ],
        cell: (r) => {
          const isLease = r.action_type === 'LEASE_RETURN_RENEWAL';
          const isWan = r.action_type === 'WAN_RENEWAL';
          const isCloud = r.action_type === 'CLOUD_BUDGET_REVIEW';
          return (
            <div>
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                  isLease
                    ? 'bg-violet-50 dark:bg-violet-950/50 text-violet-700 dark:text-violet-300 border-violet-200 dark:border-violet-800'
                    : isWan
                    ? 'bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-800'
                    : isCloud
                    ? 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                    : 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                }`}
              >
                {r.action_label}
              </span>
              {r.linked_asset_count > 0 && (
                <div className="text-[10px] text-slate-400 mt-0.5">
                  {isLease
                    ? `${r.linked_asset_count} rented devices (return/extend)`
                    : r.source_type === 'SAM_LICENSE'
                    ? `${r.linked_asset_count} allocated seats`
                    : `${r.linked_asset_count} covered assets`}
                </div>
              )}
            </div>
          );
        },
      },
      {
        id: 'vendor_name',
        label: 'Provider / Vendor',
        accessor: (r) => r.vendor_name,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div className="text-xs">
            <div className="font-medium text-slate-800 dark:text-slate-200">{r.vendor_name}</div>
            <div className="text-[11px] text-slate-400">
              {r.bandwidth ? `${r.bandwidth} · ${r.link_role || 'Circuit'}` : r.site_name}
            </div>
          </div>
        ),
      },
      {
        id: 'billing_cycle',
        label: 'Billing Cycle',
        accessor: (r) => r.billing_cycle,
        sortable: true,
        cell: (r) => (
          <div className="text-xs font-mono">
            <div className="font-semibold text-slate-800 dark:text-slate-200">{r.billing_cycle}</div>
            <div className="text-[11px] text-slate-400 tabular-nums">
              {formatBudgetINR(r.recurring_cost, true)}/cycle
            </div>
          </div>
        ),
      },
      {
        id: 'end_date',
        label: 'Expiry & Notice By',
        accessor: (r) => r.end_date,
        sortable: true,
        cell: (r) => (
          <div className="text-xs font-mono tabular-nums">
            <div className="font-semibold text-slate-900 dark:text-slate-100">{r.end_date}</div>
            <div className="text-[10px] text-amber-700 dark:text-amber-400">
              Notice: {r.notice_deadline_date} ({r.notice_period_days}d)
            </div>
          </div>
        ),
      },
      {
        id: 'forecast_fy_cost',
        label: `FY ${fiscalYear} Forecast`,
        accessor: (r) => r.forecast_fy_cost,
        sortable: true,
        cell: (r) => (
          <div className="text-right font-mono tabular-nums">
            <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
              {formatBudgetINR(r.forecast_fy_cost)}
            </div>
            <div className="text-[10px] text-slate-400">
              Base: {formatBudgetINR(r.current_annual_cost, true)}/yr
            </div>
          </div>
        ),
      },
    ],
    [fiscalYear]
  );

  // Department Budget vs. Forecast Columns
  const varianceColumns = useMemo<ExtendedColumnDefinition<BudgetDepartmentVariance>[]>(
    () => [
      {
        id: 'department_name',
        label: 'Department & Domain',
        accessor: (r) => r.department_name,
        sortable: true,
        filterType: 'text',
        cell: (r) => (
          <div className="flex items-center gap-2">
            <span
              className={`px-1.5 py-0.5 text-[10px] font-bold rounded ${
                r.asset_domain === 'ITAM'
                  ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                  : 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
              }`}
            >
              {r.asset_domain}
            </span>
            <div>
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                {r.department_name}
              </div>
              <div className="text-[10px] text-slate-400">{r.site_name}</div>
            </div>
          </div>
        ),
      },
      {
        id: 'capex_budget',
        label: 'CapEx (Budget / Forecast)',
        accessor: (r) => r.capex_forecast,
        sortable: true,
        cell: (r) => (
          <div className="font-mono text-xs tabular-nums">
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              {formatBudgetINR(r.capex_forecast, true)}
            </div>
            <div className="text-[10px] text-slate-400">
              Target: {formatBudgetINR(r.capex_budget, true)}
            </div>
          </div>
        ),
      },
      {
        id: 'opex_budget',
        label: 'OpEx (Budget / Forecast)',
        accessor: (r) => r.opex_forecast,
        sortable: true,
        cell: (r) => (
          <div className="font-mono text-xs tabular-nums">
            <div className="font-semibold text-slate-900 dark:text-slate-100">
              {formatBudgetINR(r.opex_forecast, true)}
            </div>
            <div className="text-[10px] text-slate-400">
              Target: {formatBudgetINR(r.opex_budget, true)}
            </div>
          </div>
        ),
      },
      {
        id: 'total_forecast',
        label: 'Total Forecast vs. Target',
        accessor: (r) => r.total_forecast,
        sortable: true,
        cell: (r) => (
          <div className="font-mono text-xs tabular-nums">
            <div className="font-bold text-slate-900 dark:text-slate-100">
              {formatBudgetINR(r.total_forecast)}
            </div>
            <div className="text-[10px] text-slate-400">
              Approved: {formatBudgetINR(r.total_budget)}
            </div>
          </div>
        ),
      },
      {
        id: 'variance',
        label: 'Variance & Status',
        accessor: (r) => r.variance,
        sortable: true,
        cell: (r) => {
          const isOver = r.status === 'OVER_BUDGET' || r.status === 'UNBUDGETED';
          return (
            <div className="flex items-center gap-2">
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  r.status === 'OVER_BUDGET'
                    ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800'
                    : r.status === 'UNBUDGETED'
                    ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                    : r.status === 'ON_TRACK'
                    ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                    : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                }`}
              >
                {r.status === 'OVER_BUDGET'
                  ? 'Over Budget'
                  : r.status === 'UNBUDGETED'
                  ? 'No Target Set'
                  : r.status === 'ON_TRACK'
                  ? 'On Track'
                  : 'Under Budget'}
              </span>
              <span
                className={`font-mono text-xs font-bold tabular-nums ${
                  isOver ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {r.variance >= 0 ? '+' : ''}
                {formatBudgetINR(r.variance, true)}
              </span>
            </div>
          );
        },
      },
      {
        id: 'actions',
        label: 'Action',
        accessor: (r) => r.id,
        sortable: false,
        cell: (r) =>
          canEditTargets ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setEditingTarget(r);
                setTargetModalOpen(true);
              }}
              className="px-2.5 py-1 text-[11px] font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
            >
              {r.target_id ? 'Edit Target' : 'Set Target'}
            </button>
          ) : (
            <span className="text-[11px] text-slate-400">Read-only</span>
          ),
      },
    ],
    [canEditTargets]
  );

  const summary = forecast?.summary;
  const guardrails = forecast?.guardrails;
  const finRec = forecast?.finance_reconciliation;
  const isOverBudget = (summary?.budget_variance ?? 0) < 0;

  return (
    <div className="space-y-6 pb-8">
      {/* Unified Page Header with Clear Domain Segregation Tabs & Direct Finance Link */}
      <InAssetPageHeader
        title="Budget & Forecast"
        badge={{
          label:
            domain === 'ALL'
              ? 'Unified Operations · CapEx & OpEx'
              : domain === 'ITAM'
              ? 'ITAM Domain Forecast'
              : 'EAM Domain Forecast',
          tone: domain === 'ITAM' ? 'blue' : domain === 'EAM' ? 'amber' : 'indigo',
        }}
        description="Unified CapEx refresh planning, true monthly/quarterly/annual OpEx cash-flow across ITAM & EAM, what-if scenario modeling, and live Fixed-Asset Finance reconciliation."
        asOfDate={asOfDate}
        tabs={domainTabs}
        activeTab={domain}
        onTabChange={(id) => setDomain(id as BudgetDomainFilter)}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <StatutoryRuleTrigger
              category="IND_AS_ACCOUNTING"
              label="Finance Rule Book"
              ruleBookRef="Sch III CWIP · Ind AS 16"
              pageTitleHint="CapEx Budgets, CWIP Controls & Depreciation Forecast"
            />
            <select
              value={fiscalYear}
              onChange={(e) => setFiscalYear(e.target.value)}
              aria-label="Select Fiscal Year"
              className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 shadow-2xs cursor-pointer"
            >
              {FISCAL_YEARS.map((fy) => (
                <option key={fy.id} value={fy.id}>
                  {fy.label}
                </option>
              ))}
            </select>

            {canEditTargets && (
              <button
                type="button"
                onClick={() => {
                  setEditingItem(null);
                  setItemModalOpen(true);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs transition cursor-pointer"
              >
                <ListPlus className="w-3.5 h-3.5" />
                <span>Add Forecast Item</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setPrintModalOpen(true)}
              disabled={!forecast}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
            >
              <Printer className="w-3.5 h-3.5 text-indigo-500" />
              <span>Print Forecast</span>
            </button>

            <button
              type="button"
              onClick={handleExportSummaryCsv}
              disabled={!forecast}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>

            {onOpenApp && (
              <button
                type="button"
                onClick={() => onOpenApp('finance', 'fin-overview')}
                className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs transition cursor-pointer"
              >
                <Landmark className="w-3.5 h-3.5" />
                <span>Asset Finance</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        }
      />

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadForecast}
            className="px-3 py-1 rounded-lg bg-rose-600 text-white font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* 4 Executive KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* KPI 1: Total Forecast vs Approved Budget */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              FY {fiscalYear} Total Forecast
            </span>
            <span
              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                isOverBudget
                  ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300'
                  : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
              }`}
            >
              {isOverBudget ? 'Over Target' : 'Within Target'}
            </span>
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {loading && !summary ? '—' : formatBudgetINR(summary?.total_forecast || 0, true)}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            <span>Target: {formatBudgetINR(summary?.approved_budget_total || 0, true)}</span>
            <span className={isOverBudget ? 'text-rose-600 dark:text-rose-400 font-semibold' : 'text-emerald-600 dark:text-emerald-400 font-semibold'}>
              {(summary?.budget_variance ?? 0) >= 0 ? '+' : ''}
              {formatBudgetINR(summary?.budget_variance || 0, true)}
            </span>
          </div>
        </div>

        {/* KPI 2: Planned CapEx */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Planned CapEx (Refresh + Growth)
            </span>
            <RefreshCw className="w-4 h-4 text-indigo-500" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-indigo-600 dark:text-indigo-400">
            {loading && !summary ? '—' : formatBudgetINR(summary?.capex_total || 0, true)}
          </div>
          <div className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-between">
            <span>{summary?.refresh_assets_count ?? 0} owned assets due</span>
            <span className="font-mono text-slate-600 dark:text-slate-300">
              {headcountGrowth > 0 ? `+${headcountGrowth} hires` : 'Baseline HC'}
            </span>
          </div>
        </div>

        {/* KPI 3: Recurring OpEx Run-Rate */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Recurring OpEx Cash-Flow
            </span>
            <CalendarClock className="w-4 h-4 text-sky-500" />
          </div>
          <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {loading && !summary ? '—' : formatBudgetINR(summary?.opex_total || 0, true)}
          </div>
          <div className="mt-1.5 text-[11px] flex items-center justify-between">
            <span className="text-slate-500 dark:text-slate-400">
              {summary?.lease_return_contracts_count ?? 0} lease return/renewal(s)
            </span>
            {(summary?.savings_opportunity || 0) > 0 && (
              <span className="text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-0.5 font-mono">
                <Sparkles className="w-3 h-3" />
                Save {formatBudgetINR(summary!.savings_opportunity, true)}
              </span>
            )}
          </div>
        </div>

        {/* KPI 4: Financial Governance Guardrails */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Forecast Integrity Guardrails
            </span>
            <ShieldCheck className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-2 space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 dark:text-slate-300">Leased Excluded from CapEx</span>
              <span className="font-mono font-bold text-violet-600 dark:text-violet-400 tabular-nums">
                {guardrails?.excluded_leased_assets_count ?? 0} assets
              </span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600 dark:text-slate-300">Master AMC Anti-Double-Count</span>
              <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
                {guardrails?.master_amc_covered_assets_count ?? 0} protected
              </span>
            </div>
            <div className="text-[10px] text-slate-400 pt-0.5">
              Rented gear flows to Lease OpEx; Master AMCs override legacy per-asset AMC.
            </div>
          </div>
        </div>
      </div>

      {/* Live Asset Finance Reconciliation & Deep-Link Banner */}
      <div className="bg-gradient-to-r from-emerald-50/90 via-white to-indigo-50/70 dark:from-emerald-950/35 dark:via-slate-900 dark:to-indigo-950/35 border border-emerald-200/80 dark:border-emerald-900/60 rounded-xl p-4 shadow-2xs">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-xs">
              <Landmark className="w-4.5 h-4.5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-xs font-bold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                  AssetPlus Finance Book Reconciliation ({domain === 'ALL' ? 'Consolidated Fleet' : `${domain} Owned Fleet`})
                </h3>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-white/80 dark:bg-slate-800 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300">
                  {finRec?.owned_fleet_count ?? 0} Capitalized Owned Assets
                </span>
              </div>
              <div className="mt-1.5 flex items-center gap-4 flex-wrap text-xs">
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Gross Asset Block: </span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                    {formatBudgetINR(finRec?.gross_acquisition_cost || 0, true)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Est. Book NBV: </span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                    {formatBudgetINR(finRec?.estimated_net_book_value || 0, true)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400">Annualized Dep.: </span>
                  <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                    {formatBudgetINR(finRec?.annualized_depreciation || 0, true)}/yr
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400">CapEx / Dep. Ratio: </span>
                  <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 tabular-nums">
                    {(finRec?.capex_to_depreciation_ratio ?? 0).toFixed(2)}×
                  </span>
                </div>
              </div>
            </div>
          </div>

          {onOpenApp && (
            <div className="flex items-center gap-2 flex-wrap shrink-0">
              <button
                type="button"
                onClick={() => onOpenApp('finance', 'fin-schedules')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800/80 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
              >
                <Calculator className="w-3.5 h-3.5" />
                <span>SLM/WDV Schedules</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenApp('finance', 'fin-tax')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800/80 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Tax Sec 32</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenApp('finance', 'fin-reconciliation')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800/80 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
              >
                <Scale className="w-3.5 h-3.5" />
                <span>Book vs Physical Recon</span>
              </button>
              <button
                type="button"
                onClick={() => onOpenApp('finance', 'fin-close')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-white dark:bg-slate-900 border border-emerald-200 dark:border-emerald-800/80 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 cursor-pointer"
              >
                <LockKeyhole className="w-3.5 h-3.5" />
                <span>FY Close</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Interactive What-If Scenario Modeler */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
              Interactive What-If Scenario Controls
            </span>
            <span className="text-[11px] text-slate-400 hidden sm:inline">
              — Adjust refresh horizons, vendor escalation, or hiring plan to stress-test FY {fiscalYear}
            </span>
          </div>
          <button
            type="button"
            onClick={handleResetScenario}
            className="flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer self-start sm:self-center"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Defaults</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {/* ITAM Refresh Age */}
          <div className={domain === 'EAM' ? 'opacity-45 pointer-events-none' : ''}>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">ITAM Refresh Cycle</span>
              <span className="font-mono font-bold text-blue-600 dark:text-blue-400">{itamRefreshYears} yrs</span>
            </div>
            <input
              type="range"
              min={2}
              max={7}
              step={1}
              value={itamRefreshYears}
              onChange={(e) => setItamRefreshYears(Number(e.target.value))}
              className="w-full accent-blue-600 cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-slate-400 font-mono">
              <span>2y (Aggressive)</span>
              <span>4y Std</span>
              <span>7y</span>
            </div>
          </div>

          {/* EAM Replacement Horizon */}
          <div className={domain === 'ITAM' ? 'opacity-45 pointer-events-none' : ''}>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">EAM Equipment Horizon</span>
              <span className="font-mono font-bold text-amber-600 dark:text-amber-400">{eamRefreshYears} yrs</span>
            </div>
            <input
              type="range"
              min={5}
              max={15}
              step={1}
              value={eamRefreshYears}
              onChange={(e) => setEamRefreshYears(Number(e.target.value))}
              className="w-full accent-amber-600 cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-slate-400 font-mono">
              <span>5y</span>
              <span>10y Std</span>
              <span>15y</span>
            </div>
          </div>

          {/* Vendor Renewal Escalation % */}
          <div>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Renewal Escalation</span>
              <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">+{escalationPct}% YoY</span>
            </div>
            <input
              type="range"
              min={0}
              max={20}
              step={1}
              value={escalationPct}
              onChange={(e) => setEscalationPct(Number(e.target.value))}
              className="w-full accent-indigo-600 cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-slate-400 font-mono">
              <span>0% Flat</span>
              <span>7% Mkt</span>
              <span>20%</span>
            </div>
          </div>

          {/* Planned Headcount Growth (ITAM) */}
          <div className={domain === 'EAM' ? 'opacity-45 pointer-events-none' : ''}>
            <div className="flex items-center justify-between text-xs mb-1">
              <span className="font-semibold text-slate-700 dark:text-slate-300">Planned New Hires</span>
              <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">+{headcountGrowth} staff</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={headcountGrowth}
              onChange={(e) => setHeadcountGrowth(Number(e.target.value))}
              className="w-full accent-emerald-600 cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-slate-400 font-mono">
              <span>0</span>
              <span>+₹1.15L kit + SaaS</span>
              <span>+100</span>
            </div>
          </div>
        </div>
      </div>

      {/* Sub-Navigation Tabs for Detailed Forecast Views */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex-wrap">
          {[
            { id: 'overview' as ForecastSubTab, label: 'Cash-Flow & Mix', icon: TrendingUp },
            {
              id: 'items' as ForecastSubTab,
              label: `Planned Items (${forecast?.custom_items?.length ?? 0})`,
              icon: ListPlus,
            },
            {
              id: 'refresh' as ForecastSubTab,
              label: `Refresh CapEx (${forecast?.refresh_pipeline.length ?? 0})`,
              icon: RefreshCw,
            },
            {
              id: 'renewals' as ForecastSubTab,
              label: `Renewals & Leases (${forecast?.renewal_calendar.length ?? 0})`,
              icon: CalendarClock,
            },
            {
              id: 'targets' as ForecastSubTab,
              label: `Dept Targets (${forecast?.department_variances.length ?? 0})`,
              icon: Target,
            },
            {
              id: 'capex-governance' as ForecastSubTab,
              label: 'CAPEX Plans, Commitments & Revisions',
              icon: Landmark,
            },
          ].map((t) => {
            const Icon = t.icon;
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  active
                    ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-300 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {subTab === 'items' && canEditTargets && (
            <button
              type="button"
              onClick={() => {
                setEditingItem(null);
                setItemModalOpen(true);
              }}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Planned Item</span>
            </button>
          )}
          {subTab === 'renewals' && onOpenContracts && (
            <button
              type="button"
              onClick={onOpenContracts}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5 text-indigo-500" />
              <span>Manage Master Contracts</span>
            </button>
          )}
          {subTab === 'targets' && canEditTargets && (
            <button
              type="button"
              onClick={() => {
                setEditingTarget(null);
                setTargetModalOpen(true);
              }}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Set Budget Target</span>
            </button>
          )}
        </div>
      </div>

      {/* Sub-Tab 1: Cash-Flow & Mix */}
      {subTab === 'overview' && forecast && (
        <div className="space-y-5">
          <BudgetForecastCharts
            monthlyCashflow={forecast.monthly_cashflow}
            categoryBreakdown={forecast.category_breakdown}
            domain={domain}
            domainRollup={forecast.domain_rollup}
            fiscalYear={forecast.fiscal_year}
            refreshPipeline={forecast.refresh_pipeline}
            financeReconciliation={forecast.finance_reconciliation}
            escalationPct={escalationPct}
          />

          {(domain === 'ITAM' || domain === 'ALL') && yoyItam && yoyItam.fiscal_years.length > 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                    <Laptop className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      Historical Year-on-Year IT Asset Procurement vs. FY {forecast.fiscal_year} Plan
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Indian Financial Year (Apr–Mar) capitalized IT acquisitions (incl. retired history) &amp; un-capitalized PO pipeline alongside proposed CapEx
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums shrink-0">
                  <span className="px-2.5 py-1 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
                    {yoyItam.total_units_acquired} IT Units · {formatBudgetINR(yoyItam.total_realized_spend, true)}
                  </span>
                  {yoyItam.latest_yoy_spend_delta_pct !== null && (
                    <span
                      className={`px-2.5 py-1 rounded-md font-bold ${
                        yoyItam.latest_yoy_spend_delta_pct >= 0
                          ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'
                          : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                      }`}
                    >
                      {yoyItam.latest_yoy_spend_delta_pct >= 0 ? '+' : ''}
                      {yoyItam.latest_yoy_spend_delta_pct}% Latest YoY
                    </span>
                  )}
                </div>
              </div>

              <ItamYoyProcurementChart
                data={yoyItam}
                heightClass="h-64"
                targetForecastFy={forecast.fiscal_year}
                targetForecastCapex={
                  domain === 'ITAM'
                    ? forecast.summary.capex_total
                    : forecast.domain_rollup?.itam?.capex
                }
              />
            </div>
          )}
        </div>
      )}

      {/* Sub-Tab 2: Planned Custom Forecast Items (CapEx & OpEx Initiatives) */}
      {subTab === 'items' && forecast && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900/60 text-xs text-indigo-900 dark:text-indigo-200">
            <div className="flex items-center gap-2">
              <ListPlus className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>
                <strong>Custom Planned Initiatives:</strong> Non-deferred items automatically roll into monthly cash-flow bars, department variance, and printable executive forecast reports.
              </span>
            </div>
            <div className="flex items-center gap-4 font-mono tabular-nums shrink-0 text-[11px]">
              <span>
                Active Items:{' '}
                <strong>
                  {(forecast.custom_items || []).filter((i) => i.approval_status !== 'DEFERRED').length}
                </strong>
              </span>
              <span>
                FY Total:{' '}
                <strong className="text-indigo-700 dark:text-indigo-300">
                  {formatBudgetINR(
                    (forecast.custom_items || [])
                      .filter((i) => i.approval_status !== 'DEFERRED')
                      .reduce((s, i) => s + (i.fy_total_impact ?? i.scheduled_fy_total ?? i.amount), 0),
                    true
                  )}
                </strong>
              </span>
            </div>
          </div>

          <InAssetDataGrid
            moduleKey={`budget-custom-items-${domain}-${fiscalYear}`}
            data={forecast.custom_items || []}
            columns={customItemColumns}
            keyField="id"
            defaultSortField="fy_total_impact"
            defaultSortDirection="desc"
            userId={currentUser.id}
            loading={loading}
            onExportCsv={handleExportCustomItemsCsv}
            onRowClick={
              canEditTargets
                ? (row) => {
                    setEditingItem(row);
                    setItemModalOpen(true);
                  }
                : undefined
            }
            searchPlaceholder="Search planned projects, CapEx/OpEx initiatives, departments, or sites..."
            emptyMessage="No custom planned forecast items added for this Fiscal Year yet. Click 'Add Planned Item' to schedule new CapEx projects or recurring OpEx initiatives."
          />
        </div>
      )}

      {/* Sub-Tab 3: Hardware & Equipment Refresh CapEx Pipeline */}
      {subTab === 'refresh' && forecast && (
        <div className="space-y-3">
          {(guardrails?.excluded_leased_assets_count ?? 0) > 0 && (
            <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-violet-50 dark:bg-violet-950/35 border border-violet-200 dark:border-violet-800/70 text-xs text-violet-800 dark:text-violet-200">
              <ShieldCheck className="w-4 h-4 text-violet-600 dark:text-violet-400 shrink-0" />
              <span>
                <strong>Leased / Rented CapEx Protection Active:</strong> {guardrails!.excluded_leased_assets_count} rented/leased
                equipment record(s) are automatically excluded from this Refresh CapEx pipeline and tracked under Lease OpEx &amp; Lease Return / Renewal.
              </span>
            </div>
          )}

          <InAssetDataGrid
            moduleKey={`budget-refresh-${domain}-${fiscalYear}`}
            data={forecast.refresh_pipeline}
            columns={refreshColumns}
            keyField="asset_id"
            defaultSortField="replacement_cost"
            defaultSortDirection="desc"
            userId={currentUser.id}
            loading={loading}
            onRowClick={(row) => onSelectAsset(row.asset_id)}
            onExportCsv={handleExportRefreshCsv}
            searchPlaceholder="Search owned assets due for refresh by tag, name, category, department..."
            emptyMessage="No owned assets hit the configured refresh age threshold in this Fiscal Year. Try lowering the Refresh Cycle slider above or switching to FY 2027-28 / FY 2028-29."
          />
        </div>
      )}

      {/* Sub-Tab 4: Renewal & Lease Return Calendar */}
      {subTab === 'renewals' && forecast && (
        <div className="space-y-3">
          {(summary?.lease_return_contracts_count ?? 0) > 0 && (
            <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/70 text-xs text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>
                <strong>{summary!.lease_return_contracts_count} Lease Contract(s) Flagged for Lease Return / Renewal:</strong> Review
                return notice deadlines below to avoid unintended automatic lease extensions on rented printers, laptops, or equipment.
              </span>
            </div>
          )}

          <InAssetDataGrid
            moduleKey={`budget-renewals-${domain}-${fiscalYear}`}
            data={forecast.renewal_calendar}
            columns={renewalColumns}
            keyField="id"
            defaultSortField="end_date"
            defaultSortDirection="asc"
            userId={currentUser.id}
            loading={loading}
            onExportCsv={handleExportRenewalsCsv}
            searchPlaceholder="Search WAN links, Cloud IaaS caps, Master AMCs, SAM pools, or Lease returns..."
            emptyMessage="No contract or software renewals found for the selected domain."
          />
        </div>
      )}

      {/* Sub-Tab 5: Department & Site Budget Targets vs. Forecast */}
      {subTab === 'targets' && forecast && (
        <InAssetDataGrid
          moduleKey={`budget-targets-${domain}-${fiscalYear}`}
          data={forecast.department_variances}
          columns={varianceColumns}
          keyField="id"
          defaultSortField="total_forecast"
          defaultSortDirection="desc"
          userId={currentUser.id}
          loading={loading}
          onExportCsv={handleExportTargetsCsv}
          searchPlaceholder="Search departments, sites, or domain budget targets..."
          emptyMessage="No budget targets configured for this Fiscal Year yet."
        />
      )}

      {/* Sub-Tab 6: Wave 6G Multi-Year CAPEX Plans, Commitments, Freeze Locks & Revisions */}
      {subTab === 'capex-governance' && (
        <CapexControlGovernancePanel
          selectedCompanyId={selectedCompanyId}
          fiscalYear={fiscalYear}
          departments={departments}
          sites={sites}
          canEdit={canEditTargets}
          onMutated={loadForecast}
        />
      )}

      {/* Budget Target Modal */}
      <BudgetTargetModal
        isOpen={targetModalOpen}
        onClose={() => {
          setTargetModalOpen(false);
          setEditingTarget(null);
        }}
        onSaved={loadForecast}
        fiscalYear={fiscalYear}
        selectedCompanyId={selectedCompanyId}
        departments={departments}
        sites={sites}
        defaultDomain={domain === 'EAM' ? 'EAM' : 'ITAM'}
        initialRow={editingTarget}
      />

      {/* Custom Forecast Item Modal */}
      <BudgetForecastItemModal
        isOpen={itemModalOpen}
        onClose={() => {
          setItemModalOpen(false);
          setEditingItem(null);
        }}
        onSaved={loadForecast}
        fiscalYear={fiscalYear}
        selectedCompanyId={selectedCompanyId}
        departments={departments}
        sites={sites}
        defaultDomain={domain === 'EAM' ? 'EAM' : 'ITAM'}
        editingItem={editingItem}
      />

      {/* Executive Print Forecast Report Modal */}
      <BudgetPrintReportModal
        isOpen={printModalOpen}
        onClose={() => setPrintModalOpen(false)}
        forecast={forecast}
        companyName={currentUser.company_name || 'AssetPlus Enterprise'}
        generatedBy={currentUser.display_name || currentUser.username}
      />
    </div>
  );
};
