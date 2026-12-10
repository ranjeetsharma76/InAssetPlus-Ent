/**
 * ITAM Hardware Asset Register (HAM)
 * Utilizes the standard InAssetDataGrid & InAssetPageHeader table, tabs, funnel filters,
 * column visibility/reorder, CSV export/import, and full row actions — enriched with HAM telemetry.
 */
import React, { useState, useMemo } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { Asset, User, Site, Department, AssetCategory } from '../../types/inasset.ts';
import { ItamHardwareRecord } from '../../types/itamEam.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { exportToCsv } from '../../lib/exportService.ts';
import {
  PlusCircle,
  QrCode,
  Printer,
  ArrowRightLeft,
  Eye,
  Trash2,
  UserCheck,
  PackageCheck,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Layers,
  Pencil,
  ShieldCheck,
  Cpu,
  X,
  Save,
} from 'lucide-react';

type RegisterTab = 'all' | 'allocated' | 'available';
type StockSubFilter = 'all-stock' | 'new-stock' | 'returned-stock';

type MergedItamAsset = Asset & {
  ham?: ItamHardwareRecord;
  hostname?: string | null;
  os_name?: string | null;
  os_version?: string | null;
  firmware_version?: string | null;
  ip_address?: string | null;
  mac_address?: string | null;
  cpu_spec?: string | null;
  ram_gb?: number | null;
  storage_gb?: number | null;
  mdm_enrolled?: number;
  stockroom_name?: string | null;
  po_number?: string | null;
  contract_number?: string | null;
  contract_title?: string | null;
  contract_type?: ItamHardwareRecord['contract_type'];
  compliance_status: 'COMPLIANT' | 'DRIFT' | 'NON_COMPLIANT' | 'UNKNOWN';
};

interface ItamHardwareTabProps {
  baseAssets: Asset[];
  hardware: ItamHardwareRecord[];
  currentUser: User | null;
  categories: AssetCategory[];
  sites: Site[];
  departments: Department[];
  asOfDate: string;
  canMutate: boolean;
  onSelectAsset: (assetId: number) => void;
  onOpenRegisterModal: () => void;
  onOpenEditModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenBulkImportModal?: () => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onOpenQrModal: (asset: Asset) => void;
  onOpenPrintModal: (asset: Asset) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  onRefresh: () => void;
}

