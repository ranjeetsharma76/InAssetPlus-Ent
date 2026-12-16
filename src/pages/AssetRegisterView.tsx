import React, { useState, useMemo } from 'react';
import { Asset, User, Site, Department, AssetCategory } from '../types/inasset.ts';
import {
  InAssetDataGrid,
  ExtendedColumnDefinition,
  GridBuiltInView,
  DataGridBulkAction,
} from '../components/grid/InAssetDataGrid.tsx';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import {
  EnterpriseButton,
  EnterpriseStatusIndicator,
} from '../components/ui/EnterprisePrimitives.tsx';
import {
  getAssetStatusMeta,
  getVerificationStatusMeta,
} from './asset360Model.ts';
import {
  PlusCircle,
  QrCode,
  Printer,
  ArrowRightLeft,
  Eye,
  Trash2,
  UserCheck,
  PackageCheck,
  Layers,
  Pencil,
  ShieldCheck,
  FileSpreadsheet,
} from 'lucide-react';
import { exportToCsv } from '../lib/exportService.ts';

export type RegisterTab = 'all' | 'allocated' | 'available';
export type StockSubFilter = 'all-stock' | 'new-stock' | 'returned-stock';

interface AssetRegisterViewProps {
  assets: Asset[];
  currentUser: User | null;
  categories: AssetCategory[];
  sites: Site[];
  departments: Department[];
  mode?: 'operations' | 'finance';
  onSelectAsset: (assetId: number) => void;
  onOpenRegisterModal: () => void;
  onOpenEditModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  onOpenBulkImportModal: () => void;
  onOpenCustodyModal: (asset: Asset) => void;
  onOpenQrModal: (asset: Asset) => void;
  onOpenPrintModal: (asset: Asset) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  asOfDate: string;
}

