/**
 * ITAM Executive Dashboard — Domain-Relevant HAM & SAM Control Center
 * Unified 1:1 visual language with Operations Dashboard & InAsset Finance:
 * - InAssetPageHeader with Catalog, Reports, CSV Export & Register actions
 * - 5 ITAM Executive KPI Cards (Endpoints, MDM/Compliance, Software Seats, Reclaimable Savings, IT Refresh/EOL)
 * - 2 Interactive Recharts Visualizations (Fleet Telemetry & SAM Utilization/Spend)
 * - IT Hardware Refresh & Vintage Cohorts Strip (links directly to itam-age)
 * - 2-Column Actionable Split: Software Reclamation & Compliance Radar + IT 30-Day Urgency Alerts
 */
import React, { useMemo, useState } from 'react';
import { Asset, AssetCategory, Employee, InAssetAppId, User } from '../../types/inasset.ts';
import {
  ItamHardwareRecord,
  ItamSoftwareLicense,
  ItamSoftwareAllocation,
  ItamYoyProcurementResponse,
} from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { ItamAnalyticsCharts, ItamEnrichedEndpoint } from './ItamAnalyticsCharts.tsx';
import { EnterpriseDialog } from '../ui/EnterprisePrimitives.tsx';
import { exportToCsv } from '../../lib/exportService.ts';
import { evaluateAssetLifecycle } from '../../../shared/lifecyclePolicy.ts';
import { isEndUserComputeCategory } from '../../../shared/assetDomainPolicy.ts';
import {
  Laptop,
  ShieldCheck,
  KeyRound,
  RotateCcw,
  Clock,
  Hourglass,
  ArrowRight,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Layers,
  BarChart3,
  Download,
  PlusCircle,
  Bell,
  TrendingUp,
  Users,
} from 'lucide-react';

interface ItamOverviewTabProps {
  baseAssets: Asset[];
  hardware: ItamHardwareRecord[];
  licenses: ItamSoftwareLicense[];
  allocations: ItamSoftwareAllocation[];
  yoyProcurement?: ItamYoyProcurementResponse | null;
  employees?: Employee[];
  categories?: AssetCategory[];
  selectedCompanyId?: number | null;
  currentUser: User;
  asOfDate: string;
  onNavigateTab: (tab: string) => void;
  onOpenApp?: (appId: InAssetAppId, targetTab?: string) => void;
  onSelectAsset: (assetId: number) => void;
  onOpenRegisterModal: () => void;
}

const formatINR = (val: number | string | undefined) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);

const formatCompactINR = (val: number) => {
  const num = Number(val) || 0;
  if (Math.abs(num) >= 1e7) return `₹${(num / 1e7).toFixed(2)} Cr`;
  if (Math.abs(num) >= 1e5) return `₹${(num / 1e5).toFixed(2)} L`;
  return formatINR(num);
};

