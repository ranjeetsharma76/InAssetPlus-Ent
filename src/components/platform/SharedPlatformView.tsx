/**
 * Contracts & AMCs Register
 * Shared commercial ledger across ITAM, EAM, and Unified Asset Operations for:
 * - ISP / WAN Links (basic commercial details)
 * - Cloud Infrastructure (IaaS / PaaS usage caps)
 * - Master AMCs (multi-asset coverage, no double-counting)
 * - Equipment Leases / Rentals (with Lease Return / Renewal notice tracking)
 * - Software EA, Support SLAs & Extended Warranties
 * Note: Storerooms are governed centrally in Admin -> Master Data; Procurement PR/PO workflows belong in external ERP.
 */
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { fetchJson, fetchAllPages } from '../../lib/api.ts';
import { exportToCsv } from '../../lib/exportService.ts';
import { Site, Vendor, AssetCategory, Employee, User, Department, Asset } from '../../types/inasset.ts';
import { VendorContract, AssetDomain } from '../../types/itamEam.ts';
import { InAssetPageHeader, BadgeTone } from '../layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import { ContractFormModal } from './ContractFormModal.tsx';
import { ContractDetailDrawer } from './ContractDetailDrawer.tsx';
import { ProcurementWarrantyWorkbenchPanel } from './ProcurementWarrantyWorkbenchPanel.tsx';
import { ContractRenewalTimeline } from './ContractRenewalTimeline.tsx';
import {
  FileText,
  Plus,
  RefreshCw,
  X,
  ShoppingCart,
  ShieldAlert,
  Eye,
  Link2,
  Pencil,
  Wifi,
  Cloud,
  ShieldCheck,
  Repeat,
  Layers,
} from 'lucide-react';

interface SharedPlatformViewProps {
  selectedCompanyId: number | null;
  domainFilter?: AssetDomain | 'ALL';
  currentUser?: User | null;
  asOfDate?: string;
  sites: Site[];
  vendors: Vendor[];
  categories: AssetCategory[];
  employees: Employee[];
  departments?: Department[];
  assets?: Asset[];
  initialSubTab?: 'stockrooms' | 'contracts' | 'procurement';
  canMutate: boolean;
  onSelectAsset?: (assetId: number) => void;
  onAssetsMinted?: () => void;
}

type ContractCategoryFilter = 'ALL' | 'WAN_LINK' | 'CLOUD_IAAS' | 'AMC' | 'LEASE' | 'OTHER';

function formatINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

const CONTRACT_TYPE_LABELS: Record<VendorContract['contract_type'], string> = {
  WAN_LINK: 'WAN / ISP Link',
  CLOUD_IAAS: 'Cloud IaaS',
  AMC: 'Master AMC',
  LEASE: 'Equipment Lease',
  SOFTWARE_EA: 'Software EA',
  SLA: 'Support SLA',
  WARRANTY: 'Warranty',
};