export const AssetRegisterView: React.FC<AssetRegisterViewProps> = ({
  assets,
  currentUser,
  categories,
  sites,
  departments,
  mode = 'operations',
  onSelectAsset,
  onOpenRegisterModal,
  onOpenEditModal,
  onOpenAmcRenewalModal,
  onOpenBulkImportModal,
  onOpenCustodyModal,
  onOpenQrModal,
  onOpenPrintModal,
  onOpenDisposalModal,
  asOfDate,
}) => {
  const isFinance = mode === 'finance';
  const [activeTab, setActiveTab] = useState<RegisterTab>('all');
  const [stockSubFilter, setStockSubFilter] = useState<StockSubFilter>('all-stock');

  const formatINR = (amount: number | string | undefined | null) => {
    if (amount === undefined || amount === null || amount === '') return '₹0.00';
    const num = Number(amount);
    if (!Number.isFinite(num)) return '₹0.00';
    return `₹${num.toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  };

  // Tab Filtering & Stock Sub-Filter
  const tabFilteredAssets = useMemo(() => {
    return assets.filter((asset) => {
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
  }, [assets, activeTab, stockSubFilter]);

  // Tab Counts
  const counts = useMemo(() => {
    const all = assets.length;
    const allocated = assets.filter((a) => Boolean(a.assigned_employee_id)).length;
    const available = assets.filter(
      (a) =>
        !a.assigned_employee_id &&
        a.status === 'IN_STOCK' &&
        a.condition_code !== 'DAMAGED' &&
        a.condition_code !== 'POOR'
    ).length;
    return { all, allocated, available };
  }, [assets]);

  const exportAssetRows = (rows: Asset[], suffix: string) => {
    exportToCsv(
      `AssetPlus_${isFinance ? 'Valuation' : 'Register'}_${suffix}_${asOfDate}`,
      [
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Tag', accessor: (a) => a.asset_tag || '' },
        { header: 'Domain', accessor: (a) => a.asset_domain || 'ITAM' },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Manufacturer', accessor: (a) => a.manufacturer || '' },
        { header: 'Model', accessor: (a) => a.model || '' },
        { header: 'Serial Number', accessor: (a) => a.serial_number || '' },
        { header: 'Site / Facility', accessor: (a) => a.site_name || '' },
        { header: 'Location / Room', accessor: (a) => a.current_location_text || '' },
        { header: 'Assigned Custodian', accessor: (a) => a.assigned_employee_name || 'Unassigned' },
        { header: 'Department', accessor: (a) => a.department_name || '' },
        { header: 'Acquisition Cost (INR)', accessor: (a) => a.acquisition_cost },
        { header: 'Net Book Value (INR)', accessor: (a) => a.netBookValue },
        { header: 'Depreciation Method', accessor: (a) => a.book_method || 'SLM' },
        { header: 'Acquisition Date', accessor: (a) => a.acquisition_date || '' },
        { header: 'Status', accessor: (a) => a.status },
        { header: 'Condition', accessor: (a) => a.condition_code || '' },
        { header: 'Verification Status', accessor: (a) => a.verification_status || 'NOT_VERIFIED' },
        { header: 'Last Verified Date', accessor: (a) => a.last_verified_at || 'Never' },
      ],
      rows
    );
  };

  const handleExportCsv = () => exportAssetRows(tabFilteredAssets, activeTab);

  // Enterprise DataGrid 2.0 Built-In Views
  const builtInViews = useMemo<GridBuiltInView[]>(() => {
    if (isFinance) {
      const financeViews: GridBuiltInView[] = [
        {
          id: 'preset_finance_high_value',
          name: 'High-Value Assets (≥ ₹1L)',
          description: 'Capital assets with gross cost of ₹1,00,000 or higher',
          columnFilters: { acquisition_cost: '100000~' },
          sortField: 'netBookValue',
          sortDirection: 'desc',
        },
        {
          id: 'preset_finance_leased',
          name: 'Leased & Rented (OpEx)',
          description: 'Non-owned assets tracked outside capitalization books',
          columnFilters: { ownership_type: 'LEASED|RENTED' },
          sortField: 'asset_number',
          sortDirection: 'asc',
        },
        {
          id: 'preset_finance_disposed',
          name: 'Disposed / Pending Retirement',
          description: 'Assets in disposal workflow or derecognized',
          columnFilters: { status: 'DISPOSED|PENDING_DISPOSAL' },
          sortField: 'acquisition_date',
          sortDirection: 'desc',
        },
      ];
      return financeViews;
    }

    const opsViews: GridBuiltInView[] = [
      {
        id: 'preset_ops_audit_exceptions',
        name: 'Audit Exceptions',
        description: 'Assets with overdue verification or open discrepancies',
        columnFilters: { verification_status: 'OVERDUE|DISCREPANCY' },
        sortField: 'asset_number',
        sortDirection: 'asc',
      },
      {
        id: 'preset_ops_eam_fleet',
        name: 'EAM Industrial Fleet',
        description: 'Plant machinery, utilities, and EAM-managed equipment',
        columnFilters: { asset_domain: 'EAM' },
        sortField: 'netBookValue',
        sortDirection: 'desc',
      },
      {
        id: 'preset_ops_leased',
        name: 'Leased / OpEx Assets',
        description: 'Leased and rented inventory across sites',
        columnFilters: { ownership_type: 'LEASED|RENTED' },
        sortField: 'asset_number',
        sortDirection: 'asc',
      },
      {
        id: 'preset_ops_high_value',
        name: 'High-Value Assets (≥ ₹1L)',
        description: 'Assets with Net Book Value ≥ ₹1,00,000',
        columnFilters: { netBookValue: '100000~' },
        sortField: 'netBookValue',
        sortDirection: 'desc',
      },
    ];
    return opsViews;
  }, [isFinance]);

  // Contextual Bulk Actions for Selected Rows
  const bulkActions = useMemo<DataGridBulkAction<Asset>[]>(() => {
    const actions: DataGridBulkAction<Asset>[] = [
      {
        id: 'export_full_selected',
        label: 'Export Full Register Fields',
        icon: FileSpreadsheet,
        variant: 'secondary',
        onAction: (rows) => exportAssetRows(rows, `selected_${rows.length}`),
      },
    ];
    return actions;
  }, [asOfDate, isFinance]);

  // DataGrid 2.0 Column Definitions (Pinned Asset Number, Unboxed Metadata, Non-Hue-Only Status)
  const gridColumns = useMemo<ExtendedColumnDefinition<Asset>[]>(() => {
    return [
      {
        id: 'asset_number',
        label: 'Asset Number',
        minWidth: 155,
        width: 165,
        pinned: 'left',
        accessor: (a) => `${a.asset_number} ${a.asset_tag || ''}`,
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div
              className="font-mono font-semibold tabular-nums"
              style={{ color: 'var(--ap-primary)' }}
            >
              {asset.asset_number}
            </div>
            {asset.asset_tag && (
              <div className="text-[11px] ap-text-subtle font-mono tabular-nums">
                {asset.asset_tag}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'asset_domain',
        label: 'Domain',
        minWidth: 80,
        align: 'center',
        filterType: 'select',
        filterOptions: [
          { label: 'ITAM', value: 'ITAM' },
          { label: 'EAM', value: 'EAM' },
        ],
        accessor: (a) => a.asset_domain || 'ITAM',
        cell: (asset) => (
          <span className="font-mono text-[11px] font-semibold ap-text-muted tracking-wide">
            {asset.asset_domain || 'ITAM'}
          </span>
        ),
      },
      {
        id: 'name',
        label: isFinance ? 'Asset Name & Specs' : 'Asset & Custodian',
        minWidth: 230,
        accessor: (a) =>
          `${a.name} ${a.manufacturer || ''} ${a.model || ''} ${a.serial_number || ''} ${a.assigned_employee_name || ''}`,
        cell: (asset) => (
          <div className="max-w-xs">
            <div className="font-semibold ap-text truncate">{asset.name}</div>
            <div className="text-[11px] ap-text-muted truncate">
              {[asset.manufacturer, asset.model].filter(Boolean).join(' ') || 'Standard Spec'}
              {asset.serial_number ? ` · SN ${asset.serial_number}` : ''}
            </div>
            <div className="text-[11px] truncate mt-0.5">
              {asset.assigned_employee_name ? (
                <span className="font-medium ap-text">{asset.assigned_employee_name}</span>
              ) : (
                <span className="ap-text-subtle">Unassigned · In Stock</span>
              )}
            </div>
          </div>
        ),
      },
      {
        id: 'category_name',
        label: isFinance ? 'Category & Policy' : 'Category',
        minWidth: 145,
        filterType: 'select',
        filterOptions: categories.map((c) => ({ label: c.name, value: c.name })),
        accessor: (a) => a.category_name || '',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="font-medium ap-text">{asset.category_name || '—'}</div>
            <div className="text-[11px] font-mono ap-text-subtle tabular-nums">
              {asset.book_method || 'SLM'}
              {asset.useful_life_months ? ` · ${asset.useful_life_months}m` : ''}
            </div>
          </div>
        ),
      },
      {
        id: 'site_name',
        label: 'Site & Location',
        minWidth: 145,
        defaultVisible: !isFinance,
        filterType: 'select',
        filterOptions: sites.map((s) => ({ label: s.name, value: s.name })),
        accessor: (a) => a.site_name || '',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="font-medium ap-text">{asset.site_name || '—'}</div>
            <div className="text-[11px] ap-text-subtle truncate max-w-[150px]">
              {asset.current_location_text || asset.department_name || 'Standard Premises'}
            </div>
          </div>
        ),
      },
      {
        id: 'acquisition_date',
        label: 'Acquisition Date',
        minWidth: 120,
        defaultVisible: isFinance,
        filterType: 'dateRange',
        accessor: (a) => a.acquisition_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] ap-text-muted tabular-nums whitespace-nowrap">
            {asset.acquisition_date || '—'}
          </span>
        ),
      },
      {
        id: 'acquisition_cost',
        label: 'Gross Cost',
        minWidth: 135,
        align: 'right',
        defaultVisible: isFinance,
        filterType: 'numberRange',
        accessor: (a) => Number(a.acquisition_cost) || 0,
        cell: (asset) => (
          <div className="text-right font-mono tabular-nums whitespace-nowrap font-semibold ap-text">
            {formatINR(asset.acquisition_cost)}
          </div>
        ),
      },
      {
        id: 'netBookValue',
        label: 'Net Book Value',
        minWidth: 140,
        align: 'right',
        filterType: 'numberRange',
        accessor: (a) => Number(a.netBookValue) || 0,
        cell: (asset) => (
          <div className="text-right font-mono tabular-nums whitespace-nowrap">
            <div className="font-semibold" style={{ color: 'var(--ap-success-text)' }}>
              {formatINR(asset.netBookValue)}
            </div>
            {!isFinance && (
              <div className="text-[11px] ap-text-subtle font-normal">
                Cost {formatINR(asset.acquisition_cost)}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'ownership_type',
        label: isFinance ? 'Ownership & Cap.' : 'Ownership',
        minWidth: 120,
        filterType: 'select',
        filterOptions: [
          { label: 'Owned (CapEx)', value: 'OWNED' },
          { label: 'Leased (OpEx)', value: 'LEASED' },
          { label: 'Rented (OpEx)', value: 'RENTED' },
        ],
        accessor: (a) => a.ownership_type || 'OWNED',
        cell: (asset) => (
          <div className="whitespace-nowrap">
            <div className="text-xs font-medium ap-text">
              {asset.ownership_type || 'OWNED'}
            </div>
            {isFinance && (
              <div className="text-[11px] ap-text-subtle">
                {asset.capitalization_type || 'CAPITALIZED'}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'verification_status',
        label: 'Verification',
        minWidth: 140,
        align: 'center',
        defaultVisible: !isFinance,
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
          const meta = getVerificationStatusMeta(asset.verification_status);
          return (
            <div className="flex flex-col items-center gap-0.5 whitespace-nowrap">
              <EnterpriseStatusIndicator tone={meta.tone} label={meta.label} />
              {asset.verification_status === 'VERIFIED' && asset.last_verified_at && (
                <span className="text-[10px] font-mono tabular-nums ap-text-subtle">
                  {asset.last_verified_at.split('T')[0]}
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: 'status',
        label: 'Status / Condition',
        minWidth: 135,
        align: 'center',
        filterType: 'select',
        filterOptions: [
          { label: 'In Use', value: 'IN_USE' },
          { label: 'In Stock', value: 'IN_STOCK' },
          { label: 'In Repair', value: 'IN_REPAIR' },
          { label: 'Pending Disposal', value: 'PENDING_DISPOSAL' },
          { label: 'Disposed', value: 'DISPOSED' },
        ],
        accessor: (a) => a.status,
        cell: (asset) => {
          const statusMeta = getAssetStatusMeta(asset.status);
          return (
            <div className="flex flex-col items-center gap-0.5 whitespace-nowrap">
              <EnterpriseStatusIndicator tone={statusMeta.tone} label={statusMeta.label} />
              {asset.condition_code && (
                <span className="text-[10px] ap-text-subtle font-medium">
                  {asset.condition_code}
                </span>
              )}
            </div>
          );
        },
      },
      // Optional toggleable columns
      {
        id: 'serial_number',
        label: 'Serial Number',
        minWidth: 140,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.serial_number || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] ap-text-muted tabular-nums">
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
            <div className="font-medium ap-text">{asset.manufacturer || '—'}</div>
            <div className="text-[11px] ap-text-subtle">{asset.model || '—'}</div>
          </div>
        ),
      },
      {
        id: 'department_name',
        label: 'Department / Cost Centre',
        minWidth: 150,
        defaultVisible: false,
        filterType: 'select',
        filterOptions: departments.map((d) => ({ label: d.name, value: d.name })),
        accessor: (a) => a.department_name || '',
        cell: (asset) => <span className="ap-text-muted">{asset.department_name || '—'}</span>,
      },
      {
        id: 'vendor_name',
        label: 'Vendor',
        minWidth: 145,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => a.vendor_name || '',
        cell: (asset) => <span className="ap-text-muted">{asset.vendor_name || '—'}</span>,
      },
      {
        id: 'po_invoice',
        label: 'PO / Invoice #',
        minWidth: 145,
        defaultVisible: false,
        filterType: 'text',
        accessor: (a) => `${a.purchase_order_number || ''} ${a.invoice_number || ''}`,
        cell: (asset) => (
          <div className="font-mono text-[11px] tabular-nums whitespace-nowrap">
            <div className="ap-text">{asset.purchase_order_number || '—'}</div>
            {asset.invoice_number && (
              <div className="text-[10px] ap-text-subtle">Inv {asset.invoice_number}</div>
            )}
          </div>
        ),
      },
      {
        id: 'useful_life_months',
        label: 'Useful Life',
        minWidth: 110,
        align: 'right',
        defaultVisible: false,
        filterType: 'numberRange',
        accessor: (a) => Number(a.useful_life_months) || 0,
        cell: (asset) => (
          <span className="font-mono text-[11px] ap-text-muted tabular-nums">
            {asset.useful_life_months ? `${asset.useful_life_months} mos` : '—'}
          </span>
        ),
      },
      {
        id: 'residual_value',
        label: 'Residual Value',
        minWidth: 130,
        align: 'right',
        defaultVisible: false,
        filterType: 'numberRange',
        accessor: (a) => Number(a.residual_value) || 0,
        cell: (asset) => (
          <span className="font-mono text-[11px] ap-text-muted tabular-nums">
            {formatINR(asset.residual_value)}
          </span>
        ),
      },
      {
        id: 'warranty_end_date',
        label: 'Warranty Expiry',
        minWidth: 120,
        defaultVisible: false,
        filterType: 'dateRange',
        accessor: (a) => a.warranty_end_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] ap-text-muted tabular-nums">
            {asset.warranty_end_date || '—'}
          </span>
        ),
      },
      {
        id: 'amc_end_date',
        label: 'AMC Expiry',
        minWidth: 120,
        defaultVisible: false,
        filterType: 'dateRange',
        accessor: (a) => a.amc_end_date || '',
        cell: (asset) => (
          <span className="font-mono text-[11px] ap-text-muted tabular-nums">
            {asset.amc_end_date || '—'}
          </span>
        ),
      },
      {
        id: 'condition_code',
        label: 'Condition',
        minWidth: 110,
        align: 'center',
        defaultVisible: false,
        filterType: 'select',
        filterOptions: [
          { label: 'EXCELLENT', value: 'EXCELLENT' },
          { label: 'GOOD', value: 'GOOD' },
          { label: 'FAIR', value: 'FAIR' },
          { label: 'POOR', value: 'POOR' },
          { label: 'DAMAGED', value: 'DAMAGED' },
        ],
        accessor: (a) => a.condition_code || '',
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 185,
        sortable: false,
        align: 'center',
        pinned: 'right',
        cell: (asset) => (
          <div
            className="flex items-center justify-center gap-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              title="Open Asset 360 Workspace"
              aria-label={`Open Asset 360 for ${asset.asset_number}`}
              onClick={() => onSelectAsset(asset.id)}
              className="p-1.5 rounded ap-btn-ghost cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
            </button>

            {currentUser?.role_code !== 'Viewer' && onOpenEditModal && (
              <button
                type="button"
                title="Edit Asset Details"
                aria-label={`Edit ${asset.asset_number}`}
                onClick={() => onOpenEditModal(asset)}
                className="p-1.5 rounded ap-btn-ghost cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}

            {currentUser?.role_code !== 'Viewer' &&
              asset.status !== 'DISPOSED' &&
              onOpenAmcRenewalModal && (
                <button
                  type="button"
                  title={asset.amc_end_date ? 'Renew AMC Contract' : 'Enroll in AMC Coverage'}
                  aria-label={`Manage AMC for ${asset.asset_number}`}
                  onClick={() => onOpenAmcRenewalModal(asset)}
                  className="p-1.5 rounded ap-btn-ghost cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                </button>
              )}

            {(currentUser?.role_code === 'AssetManager' ||
              currentUser?.role_code === 'Administrator') &&
              asset.status !== 'DISPOSED' && (
                <button
                  type="button"
                  title="Custody Issue / Transfer / Return"
                  aria-label={`Custody workflow for ${asset.asset_number}`}
                  onClick={() => onOpenCustodyModal(asset)}
                  className="p-1.5 rounded ap-btn-ghost cursor-pointer"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5" />
                </button>
              )}

            {currentUser?.role_code !== 'Viewer' &&
              asset.status !== 'DISPOSED' &&
              onOpenDisposalModal && (
                <button
                  type="button"
                  title="Decommission & Dispose Asset"
                  aria-label={`Decommission ${asset.asset_number}`}
                  onClick={() => onOpenDisposalModal(asset)}
                  className="p-1.5 rounded ap-btn-ghost hover:text-[var(--ap-danger-text)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}

            <button
              type="button"
              title="View QR Code"
              aria-label={`QR code for ${asset.asset_number}`}
              onClick={() => onOpenQrModal(asset)}
              className="p-1.5 rounded ap-btn-ghost cursor-pointer"
            >
              <QrCode className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              title="Print Asset Card"
              aria-label={`Print card for ${asset.asset_number}`}
              onClick={() => onOpenPrintModal(asset)}
              className="p-1.5 rounded ap-btn-ghost cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
            </button>
          </div>
        ),
      },
    ];
  }, [
    isFinance,
    categories,
    sites,
    departments,
    currentUser,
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
        title={isFinance ? 'Valuation Register' : 'Unified Asset Register'}
        badge={
          isFinance
            ? { label: 'Finance Valuation', tone: 'emerald' }
            : { label: 'Asset Register', tone: 'indigo' }
        }
        description={
          isFinance
            ? 'Fixed-asset valuation ledger with gross cost, Net Book Value, SLM/WDV depreciation policies, capitalization type, and PO/invoice drilldown.'
            : 'Authoritative asset inventory across ITAM and EAM with multi-site custody, financial valuation, and physical verification tracking.'
        }
        asOfDate={asOfDate}
        actions={
          currentUser?.role_code !== 'Viewer' ? (
            <EnterpriseButton
              variant="primary"
              size="md"
              icon={PlusCircle}
              onClick={onOpenRegisterModal}
            >
              Register Asset
            </EnterpriseButton>
          ) : undefined
        }
        tabs={[
          { id: 'all', label: 'All Enterprise Fleet', icon: Layers, count: counts.all },
          { id: 'allocated', label: 'Allocated Assets', icon: UserCheck, count: counts.allocated },
          { id: 'available', label: 'Available Stock', icon: PackageCheck, count: counts.available },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as RegisterTab)}
      />

      {/* Segmented Sub-Filters for Available Stock */}
      {activeTab === 'available' && (
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[11px] font-semibold ap-text-subtle">Stock Class:</span>
          <div className="inline-flex items-center rounded-md border ap-divider ap-surface p-0.5 gap-0.5">
            {(
              [
                { id: 'all-stock', label: 'All Available' },
                { id: 'new-stock', label: 'New Stock' },
                { id: 'returned-stock', label: 'Returned Stock' },
              ] as const
            ).map((opt) => {
              const isSelected = stockSubFilter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setStockSubFilter(opt.id)}
                  className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors cursor-pointer ${
                    isSelected ? 'ap-btn-primary' : 'ap-btn-ghost'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Enterprise DataGrid 2.0 */}
      <InAssetDataGrid<Asset>
        moduleKey={isFinance ? 'finance_valuation_register_v2' : 'unified_base_register_v2'}
        userId={currentUser?.id}
        data={tabFilteredAssets}
        columns={gridColumns}
        keyField="id"
        defaultSortField="asset_number"
        defaultSortDirection="asc"
        pageSize={25}
        selectable
        bulkActions={bulkActions}
        builtInViews={builtInViews}
        exportFileName={`AssetPlus_${isFinance ? 'Valuation' : 'Register'}_${asOfDate}`}
        onRowClick={(asset) => onSelectAsset(asset.id)}
        onImport={currentUser?.role_code !== 'Viewer' ? onOpenBulkImportModal : undefined}
        importTitle="Bulk import assets from CSV"
        onExportCsv={handleExportCsv}
        searchPlaceholder="Search by asset number, tag, serial number, model, or custodian..."
        emptyMessage="No assets found matching the selected criteria."
      />
    </div>
  );
};