export const ItamOverviewTab: React.FC<ItamOverviewTabProps> = ({
  baseAssets,
  hardware,
  licenses,
  allocations,
  yoyProcurement = null,
  employees = [],
  categories = [],
  selectedCompanyId = null,
  currentUser,
  asOfDate,
  onNavigateTab,
  onOpenApp,
  onSelectAsset,
  onOpenRegisterModal,
}) => {
  const [ratioModalOpen, setRatioModalOpen] = useState(false);
  const canMutate =
    currentUser.role_code === 'Administrator' || currentUser.role_code === 'AssetManager';

  const categoryCodeById = useMemo(() => {
    const map = new Map<number, string>();
    for (const c of categories) {
      if (c.code) map.set(Number(c.id), c.code);
    }
    return map;
  }, [categories]);

  const baseById = useMemo(() => {
    const map = new Map<number, Asset>();
    for (const a of baseAssets) map.set(a.id, a);
    return map;
  }, [baseAssets]);

  const activeEndpoints = useMemo(() => {
    return hardware
      .filter((h) => h.status !== 'DISPOSED')
      .map((h) => {
        const b = baseById.get(h.id);
        const acquisition = Number(b?.acquisition_cost ?? h.acquisition_cost) || 0;
        const nbv = Number(b?.netBookValue ?? acquisition) || 0;
        return {
          ...h,
          category: b?.category_name || h.category_name || 'IT Hardware',
          category_code: b?.category_id ? categoryCodeById.get(Number(b.category_id)) : undefined,
          site: b?.site_name || h.site_name || 'Unassigned',
          acquisition,
          nbv,
          warrantyDaysRemaining: b?.warrantyDaysRemaining ?? null,
          amcDaysRemaining: b?.amcDaysRemaining ?? null,
          acquisition_date: b?.acquisition_date || h.acquisition_date || '2023-01-01',
          operational_useful_life_months: b?.operational_useful_life_months ?? null,
          class_useful_life: b?.class_useful_life ?? null,
          useful_life_months: b?.useful_life_months ?? null,
          ownership_type: h.ownership_type || b?.ownership_type || 'OWNED',
          coveredByMasterAmc: Boolean(h.contract_id && h.contract_type === 'AMC'),
        };
      });
  }, [hardware, baseById]);

  const chartEndpoints: ItamEnrichedEndpoint[] = useMemo(
    () =>
      activeEndpoints.map((e) => ({
        id: e.id,
        asset_number: e.asset_number,
        name: e.name,
        category: e.category,
        site: e.site,
        status: e.status,
        os_name: e.os_name,
        mdm_enrolled: e.mdm_enrolled,
        compliance_status: e.compliance_status,
        acquisition: e.acquisition,
        nbv: e.nbv,
      })),
    [activeEndpoints]
  );

  const hamMetrics = useMemo(() => {
    const total = activeEndpoints.length;
    const inUse = activeEndpoints.filter((e) => e.status === 'IN_USE').length;
    const inStock = activeEndpoints.filter((e) => e.status === 'IN_STOCK').length;
    const inRepair = activeEndpoints.filter((e) => e.status === 'IN_REPAIR').length;
    const compliant = activeEndpoints.filter((e) => e.compliance_status === 'COMPLIANT').length;
    const driftOrNonCompliant = activeEndpoints.filter(
      (e) => e.compliance_status === 'DRIFT' || e.compliance_status === 'NON_COMPLIANT'
    );
    const mdmEnrolled = activeEndpoints.filter((e) => Number(e.mdm_enrolled) === 1).length;
    const compliancePct = total > 0 ? Math.round((compliant / total) * 100) : 100;

    return {
      total,
      inUse,
      inStock,
      inRepair,
      compliant,
      driftOrNonCompliant,
      mdmEnrolled,
      compliancePct,
    };
  }, [activeEndpoints]);

  // Device-to-User Ratio (scoped strictly to personal end-user compute: laptops, workstations, mobile/tablets)
  const deviceRatioMetrics = useMemo(() => {
    const empById = new Map<number, Employee>();
    for (const emp of employees) empById.set(Number(emp.id), emp);

    const activeEmployees = employees.filter(
      (emp) =>
        emp.employment_status === 'ACTIVE' &&
        (!selectedCompanyId || Number(emp.company_id) === Number(selectedCompanyId))
    );

    const endUserDevices = activeEndpoints.filter((ep) =>
      isEndUserComputeCategory(ep.category_code, ep.category)
    );
    const assignedDevices = endUserDevices.filter((ep) => Boolean(ep.assigned_employee_id));

    const holderMap = new Map<
      number,
      {
        employeeId: number;
        displayName: string;
        departmentName: string;
        employmentStatus: Employee['employment_status'] | 'UNKNOWN';
        devices: Array<{ id: number; asset_number: string; name: string; category: string }>;
      }
    >();

    for (const ep of assignedDevices) {
      const empId = Number(ep.assigned_employee_id);
      const emp = empById.get(empId);
      const existing = holderMap.get(empId) || {
        employeeId: empId,
        displayName: emp?.display_name || ep.assigned_employee_name || `Employee #${empId}`,
        departmentName: emp?.department_name || ep.department_name || '—',
        employmentStatus: emp?.employment_status || 'UNKNOWN',
        devices: [],
      };
      existing.devices.push({
        id: ep.id,
        asset_number: ep.asset_number,
        name: ep.name,
        category: ep.category,
      });
      holderMap.set(empId, existing);
    }

    const allHolders = Array.from(holderMap.values()).sort(
      (a, b) => b.devices.length - a.devices.length || a.displayName.localeCompare(b.displayName)
    );
    const multiDeviceHolders = allHolders.filter((h) => h.devices.length >= 2);
    const exitedHolders = allHolders.filter(
      (h) => h.employmentStatus === 'LEFT' || h.employmentStatus === 'INACTIVE'
    );

    const activeEmployeeCount = activeEmployees.length;
    const userToDeviceRatio =
      endUserDevices.length > 0 ? activeEmployeeCount / endUserDevices.length : 0;
    const fleetRatio =
      activeEmployeeCount > 0 ? endUserDevices.length / activeEmployeeCount : 0;
    const assignedPerCustodian =
      allHolders.length > 0 ? assignedDevices.length / allHolders.length : 0;

    return {
      endUserCount: endUserDevices.length,
      assignedCount: assignedDevices.length,
      inStockCount: endUserDevices.filter((d) => d.status === 'IN_STOCK').length,
      activeEmployeeCount,
      uniqueCustodianCount: allHolders.length,
      userToDeviceRatio,
      fleetRatio,
      assignedPerCustodian,
      multiDeviceHolders,
      exitedHolders,
    };
  }, [activeEndpoints, employees, selectedCompanyId]);

  const samMetrics = useMemo(() => {
    const totalSeats = licenses.reduce((s, l) => s + (Number(l.total_seats) || 0), 0);
    const allocatedSeats = licenses.reduce((s, l) => s + (Number(l.allocated_seats) || 0), 0);
    const utilizationPct = totalSeats > 0 ? Math.round((allocatedSeats / totalSeats) * 100) : 0;
    const annualSpend = licenses.reduce(
      (s, l) => s + (Number(l.total_seats) || 0) * (Number(l.unit_cost) || 0),
      0
    );
    const reclaimCandidates = allocations.filter((a) => a.status === 'RECLAIM_CANDIDATE');
    const reclaimSavings = reclaimCandidates.reduce((s, a) => s + (Number(a.unit_cost) || 0), 0);
    const attentionPools = licenses.filter((l) => l.compliance_status !== 'COMPLIANT');

    return {
      totalSeats,
      allocatedSeats,
      utilizationPct,
      annualSpend,
      reclaimCandidates,
      reclaimSavings,
      attentionPools,
    };
  }, [licenses, allocations]);

  // IT Hardware Refresh & Vintage Cohorts aligned to shared operational lifecycle policy
  const ageData = useMemo(() => {
    const c1 = { id: 'UNDER_1', label: '< 1 Year (New)', color: '#10b981', count: 0, cost: 0 };
    const c2 = { id: '1_TO_3', label: '1 – 3 Years (Prime)', color: '#2563eb', count: 0, cost: 0 };
    const c3 = { id: '3_TO_5', label: '3 – 5 Years (Refresh Due)', color: '#f59e0b', count: 0, cost: 0 };
    const c4 = { id: 'OVER_5', label: '> 5 Years (EOL / Buyback)', color: '#ef4444', count: 0, cost: 0 };

    let totalCost = 0;
    let policyRefreshCandidates = 0;
    let policyEolOverdue = 0;
    let leasedCount = 0;

    for (const ep of activeEndpoints) {
      const lc = evaluateAssetLifecycle(ep, asOfDate);
      totalCost += ep.acquisition;

      if (lc.isLeasedOrRented) {
        leasedCount++;
      } else if (lc.lifecycleStatus === 'EOL_OVERDUE') {
        policyEolOverdue++;
        policyRefreshCandidates++;
      } else if (lc.lifecycleStatus === 'EOL_IMMINENT' || lc.lifecycleStatus === 'EOL_UPCOMING') {
        policyRefreshCandidates++;
      }

      if (lc.ageCohort === 'UNDER_1') {
        c1.count++;
        c1.cost += ep.acquisition;
      } else if (lc.ageCohort === '1_TO_3') {
        c2.count++;
        c2.cost += ep.acquisition;
      } else if (lc.ageCohort === '3_TO_5') {
        c3.count++;
        c3.cost += ep.acquisition;
      } else {
        c4.count++;
        c4.cost += ep.acquisition;
      }
    }

    const total = activeEndpoints.length;
    return {
      totalCost,
      refreshCandidates: policyRefreshCandidates,
      eolCount: policyEolOverdue,
      leasedCount,
      cohorts: [
        { ...c1, percentage: total > 0 ? Math.round((c1.count / total) * 100) : 0 },
        { ...c2, percentage: total > 0 ? Math.round((c2.count / total) * 100) : 0 },
        { ...c3, percentage: total > 0 ? Math.round((c3.count / total) * 100) : 0 },
        { ...c4, percentage: total > 0 ? Math.round((c4.count / total) * 100) : 0 },
      ],
    };
  }, [activeEndpoints, asOfDate]);

  // 30-day IT Urgency Alerts (MDM/Compliance Drift + Warranty + Standalone AMC deduplicated against Master AMC)
  const urgencyAlerts = useMemo(() => {
    const warrantyExpiring = activeEndpoints.filter(
      (e) => typeof e.warrantyDaysRemaining === 'number' && e.warrantyDaysRemaining >= 0 && e.warrantyDaysRemaining <= 30
    );
    const amcExpiring = activeEndpoints.filter(
      (e) =>
        !e.coveredByMasterAmc &&
        typeof e.amcDaysRemaining === 'number' &&
        e.amcDaysRemaining <= 30
    );
    return {
      warrantyExpiring,
      amcExpiring,
      nonCompliant: hamMetrics.driftOrNonCompliant,
      totalCount:
        warrantyExpiring.length + amcExpiring.length + hamMetrics.driftOrNonCompliant.length,
    };
  }, [activeEndpoints, hamMetrics.driftOrNonCompliant]);

  const handleExportSummary = () => {
    exportToCsv(
      `ITAM_Fleet_Summary_${asOfDate}`,
      [
        { label: 'Asset Number', getValue: (e) => e.asset_number },
        { label: 'Endpoint Name', getValue: (e) => e.name },
        { label: 'Category', getValue: (e) => e.category },
        { label: 'Site', getValue: (e) => e.site },
        { label: 'Status', getValue: (e) => e.status },
        { label: 'OS', getValue: (e) => `${e.os_name || ''} ${e.os_version || ''}`.trim() },
        { label: 'MDM Enrolled', getValue: (e) => (Number(e.mdm_enrolled) === 1 ? 'Yes' : 'No') },
        { label: 'Compliance', getValue: (e) => e.compliance_status },
        { label: 'Acquisition Cost (INR)', getValue: (e) => e.acquisition },
        { label: 'Net Book Value (INR)', getValue: (e) => e.nbv },
      ],
      activeEndpoints
    );
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="ITAM Executive Dashboard"
        badge={{ label: 'HAM & SAM Telemetry', tone: 'blue' }}
        description="Endpoint compliance, software seat utilization, idle license reclamation savings, and IT hardware refresh readiness."
        asOfDate={asOfDate}
        actions={
          <>
            <button
              onClick={() => onNavigateTab('itam-catalog')}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>IT Catalog</span>
            </button>

            {onOpenApp && (
              <button
                onClick={() => onOpenApp('operations', 'budget-forecast-itam')}
                className="flex items-center gap-1.5 px-3 py-2 bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 rounded-lg hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition font-semibold text-xs shadow-2xs cursor-pointer"
              >
                <TrendingUp className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                <span>ITAM Budget</span>
              </button>
            )}

            <button
              onClick={() => onNavigateTab('itam-reports')}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <BarChart3 className="w-4 h-4 text-slate-600 dark:text-slate-400" />
              <span>ITAM Reports</span>
            </button>

            <button
              onClick={handleExportSummary}
              className="flex items-center gap-1.5 px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 transition font-medium text-xs shadow-2xs cursor-pointer"
            >
              <Download className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Export CSV</span>
            </button>

            {canMutate && (
              <button
                onClick={onOpenRegisterModal}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition font-semibold text-xs shadow-xs cursor-pointer"
              >
                <PlusCircle className="w-4 h-4" />
                <span>Register IT Asset</span>
              </button>
            )}
          </>
        }
      />

      {/* ========================================================= */}
      {/* ROW 1: 6 ITAM EXECUTIVE KPI CARDS                         */}
      {/* ========================================================= */}
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3.5">
        {/* 1. Managed IT Endpoints */}
        <button
          onClick={() => onNavigateTab('itam-hardware')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-blue-300 dark:hover:border-blue-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">IT Endpoints</span>
            <div className="w-7 h-7 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <Laptop className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
              {hamMetrics.total}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {hamMetrics.inUse} in use · {hamMetrics.inStock} in stock
            </div>
          </div>
        </button>

        {/* 2. User : Device Ratio (1 User has how many End-User Compute devices) */}
        <button
          type="button"
          onClick={() => setRatioModalOpen(true)}
          title="1 active user has X end-user compute devices (laptops, workstations & mobile/tablets) — click for Multi-Device Holders"
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-cyan-300 dark:hover:border-cyan-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">User : Device</span>
            <div className="w-7 h-7 rounded-lg bg-cyan-50 dark:bg-cyan-950/50 text-cyan-600 dark:text-cyan-400 flex items-center justify-center shrink-0">
              <Users className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-cyan-600 dark:text-cyan-400 font-mono tabular-nums">
              {deviceRatioMetrics.activeEmployeeCount > 0
                ? `1 : ${deviceRatioMetrics.fleetRatio.toFixed(2)}`
                : '—'}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {deviceRatioMetrics.activeEmployeeCount} users · {deviceRatioMetrics.endUserCount} EUC ·{' '}
              <span
                className={
                  deviceRatioMetrics.multiDeviceHolders.length > 0
                    ? 'text-amber-600 dark:text-amber-400 font-semibold'
                    : ''
                }
              >
                {deviceRatioMetrics.multiDeviceHolders.length} multi-device
              </span>
            </div>
          </div>
        </button>

        {/* 3. MDM & Compliance Rate */}
        <button
          onClick={() => onNavigateTab('itam-hardware')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Compliance Rate</span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono tabular-nums">
              {hamMetrics.compliancePct}%
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {hamMetrics.mdmEnrolled} MDM enrolled · {hamMetrics.driftOrNonCompliant.length} drift
            </div>
          </div>
        </button>

        {/* 3. Software Seats (SAM) */}
        <button
          onClick={() => onNavigateTab('itam-software')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Software Seats</span>
            <div className="w-7 h-7 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
              <KeyRound className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-indigo-600 dark:text-indigo-400 font-mono tabular-nums">
              {samMetrics.allocatedSeats}
              <span className="text-sm font-semibold text-slate-400">/{samMetrics.totalSeats}</span>
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {samMetrics.utilizationPct}% utilized · {formatCompactINR(samMetrics.annualSpend)}/yr
            </div>
          </div>
        </button>

        {/* 4. Reclaimable Savings */}
        <button
          onClick={() => onNavigateTab('itam-software')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-amber-300 dark:hover:border-amber-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Reclaim Savings</span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 dark:bg-amber-950/45 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <RotateCcw className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 font-mono tabular-nums">
              {formatCompactINR(samMetrics.reclaimSavings)}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {samMetrics.reclaimCandidates.length} idle seat{samMetrics.reclaimCandidates.length === 1 ? '' : 's'} ready to reclaim
            </div>
          </div>
        </button>

        {/* 6. Refresh / EOL Candidates */}
        <button
          onClick={() => onNavigateTab('itam-age')}
          className="text-left bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 hover:border-rose-300 dark:hover:border-rose-700 shadow-xs transition flex flex-col justify-between min-w-0 cursor-pointer"
        >
          <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 mb-1">
            <span className="text-[11px] font-bold uppercase tracking-wider truncate">Refresh / EOL</span>
            <div className="w-7 h-7 rounded-lg bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <Clock className="w-3.5 h-3.5" />
            </div>
          </div>
          <div>
            <div className="text-2xl font-extrabold text-rose-600 dark:text-rose-400 font-mono tabular-nums">
              {ageData.refreshCandidates}
            </div>
            <div className="text-[10px] text-slate-400 mt-0.5 truncate">
              {ageData.eolCount} EOL overdue{ageData.leasedCount > 0 ? ` · ${ageData.leasedCount} leased excl.` : ' · policy aligned'}
            </div>
          </div>
        </button>
      </div>

      {/* ========================================================= */}
      {/* ROW 2: INTERACTIVE ITAM ANALYTICS CHARTS (RECHARTS)       */}
      {/* ========================================================= */}
      <ItamAnalyticsCharts
        endpoints={chartEndpoints}
        licenses={licenses}
        yoyProcurement={yoyProcurement}
        onNavigateTab={onNavigateTab}
        onOpenBudget={
          onOpenApp ? () => onOpenApp('operations', 'budget-forecast-itam') : undefined
        }
      />

      {/* ========================================================= */}
      {/* ROW 3: IT HARDWARE REFRESH & VINTAGE COHORTS              */}
      {/* ========================================================= */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-4 sm:p-6 space-y-4 min-w-0">
        <div className="flex items-center justify-between flex-wrap gap-3 border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <Hourglass className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-tight">
                  IT Hardware Refresh &amp; Vintage Cohorts
                </h3>
                <span className="text-[11px] font-mono font-semibold text-slate-500 dark:text-slate-400">
                  · {activeEndpoints.length} Endpoints
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                Laptop, server, and workstation age brackets driving refresh cycles &amp; employee IT buyback
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => onNavigateTab('itam-buyback')}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold border border-slate-200 dark:border-slate-700 transition cursor-pointer shrink-0"
            >
              <span>Employee IT Buyback</span>
            </button>
            <button
              onClick={() => onNavigateTab('itam-age')}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-blue-50 dark:bg-blue-950/50 hover:bg-blue-100 dark:hover:bg-blue-900/60 text-blue-700 dark:text-blue-300 rounded-lg text-xs font-semibold border border-blue-200 dark:border-blue-800/70 transition cursor-pointer shadow-2xs shrink-0"
            >
              <span>Refresh Analysis</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {ageData.cohorts.map((cohort) => (
            <div
              key={cohort.id}
              onClick={() => onNavigateTab('itam-age')}
              className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold text-slate-900 dark:text-slate-100 text-xs">{cohort.label}</span>
                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: cohort.color }} />
                </div>
                <div className="text-xl font-black text-slate-900 dark:text-slate-100 font-mono tabular-nums">
                  {cohort.count}{' '}
                  <span className="text-xs font-semibold text-slate-400">({cohort.percentage}%)</span>
                </div>
                <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full my-2 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{ width: `${cohort.percentage}%`, backgroundColor: cohort.color }}
                  />
                </div>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono pt-1 border-t border-slate-200/60 dark:border-slate-800 flex justify-between">
                <span>Capital Value:</span>
                <span className="font-bold text-slate-800 dark:text-slate-200">{formatINR(cohort.cost)}</span>
              </div>
            </div>
          ))}
        </div>

        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-100 dark:border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 font-semibold">
            <span>IT Endpoint Vintage Composition</span>
            <span className="font-mono text-slate-500 dark:text-slate-400 text-[11px]">
              Total IT Hardware Capital Spend: {formatINR(ageData.totalCost)}
            </span>
          </div>
          <div className="w-full h-2.5 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden flex">
            {ageData.cohorts.map((c) => {
              if (c.percentage === 0) return null;
              return (
                <div
                  key={c.id}
                  style={{ width: `${c.percentage}%`, backgroundColor: c.color }}
                  title={`${c.label}: ${c.count} units (${c.percentage}%)`}
                  className="h-full first:rounded-l-full last:rounded-r-full transition-all"
                />
              );
            })}
          </div>
        </div>
      </div>

      {/* ========================================================= */}
      {/* ROW 4: SAM RECLAMATION RADAR & IT 30-DAY URGENCY ALERTS   */}
      {/* ========================================================= */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch min-w-0">
        {/* Left: Software License Compliance & Reclamation Radar */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
          <div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800 mb-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                    Software Compliance &amp; Reclamation Radar
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    Idle seat candidates &amp; license pools requiring renewal or true-up
                  </p>
                </div>
              </div>
              <span className="text-[11px] font-mono font-bold text-indigo-600 dark:text-indigo-400 shrink-0">
                {licenses.length} Pools
              </span>
            </div>

            <div className="space-y-2.5">
              {licenses.slice(0, 5).map((lic) => {
                const total = Number(lic.total_seats) || 0;
                const alloc = Number(lic.allocated_seats) || 0;
                const pct = total > 0 ? Math.min(100, Math.round((alloc / total) * 100)) : 0;
                const isOver = lic.compliance_status === 'OVER_ALLOCATED' || alloc > total;
                const isExpiring =
                  lic.compliance_status === 'EXPIRING_SOON' || lic.compliance_status === 'EXPIRED';
                return (
                  <div
                    key={lic.id}
                    onClick={() => onNavigateTab('itam-software')}
                    className="p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/35 hover:bg-slate-50 dark:hover:bg-slate-800/70 transition cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <span className="font-bold text-slate-900 dark:text-slate-100 truncate block">
                          {lic.software_name}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {lic.publisher} · Renewal {lic.renewal_date || 'Perpetual'}
                        </span>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100">
                          {alloc}/{total} seats
                        </div>
                        <span
                          className={`text-[10px] font-bold uppercase ${
                            isOver
                              ? 'text-rose-600 dark:text-rose-400'
                              : isExpiring
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {lic.compliance_status.replace('_', ' ')}
                        </span>
                      </div>
                    </div>
                    <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full mt-2 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          isOver ? 'bg-rose-500' : isExpiring ? 'bg-amber-500' : 'bg-blue-600'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
              {licenses.length === 0 && (
                <div className="py-10 text-center text-xs text-slate-400">
                  No software entitlements recorded yet.
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
            <span className="text-slate-500 dark:text-slate-400">
              Idle reclamation potential:{' '}
              <strong className="font-mono text-amber-600 dark:text-amber-400">
                {formatINR(samMetrics.reclaimSavings)}
              </strong>{' '}
              ({samMetrics.reclaimCandidates.length} seats)
            </span>
            <button
              onClick={() => onNavigateTab('itam-software')}
              className="text-blue-600 dark:text-blue-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
            >
              <span>Reclaim &amp; Manage</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Right: IT 30-Day Urgency & Compliance Alerts */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs p-5 flex flex-col justify-between min-w-0">
          <div>
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800 mb-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                  <Bell className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                    IT 30-Day Urgency &amp; Compliance Alerts
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    Endpoint MDM drift, non-compliant devices &amp; expiring IT warranties/AMCs
                  </p>
                </div>
              </div>
              <span
                className={`text-[11px] font-mono font-bold shrink-0 ${
                  urgencyAlerts.totalCount > 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {urgencyAlerts.totalCount} Alert{urgencyAlerts.totalCount === 1 ? '' : 's'}
              </span>
            </div>

            {urgencyAlerts.totalCount === 0 ? (
              <div className="py-12 text-center space-y-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto" />
                <div className="text-sm font-bold text-slate-800 dark:text-slate-200">
                  All IT Endpoints Compliant &amp; Covered
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Zero MDM drift events and no IT warranties or AMCs expiring in the next 30 days.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {urgencyAlerts.nonCompliant.slice(0, 3).map((ep) => (
                  <button
                    key={`nc-${ep.id}`}
                    onClick={() => onSelectAsset(ep.id)}
                    className="w-full text-left p-3 rounded-xl border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/40 dark:bg-rose-950/20 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                        <span className="truncate">{ep.name}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate mt-0.5">
                        {ep.asset_number} · {ep.hostname || ep.site} · {ep.os_name || 'OS Unknown'}
                      </div>
                    </div>
                    <span className="text-[10px] font-bold uppercase text-rose-600 dark:text-rose-400 shrink-0">
                      {ep.compliance_status.replace('_', ' ')}
                    </span>
                  </button>
                ))}

                {urgencyAlerts.warrantyExpiring.slice(0, 2).map((ep) => (
                  <button
                    key={`war-${ep.id}`}
                    onClick={() => onSelectAsset(ep.id)}
                    className="w-full text-left p-3 rounded-xl border border-amber-200/80 dark:border-amber-900/50 bg-amber-50/40 dark:bg-amber-950/20 hover:bg-amber-50 dark:hover:bg-amber-950/40 transition flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        {ep.name}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate mt-0.5">
                        {ep.asset_number} · {ep.site} · Warranty Expiring
                      </div>
                    </div>
                    <span className="text-[11px] font-mono font-bold text-amber-600 dark:text-amber-400 shrink-0">
                      {ep.warrantyDaysRemaining}d left
                    </span>
                  </button>
                ))}

                {urgencyAlerts.amcExpiring.slice(0, 2).map((ep) => (
                  <button
                    key={`amc-${ep.id}`}
                    onClick={() => onSelectAsset(ep.id)}
                    className="w-full text-left p-3 rounded-xl border border-amber-200/80 dark:border-amber-900/50 bg-amber-50/40 dark:bg-amber-950/20 hover:bg-amber-50 dark:hover:bg-amber-950/40 transition flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                        {ep.name}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate mt-0.5">
                        {ep.asset_number} · {ep.site} · AMC Renewal Due
                      </div>
                    </div>
                    <span className="text-[11px] font-mono font-bold text-amber-600 dark:text-amber-400 shrink-0">
                      {ep.amcDaysRemaining}d left
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
            <span className="text-slate-500 dark:text-slate-400">
              {hamMetrics.inRepair} endpoint{hamMetrics.inRepair === 1 ? '' : 's'} currently in repair
            </span>
            <button
              onClick={() => onNavigateTab('itam-alerts')}
              className="text-blue-600 dark:text-blue-400 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
            >
              <span>Open IT Alerts &amp; Renewals</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
      {/* Multi-Device Holders & End-User Ratio Breakdown Dialog */}
      <EnterpriseDialog
        open={ratioModalOpen}
        onClose={() => setRatioModalOpen(false)}
        title="User : Device Ratio & Multi-Device Custodians"
        description="Shows how many personal end-user compute devices (Laptops, Workstations, Mobile/Tablets) exist per active employee, excluding servers, network gear & non-IT shared items."
        size="lg"
      >
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="ap-surface-subtle border rounded-lg p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                User : Device (Fleet)
              </div>
              <div className="text-lg font-bold font-mono tabular-nums text-cyan-600 dark:text-cyan-400 mt-0.5">
                {deviceRatioMetrics.activeEmployeeCount > 0
                  ? `1 : ${deviceRatioMetrics.fleetRatio.toFixed(2)}`
                  : '—'}
              </div>
              <div className="text-[10px] ap-text-muted">
                {deviceRatioMetrics.activeEmployeeCount} active users · {deviceRatioMetrics.endUserCount} EUC
              </div>
            </div>

            <div className="ap-surface-subtle border rounded-lg p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                Custodian : Device
              </div>
              <div className="text-lg font-bold font-mono tabular-nums ap-text mt-0.5">
                {deviceRatioMetrics.uniqueCustodianCount > 0
                  ? `1 : ${deviceRatioMetrics.assignedPerCustodian.toFixed(2)}`
                  : '—'}
              </div>
              <div className="text-[10px] ap-text-muted">
                {deviceRatioMetrics.uniqueCustodianCount} holders · {deviceRatioMetrics.assignedCount} assigned
              </div>
            </div>

            <div className="ap-surface-subtle border rounded-lg p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                Multi-Device Holders
              </div>
              <div
                className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${
                  deviceRatioMetrics.multiDeviceHolders.length > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {deviceRatioMetrics.multiDeviceHolders.length}
              </div>
              <div className="text-[10px] ap-text-muted">Holding 2+ active devices</div>
            </div>

            <div className="ap-surface-subtle border rounded-lg p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider ap-text-subtle">
                Unrecovered Exits
              </div>
              <div
                className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${
                  deviceRatioMetrics.exitedHolders.length > 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {deviceRatioMetrics.exitedHolders.length}
              </div>
              <div className="text-[10px] ap-text-muted">Inactive/left staff w/ devices</div>
            </div>
          </div>

          {deviceRatioMetrics.exitedHolders.length > 0 && (
            <div className="p-3 rounded-lg border border-rose-200 dark:border-rose-800/70 bg-rose-50/70 dark:bg-rose-950/35 space-y-2">
              <div className="font-bold text-rose-800 dark:text-rose-200 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>Action Required: Devices Held by Left / Inactive Employees</span>
              </div>
              <div className="space-y-1.5">
                {deviceRatioMetrics.exitedHolders.slice(0, 6).map((holder) => (
                  <div
                    key={`exit-${holder.employeeId}`}
                    className="flex flex-wrap items-center justify-between gap-2 text-[11px] bg-white/80 dark:bg-slate-900/80 px-2.5 py-1.5 rounded border border-rose-200/70 dark:border-rose-900/50"
                  >
                    <span className="font-semibold ap-text">
                      {holder.displayName}{' '}
                      <span className="font-mono text-[10px] text-rose-600 dark:text-rose-400">
                        ({holder.employmentStatus})
                      </span>
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {holder.devices.map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => {
                            setRatioModalOpen(false);
                            onSelectAsset(d.id);
                          }}
                          className="font-mono text-[10px] px-2 py-0.5 rounded bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-200 hover:underline cursor-pointer"
                        >
                          {d.asset_number}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <h4 className="font-bold ap-text mb-2">
              Employees Holding 2+ End-User Compute Devices ({deviceRatioMetrics.multiDeviceHolders.length})
            </h4>
            {deviceRatioMetrics.multiDeviceHolders.length === 0 ? (
              <div className="p-6 text-center ap-surface-subtle border rounded-lg ap-text-muted">
                Clean allocation — no active employee holds 2 or more end-user compute devices.
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto border ap-divider rounded-lg divide-y ap-divider">
                {deviceRatioMetrics.multiDeviceHolders.map((holder) => (
                  <div
                    key={holder.employeeId}
                    className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-[var(--ap-surface-hover)]"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold ap-text truncate">
                        {holder.displayName}{' '}
                        <span className="text-[11px] font-normal ap-text-muted">
                          · {holder.departmentName}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 mt-1.5">
                        {holder.devices.map((d) => (
                          <button
                            key={d.id}
                            type="button"
                            onClick={() => {
                              setRatioModalOpen(false);
                              onSelectAsset(d.id);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border ap-divider ap-surface-subtle text-[11px] font-mono hover:border-[var(--ap-primary)] cursor-pointer"
                          >
                            <span className="font-semibold" style={{ color: 'var(--ap-primary)' }}>
                              {d.asset_number}
                            </span>
                            <span className="ap-text-muted truncate max-w-[160px]">{d.name}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-amber-700 dark:text-amber-300 font-mono font-bold text-[11px] shrink-0 self-start sm:self-center">
                      {holder.devices.length} devices
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </EnterpriseDialog>
    </div>
  );
};
