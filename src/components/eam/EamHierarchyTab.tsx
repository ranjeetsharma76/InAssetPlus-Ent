/**
 * EAM Asset Register & Parent-Child Hierarchy
 * Utilizes the standard InAssetDataGrid & InAssetPageHeader table, operational tabs,
 * funnel filters, column customizer, saved views, CSV export/import, and full row actions —
 * plus a built-in Parent-Child Hierarchy Tree tab (Building > Floor > HVAC / Machinery / Vehicles).
 */
import React, { useState, useMemo } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { Asset, User, Site, Department, AssetCategory } from '../../types/inasset.ts';
import { EamAssetRecord } from '../../types/itamEam.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { exportToCsv } from '../../lib/exportService.ts';
import {
  ChevronRight,
  ChevronDown,
  PlusCircle,
  Building2,
  Layers,
  Wind,
  Cog,
  Truck,
  Zap,
  ShieldCheck,
  X,
  Eye,
  Pencil,
  ArrowRightLeft,
  Trash2,
  QrCode,
  Printer,
  UserCheck,
  PackageCheck,
  Network,
  CheckCircle2,
  Clock,
  AlertTriangle,
} from 'lucide-react';

type EamRegisterTab = 'all' | 'allocated' | 'available' | 'hierarchy';

type MergedEamAsset = Asset & {
  eam_class: EamAssetRecord['eam_class'];
  criticality: EamAssetRecord['criticality'];
  meter_type: EamAssetRecord['meter_type'];
  current_meter_reading: number;
  meter_unit: string;
  pm_frequency_days?: number | null;
  next_pm_due_date?: string | null;
  next_calibration_due_date?: string | null;
  safety_inspection_due_date?: string | null;
  safety_compliance_status: EamAssetRecord['safety_compliance_status'];
  parent_asset_name?: string | null;
  parent_asset_number?: string | null;
  stockroom_name?: string | null;
  contract_number?: string | null;
  contract_title?: string | null;
  contract_type?: EamAssetRecord['contract_type'];
  po_number?: string | null;
};

interface EamHierarchyTabProps {
  selectedCompanyId: number | null;
  baseAssets: Asset[];
  assets: EamAssetRecord[];
  currentUser: User | null;
  categories: AssetCategory[];
  sites: Site[];
  departments: Department[];
  asOfDate: string;
  canMutate: boolean;
  onSelectAsset: (assetId: number) => void;
  onOpenEditModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenBulkImportModal?: () => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onOpenQrModal: (asset: Asset) => void;
  onOpenPrintModal: (asset: Asset) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  onRefresh: () => void;
}

const CLASS_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  BUILDING: Building2,
  FLOOR: Layers,
  HVAC: Wind,
  MACHINERY: Cog,
  VEHICLE: Truck,
  UTILITY: Zap,
  SAFETY_EQUIPMENT: ShieldCheck,
};