export const ItamHardwareTab: React.FC<ItamHardwareTabProps> = ({
  baseAssets,
  hardware,
  currentUser,
  categories,
  sites,
  asOfDate,
  canMutate,
  onSelectAsset,
  onOpenRegisterModal,
  onOpenEditModal,
  onOpenAmcRenewalModal,
  onOpenBulkImportModal,
  onOpenCustodyModal,
  onOpenQrModal,
  onOpenPrintModal,
  onOpenDisposalModal,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<RegisterTab>('all');
  const [stockSubFilter, setStockSubFilter] = useState<StockSubFilter>('all-stock');
  const [editing, setEditing] = useState<MergedItamAsset | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [form, setForm] = useState({
    hostname: '',
    os_name: '',
    os_version: '',
    firmware_version: '',
    ip_address: '',
    mac_address: '',
    cpu_spec: '',
    ram_gb: '',
    storage_gb: '',
    mdm_enrolled: true,
    ownership_type: 'OWNED' as 'OWNED' | 'LEASED' | 'RENTED',
    compliance_status: 'COMPLIANT' as MergedItamAsset['compliance_status'],
  });

  // Merge rich Base Assets (NBV, Verification, AMC, Custody) with ITAM HAM telemetry
  const mergedItamAssets = useMemo<MergedItamAsset[]>(() => {
    const hamById = new Map<number, ItamHardwareRecord>();
    for (const h of hardware) hamById.set(h.id, h);

    const itBase = baseAssets.filter(
      (a) => (a.asset_domain || 'ITAM') === 'ITAM' || hamById.has(a.id)
    );

    if (itBase.length > 0) {
      return itBase.map((a) => {
        const h = hamById.get(a.id);
        return {
          ...a,
          ownership_type: h?.ownership_type || a.ownership_type || 'OWNED',
          ham: h,
          hostname: h?.hostname ?? null,
          os_name: h?.os_name ?? null,
          os_version: h?.os_version ?? null,
          firmware_version: h?.firmware_version ?? null,
          ip_address: h?.ip_address ?? null,
          mac_address: h?.mac_address ?? null,
          cpu_spec: h?.cpu_spec ?? null,
          ram_gb: h?.ram_gb ?? null,
          storage_gb: h?.storage_gb ?? null,
          mdm_enrolled: h?.mdm_enrolled ?? 0,
          stockroom_name: h?.stockroom_name ?? null,
          po_number: h?.po_number ?? a.purchase_order_number ?? null,
          contract_number: h?.contract_number ?? null,
          contract_title: h?.contract_title ?? null,
          contract_type: h?.contract_type ?? null,
          compliance_status: h?.compliance_status || 'COMPLIANT',
        };
      });
    }

    // Fallback if baseAssets hasn't loaded yet
    return hardware.map((h) => ({
      id: h.id,
      company_id: h.company_id,
      asset_number: h.asset_number,
      asset_tag: h.asset_tag || undefined,
      name: h.name,
      category_id: 0,
      category_name: h.category_name,
      serial_number: h.serial_number || undefined,
      manufacturer: h.manufacturer || undefined,
      model: h.model || undefined,
      site_id: 0,
      site_name: h.site_name,
      department_name: h.department_name,
      assigned_employee_id: h.assigned_employee_id ?? null,
      assigned_employee_name: h.assigned_employee_name || undefined,
      vendor_name: h.vendor_name || undefined,
      po_number: h.po_number || undefined,
      acquisition_date: h.acquisition_date || '',
      acquisition_cost: h.acquisition_cost,
      warranty_end_date: h.warranty_end_date || undefined,
      currency_code: 'INR',
      capitalization_type: 'CAPITALIZED' as const,
      ownership_type: (h.ownership_type || 'OWNED') as Asset['ownership_type'],
      condition_code: 'GOOD' as const,
      created_at: '',
      updated_at: '',
      netBookValue: h.acquisition_cost,
      status: h.status as Asset['status'],
      asset_domain: 'ITAM',
      ham: h,
      hostname: h.hostname,
      os_name: h.os_name,
      os_version: h.os_version,
      firmware_version: h.firmware_version,
      ip_address: h.ip_address,
      mac_address: h.mac_address,
      cpu_spec: h.cpu_spec,
      ram_gb: h.ram_gb,
      storage_gb: h.storage_gb,
      mdm_enrolled: h.mdm_enrolled,
      stockroom_name: h.stockroom_name ?? null,
      contract_number: h.contract_number ?? null,
      contract_title: h.contract_title ?? null,
      contract_type: h.contract_type ?? null,
      compliance_status: h.compliance_status || 'COMPLIANT',
    }));
  }, [baseAssets, hardware]);

  const tabFilteredAssets = useMemo(() => {
    return mergedItamAssets.filter((asset) => {
      if (activeTab === 'allocated') {
        if (!asset.assigned_employee_id) return false;
      } else if (activeTab === 'available') {
        const isDamaged = asset.condition_code === 'DAMAGED' || asset.condition_code === 'POOR';
        if (asset.assigned_employee_id || asset.status !== 'IN_STOCK' || isDamaged) return false;

        if (stockSubFilter === 'new-stock') {
          const isReturned = asset.notes && asset.notes.toLowerCase().includes('return');
          if (isReturned) return false;
        } else if (stockSubFilter === 'returned-stock') {
          const isReturned = asset.notes && asset.notes.toLowerCase().includes('return');
          if (!isReturned) return false;
        }
      }
      return true;
    });
  }, [mergedItamAssets, activeTab, stockSubFilter]);

  const counts = useMemo(() => {
    const all = mergedItamAssets.length;
    const allocated = mergedItamAssets.filter((a) => Boolean(a.assigned_employee_id)).length;
    const available = mergedItamAssets.filter(
      (a) =>
        !a.assigned_employee_id &&
        a.status === 'IN_STOCK' &&
        a.condition_code !== 'DAMAGED' &&
        a.condition_code !== 'POOR'
    ).length;
    return { all, allocated, available };
  }, [mergedItamAssets]);

  const formatINR = (amount: number | string | undefined | null) => {
    if (amount === undefined || amount === null || amount === '') return '₹0.00';
    const num = Number(amount);
    if (isNaN(num)) return '₹0.00';
    return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const openTelemetryEditor = (row: MergedItamAsset) => {
    setEditing(row);
    setForm({
      hostname: row.hostname || '',
      os_name: row.os_name || '',
      os_version: row.os_version || '',
      firmware_version: row.firmware_version || '',
      ip_address: row.ip_address || '',
      mac_address: row.mac_address || '',
      cpu_spec: row.cpu_spec || '',
      ram_gb: row.ram_gb ? String(row.ram_gb) : '',
      storage_gb: row.storage_gb ? String(row.storage_gb) : '',
      mdm_enrolled: Boolean(row.mdm_enrolled),
      ownership_type: (row.ownership_type || 'OWNED') as 'OWNED' | 'LEASED' | 'RENTED',
      compliance_status: row.compliance_status || 'COMPLIANT',
    });
  };

  const handleSaveTelemetry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    try {
      setSaving(true);
      await fetchJson(`/api/itam/hardware/${editing.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          ram_gb: form.ram_gb ? Number(form.ram_gb) : null,
          storage_gb: form.storage_gb ? Number(form.storage_gb) : null,
        }),
      });
      setEditing(null);
      setFeedback(`Updated HAM telemetry (OS/IP/MAC/MDM) for ${editing.asset_number}.`);
      onRefresh();
    } catch (err: any) {
      setFeedback(err?.message || 'Failed to update hardware telemetry');
    } finally {
      setSaving(false);
    }
  };

  const handleExportCsv = () => {
    exportToCsv(
      `InAsset_ITAM_Register_${activeTab}_${asOfDate}`,
      [
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Tag', accessor: (a) => a.asset_tag || '' },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Manufacturer', accessor: (a) => a.manufacturer || '' },
        { header: 'Model', accessor: (a) => a.model || '' },
        { header: 'Serial Number', accessor: (a) => a.serial_number || '' },
        { header: 'Hostname', accessor: (a) => a.hostname || '' },
        { header: 'OS / Firmware', accessor: (a) => `${a.os_name || ''} ${a.os_version || ''}`.trim() },
        { header: 'IP Address', accessor: (a) => a.ip_address || '' },
        { header: 'MAC Address', accessor: (a) => a.mac_address || '' },
        { header: 'HAM Compliance', accessor: (a) => a.compliance_status },
        { header: 'Ownership Type', accessor: (a) => a.ownership_type || 'OWNED' },
        { header: 'Master Contract', accessor: (a) => a.contract_number || '' },
        { header: 'Site / Facility', accessor: (a) => a.site_name || '' },
        { header: 'Assigned Custodian', accessor: (a) => a.assigned_employee_name || 'Unassigned' },
        { header: 'Acquisition Cost (INR)', accessor: (a) => a.acquisition_cost },
        { header: 'Net Book Value (INR)', accessor: (a) => a.netBookValue },
        { header: 'Status', accessor: (a) => a.status },
        { header: 'Condition', accessor: (a) => a.condition_code || '' },
      ],
      tabFilteredAssets
    );
  };

  const itCategories = useMemo(() => {
    const names = new Set(mergedItamAssets.map((a) => a.category_name).filter(Boolean) as string[]);
    const list = categories.filter((c) => names.size === 0 || names.has(c.name));
    return (list.length > 0 ? list : categories).map((c) => ({ label: c.name, value: c.name }));
  }, [categories, mergedItamAssets]);

  const gridColumns = useMemo<ExtendedColumnDefinition<MergedItamAsset>[]>(() => {
    return [
      {
        id: 'asset_number',
        label: 'Asset Number',
        minWidth: 150,
        accessor: (a) => a.asset_number,
        cell: (asset) => (
          <div className="font-mono font-bold text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
            <div>{asset.asset_number}</div>
            {asset.asset_tag && (
              <span className="text-[10px] text-slate-500 dark:text-slate-400 font-normal block font-sans">
                Tag: {asset.asset_tag}
              </span>
            )}
          </div>
        ),
      },
      {
        id: 'name',
        label: 'Asset Specs & Custodian',
        minWidth: 220,
        accessor: (a) =>
          `${a.name} ${a.manufacturer || ''} ${a.model || ''} ${a.serial_number || ''} ${a.hostname || ''} ${a.ip_address || ''} ${a.assigned_employee_name || ''}`,
        cell: (asset) => (
          <div className="max-w-xs">
            <div className="font-bold text-slate-900 dark:text-slate-100 truncate">{asset.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {asset.manufacturer} {asset.model}
              {asset.serial_number && ` • SN: ${asset.serial_number}`}
            </div>
            <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300 truncate mt-0.5 flex items-center gap-1.5">
              {asset.assigned_employee_name ? (
                <span className="text-slate-800 dark:text-slate-200 font-semibold">
                  {asset.assigned_employee_name}
                </span>
              ) : (
                <span className="text-slate-400 italic font-normal">Unassigned / In Stock</span>
              )}
            </div>
          </div>
        ),
      },
      {
        id: 'category_name',
        label: 'Category',
        minWidth: 120,
        filterType: 'select',
        filterOptions: itCategories,
        accessor: (a) => a.category_name || '',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <span className="inline-block px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
              {asset.category_name}
            </span>
            <div className="text-[10px] font-mono text-slate-400 mt-0.5">{asset.book_method || 'SLM'}</div>
          </div>
        ),
      },
      {
        id: 'endpoint_network',
        label: 'Hostname / IP & OS',
        minWidth: 165,
        accessor: (a) => `${a.hostname || ''} ${a.ip_address || ''} ${a.os_name || ''} ${a.os_version || ''}`,
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200">
              {asset.hostname || '—'}
            </div>
            <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
              {asset.ip_address || 'No IP'}
              {asset.os_name ? ` · ${asset.os_name}` : ''}
            </div>
          </div>
        ),
      },
      {
        id: 'ownership_contract',
        label: 'Ownership & Contract',
        minWidth: 155,
        filterType: 'select',
        filterOptions: [
          { label: 'Owned (CapEx)', value: 'OWNED' },
          { label: 'Leased (OpEx)', value: 'LEASED' },
          { label: 'Rented (OpEx)', value: 'RENTED' },
        ],
        accessor: (a) => a.ownership_type || 'OWNED',
        cell: (asset) => {
          const isLeased = asset.ownership_type === 'LEASED' || asset.ownership_type === 'RENTED';
          return (
            <div className="whitespace-nowrap">
              <span
                className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                  isLeased
                    ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                }`}
              >
                {isLeased ? (asset.ownership_type === 'RENTED' ? 'Rented' : 'Leased') : 'Owned'}
              </span>
              {asset.contract_number ? (
                <div
                  className="text-[10px] font-mono text-indigo-600 dark:text-indigo-400 mt-0.5 truncate max-w-[145px]"
                  title={asset.contract_title || asset.contract_number}
                >
                  {asset.contract_number}
                  {asset.contract_type ? ` (${asset.contract_type})` : ''}
                </div>
              ) : (
                <div className="text-[10px] text-slate-400 mt-0.5">No Master Contract</div>
              )}
            </div>
          );
        },
      },
      {
        id: 'site_name',
        label: 'Location / Site',
        minWidth: 130,
        filterType: 'select',
        filterOptions: sites.map((s) => ({ label: s.name, value: s.name })),
        accessor: (a) => a.site_name || '',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="font-medium text-slate-800 dark:text-slate-200">{asset.site_name}</div>
            <div className="text-[10px] text-slate-400 truncate max-w-[130px]">
              {asset.current_location_text || asset.department_name || 'Standard Premises'}
            </div>
          </div>
        ),
      },
      {
        id: 'netBookValue',
        label: 'Net Book Value',
        minWidth: 130,
        align: 'right',
        filterType: 'numberRange',
        accessor: (a) => a.netBookValue,
        cell: (asset) => (
          <div className="text-right font-mono whitespace-nowrap">
            <div className="font-bold text-emerald-700 dark:text-emerald-300">
              {formatINR(asset.netBookValue)}
            </div>
            <div className="text-[10px] text-slate-400 font-normal">
              Cost: {formatINR(asset.acquisition_cost)}
            </div>
          </div>
        ),
      },
      {
        id: 'compliance_status',
        label: 'HAM Compliance',
        minWidth: 120,
        align: 'center',
        filterType: 'select',
        filterOptions: [
          { label: 'COMPLIANT', value: 'COMPLIANT' },
          { label: 'DRIFT', value: 'DRIFT' },
          { label: 'NON_COMPLIANT', value: 'NON_COMPLIANT' },
        ],
        accessor: (a) => a.compliance_status,
        cell: (asset) => (
          <div className="text-center whitespace-nowrap">
            <span
              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${
                asset.compliance_status === 'COMPLIANT'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70'
                  : asset.compliance_status === 'DRIFT'
                  ? 'bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70'
                  : 'bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70'
              }`}
            >
              {asset.compliance_status.replace('_', ' ')}
            </span>
            <div className="text-[10px] text-slate-400 mt-0.5">
              {asset.mdm_enrolled ? 'MDM Enrolled' : 'Unmanaged'}
            </div>
          </div>
        ),
      },
      {
        id: 'verification_status',
        label: 'Verification Status',
        minWidth: 130,
        align: 'center',
        defaultVisible: false,
        filterType: 'select',
        filterOptions: [
          { label: 'Verified (Within 90d)', value: 'VERIFIED' },
          { label: 'Due Soon (< 30d)', value: 'DUE_SOON' },
          { label: 'Overdue Audit', value: 'OVERDUE' },
          { label: 'Discrepancy Open', value: 'DISCREPANCY' },
          { label: 'Not Verified', value: 'NOT_VERIFIED' },
        ],
        accessor: (a) => a.verification_status || 'NOT_VERIFIED',
        cell: (asset) => {
          const v = asset.verification_status;
          return (
            <div className="text-center whitespace-nowrap">
              {v === 'VERIFIED' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
                  <CheckCircle2 className="w-3 h-3" /> Verified
                </span>
              )}
              {v === 'DUE_SOON' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                  <Clock className="w-3 h-3" /> Due Soon
                </span>
              )}
              {v === 'OVERDUE' && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70">
                  <AlertTriangle className="w-3 h-3" /> Overdue
                </span>
              )}
              {(!v || v === 'NOT_VERIFIED' || v === 'DISCREPANCY') && (
                <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800">
                  {v === 'DISCREPANCY' ? 'Discrepancy' : 'Not Verified'}
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: 'status',
        label: 'Status / Condition',
        minWidth: 120,
        align: 'center',
        filterType: 'select',
        filterOptions: [
          { label: 'IN_USE', value: 'IN_USE' },
          { label: 'IN_STOCK', value: 'IN_STOCK' },
          { label: 'IN_REPAIR', value: 'IN_REPAIR' },
          { label: 'PENDING_DISPOSAL', value: 'PENDING_DISPOSAL' },
          { label: 'DISPOSED', value: 'DISPOSED' },
        ],
        accessor: (a) => a.status,
        cell: (asset) => (
          <div className="text-center whitespace-nowrap">
            <span
              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${
                asset.status === 'IN_USE'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70'
                  : asset.status === 'IN_STOCK'
                  ? 'bg-blue-50 dark:bg-blue-950/45 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/70'
                  : asset.status === 'DISPOSED'
                  ? 'bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70'
                  : 'bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70'
              }`}
            >
              {asset.status}
            </span>
            <div className="text-[10px] text-slate-400 mt-0.5 font-medium">{asset.condition_code}</div>
          </div>
        ),
      },
      // Optional ITAM Columns (toggleable via Column Settings)
      {
        id: 'serial_number',
        label: 'Serial Number',
        minWidth: 145,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.serial_number || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
            {asset.serial_number || '—'}
          </span>
        ),
      },
      {
        id: 'manufacturer_model',
        label: 'Manufacturer & Model',
        minWidth: 165,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => `${a.manufacturer || ''} ${a.model || ''}`,
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="font-medium text-slate-800 dark:text-slate-200">
              {asset.manufacturer || '—'}
            </div>
            <div className="text-[10px] text-slate-500">{asset.model || '—'}</div>
          </div>
        ),
      },
      {
        id: 'hardware_specs',
        label: 'CPU / RAM / Storage',
        minWidth: 170,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) =>
          `${a.cpu_spec || ''} ${a.ram_gb ? `${a.ram_gb}GB` : ''} ${a.storage_gb ? `${a.storage_gb}GB` : ''}`,
        cell: (asset) => (
          <div className="font-mono text-[11px] whitespace-nowrap">
            <div className="text-slate-800 dark:text-slate-200 truncate max-w-[165px]">
              {asset.cpu_spec || '—'}
            </div>
            <div className="text-[10px] text-slate-400">
              {asset.ram_gb ? `${asset.ram_gb} GB RAM` : '—'}
              {asset.storage_gb ? ` · ${asset.storage_gb} GB` : ''}
            </div>
          </div>
        ),
      },
      {
        id: 'mac_firmware',
        label: 'MAC & Firmware',
        minWidth: 145,
        defaultVisible: false,
        accessor: (a) => `${a.mac_address || ''} ${a.firmware_version || ''}`,
        cell: (asset) => (
          <div className="font-mono text-[11px] whitespace-nowrap">
            <div className="text-slate-700 dark:text-slate-300">{asset.mac_address || '—'}</div>
            <div className="text-[10px] text-slate-400">{asset.firmware_version || '—'}</div>
          </div>
        ),
      },
      {
        id: 'department_name',
        label: 'Department',
        minWidth: 135,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.department_name || '',
        cell: (asset) => (
          <span className="text-slate-700 dark:text-slate-300">{asset.department_name || '—'}</span>
        ),
      },
      {
        id: 'stockroom_name',
        label: 'IT Storeroom',
        minWidth: 155,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.stockroom_name || '',
        cell: (asset) => (
          <span className="text-slate-700 dark:text-slate-300">{asset.stockroom_name || '—'}</span>
        ),
      },
      {
        id: 'warranty_end_date',
        label: 'Warranty Expiry',
        minWidth: 120,
        defaultVisible: false,
        accessor: (a) => a.warranty_end_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {asset.warranty_end_date || '—'}
          </span>
        ),
      },
      {
        id: 'acquisition_date',
        label: 'Acquisition Date',
        minWidth: 120,
        defaultVisible: false,
        accessor: (a) => a.acquisition_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {asset.acquisition_date || '—'}
          </span>
        ),
      },
      {
        id: 'acquisition_cost',
        label: 'Acquisition Cost',
        minWidth: 130,
        align: 'right',
        defaultVisible: false,
        filterType: 'numberRange',
        accessor: (a) => Number(a.acquisition_cost) || 0,
        cell: (asset) => (
          <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
            {formatINR(asset.acquisition_cost)}
          </span>
        ),
      },
      {
        id: 'po_number',
        label: 'PO Reference #',
        minWidth: 130,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.po_number || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {asset.po_number || '—'}
          </span>
        ),
      },
      {
        id: 'vendor_name',
        label: 'Vendor',
        minWidth: 145,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.vendor_name || '',
        cell: (asset) => (
          <span className="text-slate-700 dark:text-slate-300">{asset.vendor_name || '—'}</span>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 205,
        sortable: false,
        align: 'center',
        cell: (asset) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            <button
              title="View Asset Detail"
              onClick={() => onSelectAsset(asset.id)}
              className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>

            {canMutate && (
              <button
                title="Edit IT Telemetry (OS, IP/MAC, Hostname, MDM)"
                onClick={() => openTelemetryEditor(asset)}
                className="p-1 hover:bg-blue-50 dark:hover:bg-blue-950/60 rounded text-slate-600 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 transition cursor-pointer"
              >
                <Cpu className="w-3.5 h-3.5" />
              </button>
            )}

            {currentUser?.role_code !== 'Viewer' && onOpenEditModal && (
              <button
                title="Edit Base Asset Details"
                onClick={() => onOpenEditModal(asset)}
                className="p-1 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 rounded text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}

            {currentUser?.role_code !== 'Viewer' &&
              asset.status !== 'DISPOSED' &&
              onOpenAmcRenewalModal && (
                <button
                  title={asset.amc_end_date ? 'Renew AMC Contract' : 'Enroll in AMC Coverage'}
                  onClick={() => onOpenAmcRenewalModal(asset)}
                  className="p-1 hover:bg-amber-50 dark:hover:bg-amber-950/60 rounded text-slate-600 dark:text-slate-400 hover:text-amber-600 transition cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                </button>
              )}

            {canMutate && asset.status !== 'DISPOSED' && (
              <button
                title="Custody Issue / Transfer / Return"
                onClick={() => onOpenCustodyModal(asset)}
                className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition cursor-pointer"
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
              </button>
            )}

            {currentUser?.role_code !== 'Viewer' &&
              asset.status !== 'DISPOSED' &&
              onOpenDisposalModal && (
                <button
                  title="Decommission & Dispose Asset"
                  onClick={() => onOpenDisposalModal(asset)}
                  className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-slate-600 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 transition cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}

            <button
              title="View QR Code"
              onClick={() => onOpenQrModal(asset)}
              className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition cursor-pointer"
            >
              <QrCode className="w-3.5 h-3.5" />
            </button>

            <button
              title="Print Asset Card"
              onClick={() => onOpenPrintModal(asset)}
              className="p-1 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
            </button>
          </div>
        ),
      },
    ];
  }, [
    itCategories,
    sites,
    currentUser,
    canMutate,
    onSelectAsset,
    onOpenEditModal,
    onOpenAmcRenewalModal,
    onOpenCustodyModal,
    onOpenDisposalModal,
    onOpenQrModal,
    onOpenPrintModal,
  ]);

  return (
    <div className="space-y-4">
      <InAssetPageHeader
        title="IT Asset Register (HAM)"
        badge={{ label: 'ITAM Hardware', tone: 'blue' }}
        description="Unified IT hardware inventory with full custody, valuation, OS/firmware telemetry, IP/MAC, and MDM compliance."
        asOfDate={asOfDate}
        actions={
          canMutate ? (
            <button
              onClick={onOpenRegisterModal}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition font-bold text-xs shadow-xs cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>Register IT Asset</span>
            </button>
          ) : undefined
        }
        tabs={[
          { id: 'all', label: 'All IT Fleet', icon: Layers, count: counts.all },
          { id: 'allocated', label: 'Allocated Assets', icon: UserCheck, count: counts.allocated },
          { id: 'available', label: 'Available Stock', icon: PackageCheck, count: counts.available },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as RegisterTab)}
      />

      {feedback && (
        <div className="flex items-center justify-between px-4 py-2.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-xs text-emerald-700 dark:text-emerald-300">
          <span>{feedback}</span>
          <button type="button" onClick={() => setFeedback(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Available Stock Sub-Filter only when viewing Available Stock */}
      {activeTab === 'available' && (
        <div className="flex items-center gap-1.5 pb-1 flex-wrap">
          <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Stock Class:</span>
          {(['all-stock', 'new-stock', 'returned-stock'] as StockSubFilter[]).map((sub) => (
            <button
              key={sub}
              type="button"
              onClick={() => setStockSubFilter(sub)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                stockSubFilter === sub
                  ? 'bg-blue-600 text-white shadow-2xs'
                  : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {sub === 'all-stock' ? 'All Available' : sub === 'new-stock' ? 'New Assets' : 'Returned Stock'}
            </button>
          ))}
        </div>
      )}

      {/* Centered AssetFormModal-Style HAM Telemetry Editor Modal */}
      {editing && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-3xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
              <div>
                <div className="flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Edit IT Telemetry — {editing.asset_number}
                  </h2>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {editing.name} · Maintain hostname, OS/firmware, network identifiers, MDM, and ownership posture.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveTelemetry} className="flex flex-col flex-1 overflow-hidden">
              <div className="overflow-y-auto p-5 space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Hostname
                    </label>
                    <input
                      placeholder="e.g. INBAN-LT-042"
                      value={form.hostname}
                      onChange={(e) => setForm({ ...form, hostname: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      OS Name
                    </label>
                    <input
                      placeholder="e.g. Windows 11 Pro"
                      value={form.os_name}
                      onChange={(e) => setForm({ ...form, os_name: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      OS Version
                    </label>
                    <input
                      placeholder="e.g. 24H2"
                      value={form.os_version}
                      onChange={(e) => setForm({ ...form, os_version: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      BIOS / Firmware Version
                    </label>
                    <input
                      placeholder="e.g. 1.18.2"
                      value={form.firmware_version}
                      onChange={(e) => setForm({ ...form, firmware_version: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      IP Address
                    </label>
                    <input
                      placeholder="e.g. 10.24.12.88"
                      value={form.ip_address}
                      onChange={(e) => setForm({ ...form, ip_address: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      MAC Address
                    </label>
                    <input
                      placeholder="e.g. 00:1A:2B:3C:4D:5E"
                      value={form.mac_address}
                      onChange={(e) => setForm({ ...form, mac_address: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      CPU Specification
                    </label>
                    <input
                      placeholder="e.g. Intel Core i7-1365U"
                      value={form.cpu_spec}
                      onChange={(e) => setForm({ ...form, cpu_spec: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      RAM (GB)
                    </label>
                    <input
                      type="number"
                      min={0}
                      placeholder="16"
                      value={form.ram_gb}
                      onChange={(e) => setForm({ ...form, ram_gb: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Storage (GB)
                    </label>
                    <input
                      type="number"
                      min={0}
                      placeholder="512"
                      value={form.storage_gb}
                      onChange={(e) => setForm({ ...form, storage_gb: e.target.value })}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      HAM Compliance
                    </label>
                    <select
                      value={form.compliance_status}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          compliance_status: e.target.value as MergedItamAsset['compliance_status'],
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="COMPLIANT">COMPLIANT</option>
                      <option value="DRIFT">DRIFT</option>
                      <option value="NON_COMPLIANT">NON COMPLIANT</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Ownership Type
                    </label>
                    <select
                      value={form.ownership_type}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          ownership_type: e.target.value as 'OWNED' | 'LEASED' | 'RENTED',
                        })
                      }
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="OWNED">Owned (CapEx)</option>
                      <option value="LEASED">Leased (OpEx)</option>
                      <option value="RENTED">Rented (OpEx)</option>
                    </select>
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="inline-flex items-center gap-2 font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.mdm_enrolled}
                        onChange={(e) => setForm({ ...form, mdm_enrolled: e.target.checked })}
                        className="rounded border-slate-300"
                      />
                      <span>MDM Enrolled</span>
                    </label>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>Syncs endpoint profile with ITAM HAM register &amp; compliance metrics</span>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setEditing(null)}
                    className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer shadow-xs transition disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{saving ? 'Saving...' : 'Save HAM Telemetry'}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Standard InAssetDataGrid with Column Customizer, Funnel Filters & Saved Views */}
      <InAssetDataGrid<MergedItamAsset>
        moduleKey="itam_hardware_register_v2"
        userId={currentUser?.id}
        data={tabFilteredAssets}
        columns={gridColumns}
        keyField="id"
        defaultSortField="asset_number"
        defaultSortDirection="asc"
        pageSize={25}
        onRowClick={(asset) => onSelectAsset(asset.id)}
        onImport={canMutate && onOpenBulkImportModal ? onOpenBulkImportModal : undefined}
        importTitle="Bulk import IT assets from CSV"
        onExportCsv={handleExportCsv}
        searchPlaceholder="Quick search by asset tag, serial, hostname, IP, OS, model, or custodian..."
        emptyMessage="No IT hardware assets found matching the selected filters."
      />
    </div>
  );
};