export const SharedPlatformView: React.FC<SharedPlatformViewProps> = ({
  selectedCompanyId,
  domainFilter = 'ALL',
  currentUser,
  asOfDate,
  sites,
  vendors,
  departments = [],
  assets = [],
  initialSubTab,
  canMutate,
  onSelectAsset,
  onAssetsMinted,
}) => {
  const [workspaceMode, setWorkspaceMode] = useState<'contracts' | 'procurement' | 'warranties'>(
    initialSubTab === 'procurement' ? 'procurement' : 'contracts'
  );
  const [contracts, setContracts] = useState<VendorContract[]>([]);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [contractFilter, setContractFilter] = useState<ContractCategoryFilter>('ALL');
  const [contractModalOpen, setContractModalOpen] = useState(false);
  const [editingContract, setEditingContract] = useState<VendorContract | null>(null);
  const [inspectContractId, setInspectContractId] = useState<number | null>(null);
  const [inspectInitialTab, setInspectInitialTab] = useState<'schedule' | 'assets' | 'renew'>('schedule');

  const loadContracts = useCallback(async () => {
    try {
      setLoading(true);
      const qCompany = selectedCompanyId ? `company_id=${selectedCompanyId}` : '';
      const qDomain = domainFilter !== 'ALL' ? `domain=${domainFilter}` : '';
      const qs = [qCompany, qDomain].filter(Boolean).join('&');
      const rows = await fetchAllPages<VendorContract>(`/api/platform/contracts${qs ? `?${qs}` : ''}`);
      setContracts(rows || []);
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load contracts & AMCs' });
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, domainFilter]);

  useEffect(() => {
    loadContracts();
  }, [loadContracts]);

  const metrics = useMemo(() => {
    const totalAnnualValue = contracts.reduce((s, c) => s + (Number(c.annual_value) || 0), 0);
    const expiringCount = contracts.filter((c) => c.status === 'EXPIRING_SOON' || c.status === 'EXPIRED').length;
    const noticeUrgentCount = contracts.filter((c) => (c.days_to_notice_deadline ?? 999) <= 30 && c.status !== 'TERMINATED').length;
    const coveredAssets = contracts.reduce((s, c) => s + (Number(c.linked_assets_count) || 0), 0);
    const leaseCount = contracts.filter((c) => c.contract_type === 'LEASE').length;
    const wanCloudAnnual = contracts
      .filter((c) => c.contract_type === 'WAN_LINK' || c.contract_type === 'CLOUD_IAAS')
      .reduce((s, c) => s + (Number(c.annual_value) || 0), 0);
    return {
      totalAnnualValue,
      expiringCount,
      noticeUrgentCount,
      coveredAssets,
      leaseCount,
      wanCloudAnnual,
    };
  }, [contracts]);

  const filteredContracts = useMemo(() => {
    if (contractFilter === 'ALL') return contracts;
    if (contractFilter === 'OTHER') {
      return contracts.filter(
        (c) => c.contract_type === 'SOFTWARE_EA' || c.contract_type === 'SLA' || c.contract_type === 'WARRANTY'
      );
    }
    return contracts.filter((c) => c.contract_type === contractFilter);
  }, [contracts, contractFilter]);

  const categoryCounts = useMemo(
    () => ({
      ALL: contracts.length,
      WAN_LINK: contracts.filter((c) => c.contract_type === 'WAN_LINK').length,
      CLOUD_IAAS: contracts.filter((c) => c.contract_type === 'CLOUD_IAAS').length,
      AMC: contracts.filter((c) => c.contract_type === 'AMC').length,
      LEASE: contracts.filter((c) => c.contract_type === 'LEASE').length,
      OTHER: contracts.filter(
        (c) => c.contract_type === 'SOFTWARE_EA' || c.contract_type === 'SLA' || c.contract_type === 'WARRANTY'
      ).length,
    }),
    [contracts]
  );

  const handleContractSaved = async (saved: VendorContract, isEdit: boolean) => {
    setBanner({
      type: 'ok',
      text: isEdit
        ? `Updated ${saved.contract_number} (${saved.title}).`
        : `Registered ${saved.contract_number} (${saved.title}) in Contracts & AMCs.`,
    });
    await loadContracts();
    if (onAssetsMinted) onAssetsMinted();
  };

  const contractColumns = useMemo<ExtendedColumnDefinition<VendorContract>[]>(
    () => [
      {
        id: 'title',
        label: 'Contract # & Title',
        minWidth: 245,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.contract_number} ${row.title} ${row.account_reference || ''}`,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.title}</div>
            <div className="text-[11px] font-mono text-slate-500 flex items-center gap-1.5 flex-wrap">
              <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                {row.contract_number}
              </span>
              {row.account_reference && <span>· Ref: {row.account_reference}</span>}
              {(row.linked_assets_count || 0) > 0 && (
                <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                  · {row.linked_assets_count} asset(s)
                </span>
              )}
            </div>
          </div>
        ),
      },
      {
        id: 'contract_type',
        label: 'Type & Domain',
        minWidth: 175,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'WAN / ISP Link', value: 'WAN_LINK' },
          { label: 'Cloud IaaS', value: 'CLOUD_IAAS' },
          { label: 'Master AMC', value: 'AMC' },
          { label: 'Equipment Lease', value: 'LEASE' },
          { label: 'Software EA', value: 'SOFTWARE_EA' },
          { label: 'Support SLA', value: 'SLA' },
          { label: 'Warranty', value: 'WARRANTY' },
        ],
        accessor: (row) => row.contract_type,
        cell: (row) => (
          <div>
            <div className="flex items-center gap-1.5">
              <span
                className={`inline-flex px-2 py-0.5 rounded text-[10px] font-bold ${
                  row.contract_type === 'WAN_LINK'
                    ? 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300'
                    : row.contract_type === 'CLOUD_IAAS'
                    ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300'
                    : row.contract_type === 'LEASE'
                    ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300'
                    : row.contract_type === 'AMC'
                    ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                {CONTRACT_TYPE_LABELS[row.contract_type] || row.contract_type}
              </span>
              <span className="text-[10px] font-semibold text-slate-400">{row.domain_scope}</span>
            </div>
            {row.contract_type === 'WAN_LINK' && (row.bandwidth || row.link_role) && (
              <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300 mt-0.5">
                {row.bandwidth || '—'} · {row.link_role === 'BACKUP' ? 'Backup' : 'Primary'}
              </div>
            )}
            {row.contract_type === 'CLOUD_IAAS' && (
              <div className="text-[10px] text-slate-500 mt-0.5">Usage Cap · Cloud OpEx</div>
            )}
            {row.contract_type === 'LEASE' && (
              <div className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5">
                Rental OpEx · Return Notice {row.notice_period_days}d
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'vendor_name',
        label: 'Provider / Vendor',
        minWidth: 165,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.provider_name || ''} ${row.vendor_name || ''}`,
        cell: (row) => (
          <div className="font-medium text-slate-800 dark:text-slate-200 truncate max-w-[180px]">
            {row.provider_name || row.vendor_name || '—'}
          </div>
        ),
      },
      {
        id: 'site_name',
        label: 'Site / Scope',
        minWidth: 160,
        sortable: true,
        filterType: 'select',
        filterOptions: sites.map((s) => ({ label: s.name, value: s.name })),
        accessor: (row) => row.site_name || 'Corporate / All Sites',
        cell: (row) => (
          <div className="whitespace-nowrap">
            <div className="text-slate-800 dark:text-slate-200 font-medium truncate max-w-[165px]">
              {row.site_name || 'Corporate / All Sites'}
            </div>
            {row.location_number && (
              <div className="text-[10px] font-mono text-slate-400">{row.location_number}</div>
            )}
          </div>
        ),
      },
      {
        id: 'recurring_cost',
        label: 'Billing Cycle & Cost',
        minWidth: 145,
        align: 'right',
        sortable: true,
        accessor: (row) => Number(row.recurring_cost) || 0,
        cell: (row) => {
          const suffix =
            row.billing_cycle === 'MONTHLY'
              ? '/mo'
              : row.billing_cycle === 'QUARTERLY'
              ? '/qtr'
              : row.billing_cycle === 'ONE_TIME'
              ? 'once'
              : '/yr';
          return (
            <div className="font-mono tabular-nums text-right">
              <div className="font-semibold text-slate-800 dark:text-slate-200">
                {formatINR(row.recurring_cost)}
                <span className="text-[10px] font-normal text-slate-400">{suffix}</span>
              </div>
              <div className="text-[10px] text-slate-400">{row.billing_cycle}</div>
            </div>
          );
        },
      },
      {
        id: 'annual_value',
        label: 'Annual Value',
        minWidth: 130,
        align: 'right',
        sortable: true,
        filterType: 'numberRange',
        accessor: (row) => Number(row.annual_value) || 0,
        cell: (row) => (
          <span className="font-mono tabular-nums font-bold text-emerald-700 dark:text-emerald-300">
            {formatINR(row.annual_value)}
          </span>
        ),
      },
      {
        id: 'end_date',
        label: 'Expiry & Notice By',
        minWidth: 165,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.end_date} ${row.notice_deadline_date || ''}`,
        cell: (row) => {
          const noticeUrgent = (row.days_to_notice_deadline ?? 999) <= 15;
          return (
            <div className="font-mono tabular-nums">
              <div className="text-slate-700 dark:text-slate-300 text-[11px] font-semibold">
                {row.end_date}
              </div>
              <div
                className={`text-[10px] mt-0.5 ${
                  noticeUrgent
                    ? 'text-rose-600 dark:text-rose-400 font-bold'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Notice: {row.notice_deadline_date || '—'} ({row.notice_period_days}d)
              </div>
            </div>
          );
        },
      },
      {
        id: 'status',
        label: 'Status',
        minWidth: 125,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Active', value: 'ACTIVE' },
          { label: 'Expiring Soon', value: 'EXPIRING_SOON' },
          { label: 'Expired', value: 'EXPIRED' },
          { label: 'Terminated', value: 'TERMINATED' },
        ],
        accessor: (row) => row.status,
        cell: (row) => (
          <div className="space-y-0.5">
            <span
              className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                row.status === 'ACTIVE'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
                  : row.status === 'EXPIRING_SOON'
                  ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                  : 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70'
              }`}
            >
              {row.status.replace('_', ' ')}
            </span>
            {row.contract_type === 'LEASE' && row.status !== 'ACTIVE' && (
              <div className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                Return / Renewal
              </div>
            )}
          </div>
        ),
      },
      // Optional Columns (Hidden by default, toggleable via Column Settings)
      {
        id: 'bandwidth_role',
        label: 'Bandwidth & Link Role',
        minWidth: 150,
        defaultVisible: false,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.bandwidth || ''} ${row.link_role || ''}`,
        cell: (row) => (
          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
            {row.bandwidth ? `${row.bandwidth} (${row.link_role || 'PRIMARY'})` : '—'}
          </span>
        ),
      },
      {
        id: 'account_reference',
        label: 'Account / Circuit Ref',
        minWidth: 155,
        defaultVisible: false,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.account_reference || '',
        cell: (row) => (
          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
            {row.account_reference || '—'}
          </span>
        ),
      },
      {
        id: 'location_number',
        label: 'Location Number',
        minWidth: 130,
        defaultVisible: false,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.location_number || '',
        cell: (row) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {row.location_number || '—'}
          </span>
        ),
      },
      {
        id: 'department_name',
        label: 'Cost Center / Dept',
        minWidth: 145,
        defaultVisible: false,
        sortable: true,
        filterType: 'select',
        filterOptions: departments.map((d) => ({ label: d.name, value: d.name })),
        accessor: (row) => row.department_name || '',
        cell: (row) => (
          <span className="text-slate-700 dark:text-slate-300">{row.department_name || 'Shared'}</span>
        ),
      },
      {
        id: 'linked_assets_count',
        label: 'Covered Assets',
        minWidth: 115,
        align: 'right',
        defaultVisible: false,
        sortable: true,
        accessor: (row) => Number(row.linked_assets_count) || 0,
        cell: (row) => (
          <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
            {row.linked_assets_count || 0}
          </span>
        ),
      },
      {
        id: 'auto_renew',
        label: 'Auto-Renew',
        minWidth: 105,
        align: 'center',
        defaultVisible: false,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Yes', value: '1' },
          { label: 'No', value: '0' },
        ],
        accessor: (row) => (row.auto_renew ? '1' : '0'),
        cell: (row) => (
          <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
            {row.auto_renew ? 'Yes' : 'No'}
          </span>
        ),
      },
      {
        id: 'start_date',
        label: 'Start Date',
        minWidth: 115,
        defaultVisible: false,
        sortable: true,
        accessor: (row) => row.start_date || '',
        cell: (row) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {row.start_date || '—'}
          </span>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 140,
        align: 'right',
        sortable: false,
        cell: (row) => (
          <div
            className="inline-flex items-center justify-end gap-1"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              title="Inspect Commercial Details & OpEx Schedule"
              onClick={() => {
                setInspectInitialTab('schedule');
                setInspectContractId(row.id);
              }}
              className="p-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-indigo-600 cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
            {(row.contract_type === 'AMC' ||
              row.contract_type === 'LEASE' ||
              row.contract_type === 'SLA' ||
              row.contract_type === 'WARRANTY') && (
              <button
                type="button"
                title="Link / Manage Covered Assets"
                onClick={() => {
                  setInspectInitialTab('assets');
                  setInspectContractId(row.id);
                }}
                className="p-1.5 rounded-md hover:bg-emerald-50 dark:hover:bg-emerald-950/50 text-slate-600 dark:text-slate-300 hover:text-emerald-600 cursor-pointer"
              >
                <Link2 className="w-3.5 h-3.5" />
              </button>
            )}
            {canMutate && (
              <>
                <button
                  type="button"
                  title="Renew Contract"
                  onClick={() => {
                    setInspectInitialTab('renew');
                    setInspectContractId(row.id);
                  }}
                  className="p-1.5 rounded-md hover:bg-blue-50 dark:hover:bg-blue-950/50 text-slate-600 dark:text-slate-300 hover:text-blue-600 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  title="Edit Contract"
                  onClick={() => {
                    setEditingContract(row);
                    setContractModalOpen(true);
                  }}
                  className="p-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 hover:text-indigo-600 cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        ),
      },
    ],
    [canMutate, sites, departments]
  );

  const badgeTone: BadgeTone =
    domainFilter === 'ITAM' ? 'blue' : domainFilter === 'EAM' ? 'amber' : 'indigo';
  const badgeLabel =
    domainFilter === 'ITAM'
      ? 'ITAM · Contracts & AMCs'
      : domainFilter === 'EAM'
      ? 'EAM · Contracts & AMCs'
      : 'Unified Contracts & AMCs';

  const primaryBtnClass =
    domainFilter === 'ITAM'
      ? 'bg-blue-600 hover:bg-blue-700'
      : domainFilter === 'EAM'
      ? 'bg-amber-600 hover:bg-amber-700'
      : 'bg-indigo-600 hover:bg-indigo-700';

  const handleExportContracts = () => {
    exportToCsv({
      filename: `InAsset_Contracts_AMCs_${domainFilter}_${asOfDate || 'export'}.csv`,
      data: filteredContracts,
      columns: [
        { header: 'Contract Number', accessor: (r) => r.contract_number },
        { header: 'Title', accessor: (r) => r.title },
        { header: 'Category', accessor: (r) => CONTRACT_TYPE_LABELS[r.contract_type] || r.contract_type },
        { header: 'Domain Scope', accessor: (r) => r.domain_scope },
        { header: 'Provider / Vendor', accessor: (r) => r.provider_name || r.vendor_name || '' },
        { header: 'Bandwidth (WAN)', accessor: (r) => r.bandwidth || '' },
        { header: 'Link Role (WAN)', accessor: (r) => r.link_role || '' },
        { header: 'Site', accessor: (r) => r.site_name || '' },
        { header: 'Location Number', accessor: (r) => r.location_number || '' },
        { header: 'Department / Cost Center', accessor: (r) => r.department_name || '' },
        { header: 'Account / Circuit Ref', accessor: (r) => r.account_reference || '' },
        { header: 'Billing Cycle', accessor: (r) => r.billing_cycle },
        { header: 'Recurring Cost (INR)', accessor: (r) => r.recurring_cost },
        { header: 'Annualized Value (INR)', accessor: (r) => r.annual_value },
        { header: 'Start Date', accessor: (r) => r.start_date },
        { header: 'End Date', accessor: (r) => r.end_date },
        { header: 'Notice Period (Days)', accessor: (r) => r.notice_period_days },
        { header: 'Notice Deadline', accessor: (r) => r.notice_deadline_date || '' },
        { header: 'Covered Assets', accessor: (r) => r.linked_assets_count || 0 },
        { header: 'Auto-Renew', accessor: (r) => (r.auto_renew ? 'Yes' : 'No') },
        { header: 'Status', accessor: (r) => r.status },
      ],
    });
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Contracts & AMCs"
        badge={{ label: badgeLabel, tone: badgeTone }}
        description="Commercial agreements for ISP/WAN links, Cloud IaaS OpEx accounts, Master AMCs, Rented/Leased equipment, and Vendor SLAs."
        asOfDate={asOfDate}
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadContracts}
              className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition cursor-pointer"
              title="Refresh"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            {canMutate && (
              <button
                type="button"
                onClick={() => {
                  setEditingContract(null);
                  setContractModalOpen(true);
                }}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg ${primaryBtnClass} text-white text-xs font-semibold transition cursor-pointer shadow-xs whitespace-nowrap`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Register Contract</span>
              </button>
            )}
          </div>
        }
        tabs={
          workspaceMode === 'contracts'
            ? [
                { id: 'ALL', label: 'All Agreements', icon: Layers, count: categoryCounts.ALL },
                { id: 'WAN_LINK', label: 'WAN / ISP Links', icon: Wifi, count: categoryCounts.WAN_LINK },
                { id: 'CLOUD_IAAS', label: 'Cloud IaaS', icon: Cloud, count: categoryCounts.CLOUD_IAAS },
                { id: 'AMC', label: 'Master AMCs', icon: ShieldCheck, count: categoryCounts.AMC },
                { id: 'LEASE', label: 'Equipment Leases', icon: Repeat, count: categoryCounts.LEASE },
                { id: 'OTHER', label: 'EA / SLA / Warranty', icon: FileText, count: categoryCounts.OTHER },
              ]
            : undefined
        }
        activeTab={contractFilter}
        onTabChange={(id) => setContractFilter(id as ContractCategoryFilter)}
      />

      {/* Wave 6F Commercial Governance Mode Switcher */}
      <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex-wrap">
        {[
          { id: 'contracts' as const, label: 'Contracts & AMCs', icon: FileText },
          { id: 'procurement' as const, label: 'Procurement, GRN & Capitalization', icon: ShoppingCart },
          { id: 'warranties' as const, label: 'Warranty Claims & Contract SLAs', icon: ShieldAlert },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = workspaceMode === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setWorkspaceMode(tab.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                active
                  ? 'bg-white dark:bg-slate-800 text-indigo-700 dark:text-indigo-300 shadow-2xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {workspaceMode !== 'contracts' ? (
        <ProcurementWarrantyWorkbenchPanel
          selectedCompanyId={selectedCompanyId}
          domainFilter={domainFilter}
          mode={workspaceMode}
          vendors={vendors}
          departments={departments}
          assets={assets}
          contracts={contracts}
          canMutate={canMutate}
          onAssetsMinted={onAssetsMinted}
        />
      ) : (
        <>
      {/* 3 Finance-style KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Annualized Contract OpEx
          </span>
          <div className="text-3xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono">
            {formatINR(metrics.totalAnnualValue)}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{contracts.length} Active Agreements</span>
            <span>WAN+Cloud: {formatINR(metrics.wanCloudAnnual)}</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Covered Fleet &amp; Leases
          </span>
          <div className="text-3xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">
            {metrics.coveredAssets}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>Linked Assets under AMC / Lease</span>
            <span>{metrics.leaseCount} Rental Lease(s)</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Renewals &amp; Notice Windows
          </span>
          <div
            className={`text-3xl font-extrabold font-mono ${
              metrics.expiringCount > 0 || metrics.noticeUrgentCount > 0
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {metrics.expiringCount}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>Expiring / Expired</span>
            <span>{metrics.noticeUrgentCount} Notice Due &le; 30d</span>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`px-4 py-2.5 rounded-lg border text-xs font-medium flex items-center justify-between ${
            banner.type === 'ok'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="cursor-pointer opacity-70 hover:opacity-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <ContractRenewalTimeline contracts={filteredContracts} asOfDate={asOfDate} />

      <InAssetDataGrid<VendorContract>
        moduleKey={`platform-contracts-v2-${domainFilter}`}
        userId={currentUser?.id}
        data={filteredContracts}
        columns={contractColumns}
        keyField="id"
        defaultSortField="end_date"
        defaultSortDirection="asc"
        onRowClick={(row) => {
          setInspectInitialTab('schedule');
          setInspectContractId(row.id);
        }}
        onExportCsv={handleExportContracts}
        searchPlaceholder="Search contract #, title, provider, site, bandwidth, or account ref..."
        emptyMessage="No contracts or recurring services found in this category."
      />

      <ContractFormModal
        isOpen={contractModalOpen}
        onClose={() => {
          setContractModalOpen(false);
          setEditingContract(null);
        }}
        onSaved={handleContractSaved}
        editingContract={editingContract}
        selectedCompanyId={selectedCompanyId}
        domainFilter={domainFilter}
        sites={sites}
        vendors={vendors}
        departments={departments}
      />

      <ContractDetailDrawer
        contractId={inspectContractId}
        initialTab={inspectInitialTab}
        onClose={() => setInspectContractId(null)}
        canMutate={canMutate}
        allAssets={assets}
        onSelectAsset={onSelectAsset}
        onEditContract={(ct) => {
          setInspectContractId(null);
          setEditingContract(ct);
          setContractModalOpen(true);
        }}
        onMutated={async () => {
          await loadContracts();
          if (onAssetsMinted) onAssetsMinted();
        }}
      />
        </>
      )}
    </div>
  );
};