function formatINR(val: number | string | undefined | null): string {
  const num = Number(val) || 0;
  return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatCompactINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

export const EamHierarchyTab: React.FC<EamHierarchyTabProps> = ({
  selectedCompanyId,
  baseAssets,
  assets,
  currentUser,
  categories,
  sites,
  departments,
  asOfDate,
  canMutate,
  onSelectAsset,
  onOpenEditModal,
  onOpenAmcRenewalModal,
  onOpenBulkImportModal,
  onOpenCustodyModal,
  onOpenQrModal,
  onOpenPrintModal,
  onOpenDisposalModal,
  onRefresh,
}) => {
  const [activeTab, setActiveTab] = useState<EamRegisterTab>('all');
  const [hierarchyView, setHierarchyView] = useState<'diagram' | 'list'>('diagram');
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [showCreate, setShowCreate] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const [form, setForm] = useState({
    name: '',
    serial_number: '',
    manufacturer: '',
    model: '',
    site_id: sites[0] ? String(sites[0].id) : '1',
    department_id: departments[0] ? String(departments[0].id) : '',
    parent_asset_id: '',
    acquisition_cost: 250000,
    eam_class: 'MACHINERY' as EamAssetRecord['eam_class'],
    criticality: 'HIGH' as EamAssetRecord['criticality'],
    meter_type: 'HOURS' as EamAssetRecord['meter_type'],
    meter_unit: 'hrs',
    pm_frequency_days: 90,
    current_location_text: '',
  });

  // Merge Base Assets (for NBV, Verification, AMC, Condition, Custody) with EAM Profile records
  const mergedEamAssets = useMemo<MergedEamAsset[]>(() => {
    const baseById = new Map<number, Asset>();
    for (const b of baseAssets) baseById.set(b.id, b);

    return assets.map((e) => {
      const b = baseById.get(e.id);
      return {
        ...(b || {
          id: e.id,
          company_id: e.company_id,
          asset_number: e.asset_number,
          asset_tag: e.asset_tag || undefined,
          name: e.name,
          category_id: 0,
          category_name: e.category_name,
          serial_number: e.serial_number || undefined,
          manufacturer: e.manufacturer || undefined,
          model: e.model || undefined,
          site_id: e.site_id,
          site_name: e.site_name,
          department_id: e.department_id,
          department_name: e.department_name || undefined,
          assigned_employee_id: null,
          assigned_employee_name: e.assigned_employee_name || undefined,
          acquisition_date: e.acquisition_date || '',
          acquisition_cost: e.acquisition_cost,
          currency_code: 'INR',
          capitalization_type: 'CAPITALIZED' as const,
          ownership_type: 'OWNED' as const,
          condition_code: 'GOOD' as const,
          created_at: '',
          updated_at: '',
          netBookValue: e.acquisition_cost,
          status: e.status as Asset['status'],
          current_location_text: e.current_location_text || undefined,
          asset_domain: 'EAM' as const,
        }),
        ownership_type: (e.ownership_type || b?.ownership_type || 'OWNED') as Asset['ownership_type'],
        po_number: e.po_number ?? b?.purchase_order_number ?? null,
        stockroom_name: e.stockroom_name ?? null,
        contract_number: e.contract_number ?? null,
        contract_title: e.contract_title ?? null,
        contract_type: e.contract_type ?? null,
        vendor_name: e.vendor_name ?? b?.vendor_name,
        warranty_end_date: e.warranty_end_date ?? b?.warranty_end_date,
        parent_asset_id: e.parent_asset_id,
        parent_asset_name: e.parent_asset_name,
        parent_asset_number: e.parent_asset_number,
        eam_class: e.eam_class,
        criticality: e.criticality,
        meter_type: e.meter_type,
        current_meter_reading: e.current_meter_reading,
        meter_unit: e.meter_unit,
        pm_frequency_days: e.pm_frequency_days,
        next_pm_due_date: e.next_pm_due_date,
        next_calibration_due_date: e.next_calibration_due_date,
        safety_inspection_due_date: e.safety_inspection_due_date,
        safety_compliance_status: e.safety_compliance_status,
      };
    });
  }, [baseAssets, assets]);

  const tabFilteredAssets = useMemo(() => {
    return mergedEamAssets.filter((asset) => {
      if (activeTab === 'allocated') return Boolean(asset.assigned_employee_id);
      if (activeTab === 'available') {
        const isDamaged = asset.condition_code === 'DAMAGED' || asset.condition_code === 'POOR';
        return !asset.assigned_employee_id && asset.status === 'IN_STOCK' && !isDamaged;
      }
      return true;
    });
  }, [mergedEamAssets, activeTab]);

  const counts = useMemo(() => {
    const all = mergedEamAssets.length;
    const allocated = mergedEamAssets.filter((a) => Boolean(a.assigned_employee_id)).length;
    const available = mergedEamAssets.filter(
      (a) =>
        !a.assigned_employee_id &&
        a.status === 'IN_STOCK' &&
        a.condition_code !== 'DAMAGED' &&
        a.condition_code !== 'POOR'
    ).length;
    return { all, allocated, available };
  }, [mergedEamAssets]);

  const { roots, childrenMap } = useMemo(() => {
    const byId = new Set(assets.map((a) => a.id));
    const map = new Map<number, EamAssetRecord[]>();
    const rootList: EamAssetRecord[] = [];
    for (const a of assets) {
      if (a.parent_asset_id && byId.has(a.parent_asset_id)) {
        const list = map.get(a.parent_asset_id) || [];
        list.push(a);
        map.set(a.parent_asset_id, list);
      } else {
        rootList.push(a);
      }
    }
    return { roots: rootList, childrenMap: map };
  }, [assets]);

  const toggleNode = (id: number) => {
    setExpanded((prev) => ({ ...prev, [id]: prev[id] === false ? true : false }));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/eam/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          company_id:
            selectedCompanyId ??
            sites.find((s) => s.id === Number(form.site_id))?.company_id ??
            currentUser?.company_id ??
            1,
          site_id: Number(form.site_id),
          department_id: form.department_id ? Number(form.department_id) : null,
          parent_asset_id: form.parent_asset_id ? Number(form.parent_asset_id) : null,
          acquisition_cost: Number(form.acquisition_cost) || 0,
          pm_frequency_days: Number(form.pm_frequency_days) || 90,
        }),
      });
      setShowCreate(false);
      setForm((prev) => ({
        ...prev,
        name: '',
        serial_number: '',
        manufacturer: '',
        model: '',
        current_location_text: '',
      }));
      setBanner('Registered new EAM asset in unified Base Asset ledger & hierarchy.');
      onRefresh();
    } catch (err: any) {
      setBanner(err?.message || 'Failed to register EAM asset');
    }
  };

  const handleExportCsv = () => {
    exportToCsv(
      `InAsset_EAM_Register_${activeTab}_${asOfDate}`,
      [
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Tag', accessor: (a) => a.asset_tag || '' },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'EAM Class', accessor: (a) => a.eam_class },
        { header: 'Parent Asset', accessor: (a) => a.parent_asset_name || 'Root Facility' },
        { header: 'Criticality', accessor: (a) => a.criticality },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Serial Number', accessor: (a) => a.serial_number || '' },
        { header: 'Site / Facility', accessor: (a) => a.site_name || '' },
        { header: 'Location', accessor: (a) => a.current_location_text || '' },
        { header: 'Meter Reading', accessor: (a) => (a.meter_type === 'NONE' ? '' : `${a.current_meter_reading} ${a.meter_unit}`) },
        { header: 'Next PM Due', accessor: (a) => a.next_pm_due_date || '' },
        { header: 'Safety Status', accessor: (a) => a.safety_compliance_status },
        { header: 'Acquisition Cost (INR)', accessor: (a) => a.acquisition_cost },
        { header: 'Net Book Value (INR)', accessor: (a) => a.netBookValue },
        { header: 'Status', accessor: (a) => a.status },
      ],
      tabFilteredAssets
    );
  };

  const eamCategories = useMemo(() => {
    const names = new Set(mergedEamAssets.map((a) => a.category_name).filter(Boolean) as string[]);
    const list = categories.filter((c) => names.size === 0 || names.has(c.name));
    return (list.length > 0 ? list : categories).map((c) => ({ label: c.name, value: c.name }));
  }, [categories, mergedEamAssets]);

  const gridColumns = useMemo<ExtendedColumnDefinition<MergedEamAsset>[]>(() => {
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
        label: 'Asset Specs & Parent',
        minWidth: 230,
        accessor: (a) =>
          `${a.name} ${a.manufacturer || ''} ${a.model || ''} ${a.serial_number || ''} ${a.parent_asset_name || ''} ${a.assigned_employee_name || ''}`,
        cell: (asset) => (
          <div className="max-w-xs">
            <div className="font-bold text-slate-900 dark:text-slate-100 truncate">{asset.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {asset.manufacturer} {asset.model}
              {asset.serial_number && ` • SN: ${asset.serial_number}`}
            </div>
            <div className="text-[11px] text-slate-600 dark:text-slate-400 truncate mt-0.5">
              {asset.parent_asset_name ? (
                <span>Parent: {asset.parent_asset_name}</span>
              ) : asset.assigned_employee_name ? (
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  {asset.assigned_employee_name}
                </span>
              ) : (
                <span className="text-slate-400 italic">Top-level Facility / Plant</span>
              )}
            </div>
          </div>
        ),
      },
      {
        id: 'eam_class',
        label: 'EAM Class & Criticality',
        minWidth: 135,
        filterType: 'select',
        filterOptions: [
          { label: 'BUILDING', value: 'BUILDING' },
          { label: 'FLOOR', value: 'FLOOR' },
          { label: 'HVAC', value: 'HVAC' },
          { label: 'MACHINERY', value: 'MACHINERY' },
          { label: 'VEHICLE', value: 'VEHICLE' },
          { label: 'UTILITY', value: 'UTILITY' },
          { label: 'SAFETY_EQUIPMENT', value: 'SAFETY_EQUIPMENT' },
        ],
        accessor: (a) => a.eam_class,
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <span className="inline-block px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300">
              {asset.eam_class.replace('_', ' ')}
            </span>
            <div
              className={`text-[10px] font-semibold mt-0.5 ${
                asset.criticality === 'CRITICAL'
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-slate-400'
              }`}
            >
              {asset.criticality}
            </div>
          </div>
        ),
      },
      {
        id: 'category_name',
        label: 'Category',
        minWidth: 120,
        defaultVisible: false,
        filterType: 'select',
        filterOptions: eamCategories,
        accessor: (a) => a.category_name || '',
        cell: (asset) => (
          <span className="inline-block px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 whitespace-nowrap">
            {asset.category_name}
          </span>
        ),
      },
      {
        id: 'site_name',
        label: 'Location / Site',
        minWidth: 135,
        filterType: 'select',
        filterOptions: sites.map((s) => ({ label: s.name, value: s.name })),
        accessor: (a) => a.site_name || '',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="font-medium text-slate-800 dark:text-slate-200">{asset.site_name}</div>
            <div className="text-[10px] text-slate-400 truncate max-w-[135px]">
              {asset.current_location_text || asset.department_name || 'Plant Premises'}
            </div>
          </div>
        ),
      },
      {
        id: 'pm_meter',
        label: 'PM Due & Meter',
        minWidth: 140,
        accessor: (a) => `${a.next_pm_due_date || ''} ${a.current_meter_reading}`,
        cell: (asset) => (
          <div className="font-mono whitespace-nowrap">
            <div className="text-[11px] font-semibold text-slate-800 dark:text-slate-200">
              {asset.next_pm_due_date ? `PM: ${asset.next_pm_due_date}` : 'No PM Cycle'}
            </div>
            <div className="text-[10px] text-slate-400">
              {asset.meter_type === 'NONE'
                ? 'Unmetered'
                : `${Number(asset.current_meter_reading).toLocaleString('en-IN')} ${asset.meter_unit}`}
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
        id: 'safety_compliance_status',
        label: 'Safety / Calibration',
        minWidth: 120,
        align: 'center',
        filterType: 'select',
        filterOptions: [
          { label: 'CERTIFIED', value: 'CERTIFIED' },
          { label: 'DUE_SOON', value: 'DUE_SOON' },
          { label: 'OVERDUE', value: 'OVERDUE' },
        ],
        accessor: (a) => a.safety_compliance_status,
        cell: (asset) => (
          <div className="text-center whitespace-nowrap">
            <span
              className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold ${
                asset.safety_compliance_status === 'CERTIFIED'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70'
                  : asset.safety_compliance_status === 'DUE_SOON'
                  ? 'bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70'
                  : 'bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70'
              }`}
            >
              {asset.safety_compliance_status.replace('_', ' ')}
            </span>
          </div>
        ),
      },
      {
        id: 'verification_status',
        label: 'Verification Status',
        minWidth: 125,
        align: 'center',
        defaultVisible: false,
        filterType: 'select',
        filterOptions: [
          { label: 'VERIFIED', value: 'VERIFIED' },
          { label: 'DUE_SOON', value: 'DUE_SOON' },
          { label: 'OVERDUE', value: 'OVERDUE' },
          { label: 'NOT_VERIFIED', value: 'NOT_VERIFIED' },
        ],
        accessor: (a) => a.verification_status || 'NOT_VERIFIED',
        cell: (asset) => {
          const v = asset.verification_status;
          return (
            <div className="text-center whitespace-nowrap">
              {v === 'VERIFIED' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
                  <CheckCircle2 className="w-3 h-3" /> Verified
                </span>
              ) : v === 'DUE_SOON' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                  <Clock className="w-3 h-3" /> Due Soon
                </span>
              ) : v === 'OVERDUE' ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/70">
                  <AlertTriangle className="w-3 h-3" /> Overdue
                </span>
              ) : (
                <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                  Not Verified
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: 'status',
        label: 'Status / Condition',
        minWidth: 115,
        align: 'center',
        filterType: 'select',
        filterOptions: [
          { label: 'IN_USE', value: 'IN_USE' },
          { label: 'IN_STOCK', value: 'IN_STOCK' },
          { label: 'IN_REPAIR', value: 'IN_REPAIR' },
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
            <div className="text-[10px] text-slate-400 mt-0.5 font-medium">
              {asset.condition_code || 'GOOD'}
            </div>
          </div>
        ),
      },
      // Optional EAM Columns (toggleable via Column Settings)
      {
        id: 'serial_number',
        label: 'Serial Number',
        minWidth: 140,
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
        id: 'department_name',
        label: 'Department / Plant Unit',
        minWidth: 145,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.department_name || '',
        cell: (asset) => (
          <span className="text-slate-700 dark:text-slate-300">{asset.department_name || '—'}</span>
        ),
      },
      {
        id: 'stockroom_name',
        label: 'Plant Storeroom',
        minWidth: 155,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.stockroom_name || '',
        cell: (asset) => (
          <span className="text-slate-700 dark:text-slate-300">{asset.stockroom_name || '—'}</span>
        ),
      },
      {
        id: 'ownership_contract',
        label: 'Ownership & Contract',
        minWidth: 155,
        defaultVisible: false,
        filterType: 'select',
        filterOptions: [
          { label: 'Owned', value: 'OWNED' },
          { label: 'Leased', value: 'LEASED' },
          { label: 'Rented', value: 'RENTED' },
        ],
        accessor: (a) => a.ownership_type || 'OWNED',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
              {asset.ownership_type || 'OWNED'}
            </span>
            {asset.contract_number && (
              <div className="text-[10px] font-mono text-indigo-600 dark:text-indigo-400 mt-0.5">
                {asset.contract_number}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'next_calibration_due_date',
        label: 'Next Calibration Due',
        minWidth: 130,
        defaultVisible: false,
        accessor: (a) => a.next_calibration_due_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {asset.next_calibration_due_date || '—'}
          </span>
        ),
      },
      {
        id: 'safety_inspection_due_date',
        label: 'Safety Inspection Due',
        minWidth: 135,
        defaultVisible: false,
        accessor: (a) => a.safety_inspection_due_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {asset.safety_inspection_due_date || '—'}
          </span>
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
        label: 'Vendor / OEM',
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
        minWidth: 185,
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

            {currentUser?.role_code !== 'Viewer' && onOpenEditModal && (
              <button
                title="Edit Asset Details"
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
    eamCategories,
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

  const renderNode = (node: EamAssetRecord, depth = 0): React.ReactNode => {
    const kids = childrenMap.get(node.id) || [];
    const isExpanded = expanded[node.id] !== false;
    const Icon = CLASS_ICON[node.eam_class] || Cog;

    return (
      <div key={node.id}>
        <div
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 py-3 px-4 hover:bg-slate-50/80 dark:hover:bg-slate-800/40 border-b border-slate-100 dark:border-slate-800/80 transition"
          style={{ paddingLeft: `${16 + depth * 26}px` }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {kids.length > 0 ? (
              <button
                type="button"
                onClick={() => toggleNode(node.id)}
                className="p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer shrink-0"
              >
                {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
            ) : (
              <span className="w-5 shrink-0 inline-block text-center text-slate-300 dark:text-slate-700">
                └
              </span>
            )}
            <Icon className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => onSelectAsset(node.id)}
                  className="text-xs font-bold text-slate-900 dark:text-slate-100 hover:text-amber-600 dark:hover:text-amber-400 text-left cursor-pointer truncate"
                >
                  {node.name}
                </button>
                <span className="font-mono text-[11px] text-slate-400">{node.asset_number}</span>
                <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
                  {node.eam_class.replace('_', ' ')}
                </span>
                {node.criticality === 'CRITICAL' && (
                  <span className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    · Critical
                  </span>
                )}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                {node.site_name}
                {node.current_location_text ? ` · ${node.current_location_text}` : ''}
                {node.meter_type !== 'NONE'
                  ? ` · Meter: ${Number(node.current_meter_reading).toLocaleString('en-IN')} ${node.meter_unit}`
                  : ''}
                {node.next_pm_due_date ? ` · Next PM: ${node.next_pm_due_date}` : ''}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0 text-xs font-mono tabular-nums pl-7 sm:pl-0">
            <span className="text-slate-700 dark:text-slate-300 font-semibold">
              {formatCompactINR(node.acquisition_cost)}
            </span>
            <span
              className={`font-sans text-[11px] font-semibold ${
                node.safety_compliance_status === 'CERTIFIED'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : node.safety_compliance_status === 'DUE_SOON'
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {node.safety_compliance_status.replace('_', ' ')}
            </span>
            <button
              type="button"
              onClick={() => onSelectAsset(node.id)}
              className="p-1 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
              title="Open Base Asset Detail"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {isExpanded && kids.map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <InAssetPageHeader
        title="EAM Asset Register & Hierarchy"
        badge={{ label: 'Enterprise Physical Fleet', tone: 'amber' }}
        description="Physical plant facilities, machinery, HVAC, and vehicles with standard register filtering plus Parent-Child hierarchy."
        asOfDate={asOfDate}
        actions={
          canMutate ? (
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold shadow-xs transition cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>Register EAM Asset</span>
            </button>
          ) : undefined
        }
        tabs={[
          { id: 'all', label: 'All EAM Fleet', icon: Layers, count: counts.all },
          { id: 'allocated', label: 'Allocated Assets', icon: UserCheck, count: counts.allocated },
          { id: 'available', label: 'Available Stock', icon: PackageCheck, count: counts.available },
          { id: 'hierarchy', label: 'Hierarchy Tree', icon: Network, count: roots.length },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as EamRegisterTab)}
      />

      {banner && (
        <div className="px-4 py-2.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-xs text-emerald-800 dark:text-emerald-200 flex items-center justify-between">
          <span>{banner}</span>
          <button type="button" onClick={() => setBanner(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Centered AssetFormModal-Style EAM Asset Registration Modal */}
      {showCreate && canMutate && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-3xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
              <div>
                <div className="flex items-center gap-2">
                  <Cog className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Register Enterprise Physical Asset (EAM)
                  </h2>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Creates a unified Base Asset record with EAM parent-child hierarchy, criticality, and PM schedule.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreate} className="flex flex-col flex-1 overflow-hidden">
              <div className="overflow-y-auto p-5 grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <div className="md:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Asset / Equipment Name *
                  </label>
                  <input
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="e.g. Daikin VRF Chiller Unit #2"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    EAM Asset Class *
                  </label>
                  <select
                    value={form.eam_class}
                    onChange={(e) =>
                      setForm({ ...form, eam_class: e.target.value as EamAssetRecord['eam_class'] })
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-medium"
                  >
                    <option value="BUILDING">BUILDING</option>
                    <option value="FLOOR">FLOOR</option>
                    <option value="HVAC">HVAC</option>
                    <option value="MACHINERY">MACHINERY</option>
                    <option value="VEHICLE">VEHICLE</option>
                    <option value="UTILITY">UTILITY</option>
                    <option value="SAFETY_EQUIPMENT">SAFETY EQUIPMENT</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Manufacturer / OEM
                  </label>
                  <input
                    value={form.manufacturer}
                    onChange={(e) => setForm({ ...form, manufacturer: e.target.value })}
                    placeholder="e.g. Daikin, Caterpillar"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Model Number
                  </label>
                  <input
                    value={form.model}
                    onChange={(e) => setForm({ ...form, model: e.target.value })}
                    placeholder="e.g. VRV-X 40HP"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Serial Number
                  </label>
                  <input
                    value={form.serial_number}
                    onChange={(e) => setForm({ ...form, serial_number: e.target.value })}
                    placeholder="OEM Serial"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                  />
                </div>

                <div className="md:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Parent Asset (Building / Floor / Line Hierarchy)
                  </label>
                  <select
                    value={form.parent_asset_id}
                    onChange={(e) => setForm({ ...form, parent_asset_id: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">-- Top-Level Root Facility --</option>
                    {assets.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.asset_number} — {a.name} ({a.eam_class})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Site / Plant *
                  </label>
                  <select
                    required
                    value={form.site_id}
                    onChange={(e) => setForm({ ...form, site_id: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Department / Unit
                  </label>
                  <select
                    value={form.department_id}
                    onChange={(e) => setForm({ ...form, department_id: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">-- Select Department --</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Location / Bay
                  </label>
                  <input
                    value={form.current_location_text}
                    onChange={(e) => setForm({ ...form, current_location_text: e.target.value })}
                    placeholder="e.g. Shopfloor Bay 3"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Acquisition Cost (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.acquisition_cost}
                    onChange={(e) => setForm({ ...form, acquisition_cost: Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Criticality
                  </label>
                  <select
                    value={form.criticality}
                    onChange={(e) =>
                      setForm({ ...form, criticality: e.target.value as EamAssetRecord['criticality'] })
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="CRITICAL">CRITICAL</option>
                    <option value="HIGH">HIGH</option>
                    <option value="MEDIUM">MEDIUM</option>
                    <option value="LOW">LOW</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Meter Type
                  </label>
                  <select
                    value={form.meter_type}
                    onChange={(e) => {
                      const mt = e.target.value as EamAssetRecord['meter_type'];
                      const unitMap: Record<string, string> = {
                        HOURS: 'hrs',
                        KILOMETERS: 'km',
                        CYCLES: 'cycles',
                        KWH: 'kWh',
                        NONE: '',
                      };
                      setForm({ ...form, meter_type: mt, meter_unit: unitMap[mt] ?? '' });
                    }}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="HOURS">Runtime Hours (hrs)</option>
                    <option value="KILOMETERS">Odometer (km)</option>
                    <option value="CYCLES">Operating Cycles</option>
                    <option value="KWH">Energy (kWh)</option>
                    <option value="NONE">Unmetered</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    PM Interval (Days)
                  </label>
                  <input
                    type="number"
                    min={7}
                    value={form.pm_frequency_days}
                    onChange={(e) => setForm({ ...form, pm_frequency_days: Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>Automatically enrolled in Unified Base Asset ledger &amp; Finance schedules</span>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowCreate(false)}
                    className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold cursor-pointer shadow-xs transition"
                  >
                    Register EAM Asset
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Either Standard Asset Register DataGrid OR Parent-Child Hierarchy Tree */}
      {activeTab === 'hierarchy' ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-600 dark:text-slate-400">
            <span>Parent-Child Structure (Building &gt; Floor &gt; Equipment)</span>
            <div className="flex items-center gap-3">
              <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setHierarchyView('diagram')}
                  className={`px-2.5 py-1 rounded-md cursor-pointer transition ${
                    hierarchyView === 'diagram'
                      ? 'bg-amber-600 text-white font-bold shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Visual Equipment Map
                </button>
                <button
                  type="button"
                  onClick={() => setHierarchyView('list')}
                  className={`px-2.5 py-1 rounded-md cursor-pointer transition ${
                    hierarchyView === 'list'
                      ? 'bg-amber-600 text-white font-bold shadow-2xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Compact Tree
                </button>
              </div>
              <span className="font-mono tabular-nums">{assets.length} EAM Assets</span>
            </div>
          </div>
          {roots.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400">
              No EAM assets registered yet.
            </div>
          ) : hierarchyView === 'list' ? (
            roots.map((root) => renderNode(root, 0))
          ) : (
            <div className="p-4 space-y-4">
              {roots.map((root) => {
                const RootIcon = CLASS_ICON[root.eam_class] || Cog;
                const level1 = childrenMap.get(root.id) || [];
                return (
                  <div
                    key={root.id}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 p-4 space-y-3"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectAsset(root.id)}
                      className="w-full text-left flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-amber-200/80 dark:border-amber-800/60 hover:border-amber-500 transition cursor-pointer shadow-2xs"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                          <RootIcon className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-xs font-bold text-indigo-700 dark:text-indigo-300">
                              {root.asset_number}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 text-[10px] font-bold">
                              {root.eam_class}
                            </span>
                          </div>
                          <div className="font-bold text-xs text-slate-900 dark:text-slate-100 truncate">
                            {root.name}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-3 text-[11px] font-mono">
                        <span className="text-slate-500">{level1.length} direct child{level1.length === 1 ? '' : 'ren'}</span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            root.criticality === 'CRITICAL'
                              ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-700 dark:text-rose-300'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {root.criticality}
                        </span>
                      </div>
                    </button>

                    {level1.length > 0 && (
                      <div className="pl-5 border-l-2 border-amber-300/70 dark:border-amber-800/70 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
                        {level1.map((child) => {
                          const ChildIcon = CLASS_ICON[child.eam_class] || Cog;
                          const subChildren = childrenMap.get(child.id) || [];
                          return (
                            <div
                              key={child.id}
                              className="rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 space-y-2"
                            >
                              <button
                                type="button"
                                onClick={() => onSelectAsset(child.id)}
                                className="w-full text-left flex items-start gap-2.5 hover:opacity-80 cursor-pointer"
                              >
                                <ChildIcon className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-mono text-[11px] font-bold text-indigo-700 dark:text-indigo-300">
                                      {child.asset_number}
                                    </span>
                                    <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                                      {child.eam_class}
                                    </span>
                                  </div>
                                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                                    {child.name}
                                  </div>
                                  <div className="text-[10px] text-slate-500 truncate">
                                    {child.next_pm_due_date ? `PM Due: ${child.next_pm_due_date}` : child.safety_compliance_status}
                                  </div>
                                </div>
                              </button>
                              {subChildren.length > 0 && (
                                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1 pl-2 border-l border-slate-200 dark:border-slate-700">
                                  {subChildren.map((leaf) => (
                                    <button
                                      key={leaf.id}
                                      type="button"
                                      onClick={() => onSelectAsset(leaf.id)}
                                      className="w-full text-left flex items-center justify-between gap-2 text-[11px] hover:text-indigo-600 dark:hover:text-indigo-300 cursor-pointer"
                                    >
                                      <span className="truncate font-medium text-slate-700 dark:text-slate-300">
                                        ↳ {leaf.name}
                                      </span>
                                      <span className="font-mono text-[10px] text-slate-400 shrink-0">
                                        {leaf.asset_number}
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <InAssetDataGrid<MergedEamAsset>
          moduleKey="eam_asset_register_v2"
          userId={currentUser?.id}
          data={tabFilteredAssets}
          columns={gridColumns}
          keyField="id"
          defaultSortField="asset_number"
          defaultSortDirection="asc"
          pageSize={25}
          onRowClick={(asset) => onSelectAsset(asset.id)}
          onImport={canMutate && onOpenBulkImportModal ? onOpenBulkImportModal : undefined}
          importTitle="Bulk import assets from CSV"
          onExportCsv={handleExportCsv}
          searchPlaceholder="Quick search by asset number, equipment name, serial, parent facility, or site..."
          emptyMessage="No EAM physical assets found matching the selected filters."
        />
      )}
    </div>
  );
};
