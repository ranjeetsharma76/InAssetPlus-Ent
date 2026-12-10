import React, { useState, useMemo } from 'react';
import { Asset, User } from '../types/inasset.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { fetchJson } from '../lib/api.ts';
import { CurrencyInput } from '../components/ui/CurrencyInput.tsx';
import { appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  Wrench,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Search,
  Filter,
  Download,
  Calendar,
  X,
  RefreshCw,
  PlusCircle,
  ShieldCheck,
  UserCheck,
  ArrowRight,
  FileText,
  Building,
} from 'lucide-react';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';

interface RepairsMaintenanceViewProps {
  assets: Asset[];
  currentUser: User | null;
  onSelectAsset: (assetId: number) => void;
  onOpenDisposalModal?: (asset: Asset) => void;
  onOpenAmcRenewalModal?: (asset: Asset) => void;
  asOfDate: string;
  onRefreshAssets?: () => void;
}

export const RepairsMaintenanceView: React.FC<RepairsMaintenanceViewProps> = ({
  assets,
  currentUser,
  onSelectAsset,
  onOpenDisposalModal,
  onOpenAmcRenewalModal,
  asOfDate,
  onRefreshAssets,
}) => {
  // Filters
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'IN_REPAIR' | 'DAMAGED' | 'EXPIRING_AMC'>('ALL');

  // Service Activity / Status Modal State
  const [selectedAsset, setSelectedAsset] = useState<Asset | null>(null);
  const [modalMode, setModalMode] = useState<'UPDATE_STATUS' | 'RECORD_LOG' | 'APPROVE_RETURN'>('UPDATE_STATUS');
  const [targetStatus, setTargetStatus] = useState<string>('IN_REPAIR');
  const [targetCondition, setTargetCondition] = useState<string>('GOOD');
  const [technicianName, setTechnicianName] = useState('');
  const [serviceCost, setServiceCost] = useState('');
  const [expectedReturnDate, setExpectedReturnDate] = useState('');
  const [serviceNotes, setServiceNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const activeFleet = useMemo(() => {
    return assets.filter((a) => a.status !== 'DISPOSED');
  }, [assets]);

  // Workshop metrics
  const inRepairAssets = useMemo(() => activeFleet.filter((a) => a.status === 'IN_REPAIR'), [activeFleet]);
  const damagedAssets = useMemo(() => activeFleet.filter((a) => a.condition_code === 'DAMAGED' || a.condition_code === 'POOR'), [activeFleet]);
  const amcExpiringAssets = useMemo(() => activeFleet.filter((a) => {
    const m = a.amcDaysRemaining;
    return typeof m === 'number' && m >= 0 && m <= 30;
  }), [activeFleet]);

  // Filtered assets list
  const filteredAssets = useMemo(() => {
    return activeFleet.filter((a) => {
      if (statusFilter === 'IN_REPAIR' && a.status !== 'IN_REPAIR') return false;
      if (statusFilter === 'DAMAGED' && a.condition_code !== 'DAMAGED' && a.condition_code !== 'POOR') return false;
      if (statusFilter === 'EXPIRING_AMC') {
        const m = a.amcDaysRemaining;
        if (!(typeof m === 'number' && m >= 0 && m <= 30)) return false;
      }
      return true;
    });
  }, [activeFleet, statusFilter]);

  // Centralized CSV Export Action
  const handleExportCsv = () => {
    exportToCsv({
      data: filteredAssets,
      filename: `Repairs_Maintenance_Workshop_${asOfDate}.csv`,
      columns: [
        { header: 'Asset Number', accessor: (a) => a.asset_number },
        { header: 'Asset Tag', accessor: (a) => a.asset_tag || '' },
        { header: 'Asset Name', accessor: (a) => a.name },
        { header: 'Category', accessor: (a) => a.category_name || '' },
        { header: 'Repair / Operational Status', accessor: (a) => a.status },
        { header: 'Condition Code', accessor: (a) => a.condition_code || 'GOOD' },
        { header: 'Assigned User', accessor: (a) => a.assigned_employee_name || 'Unassigned' },
        { header: 'Facility / Site', accessor: (a) => a.site_name || '' },
        { header: 'Warranty Expiry', accessor: (a) => a.warranty_end_date || '' },
        { header: 'AMC Expiry', accessor: (a) => a.amc_end_date || '' },
        { header: 'Notes & Service History', accessor: (a) => a.notes || '' },
      ],
    });
  };

  const handleOpenModal = (asset: Asset, mode: 'UPDATE_STATUS' | 'RECORD_LOG' | 'APPROVE_RETURN') => {
    setSelectedAsset(asset);
    setModalMode(mode);
    if (mode === 'APPROVE_RETURN') {
      setTargetStatus('IN_STOCK');
      setTargetCondition('GOOD');
      setServiceNotes('Hardware repaired, diagnostics passed, approved return to stock.');
    } else if (mode === 'RECORD_LOG') {
      setTargetStatus(asset.status);
      setTargetCondition(asset.condition_code || 'GOOD');
      setServiceNotes('Scheduled servicing and diagnostic check performed.');
    } else {
      setTargetStatus(asset.status === 'IN_REPAIR' ? 'IN_STOCK' : 'IN_REPAIR');
      setTargetCondition(asset.condition_code || 'FAIR');
      setServiceNotes('');
    }
    setTechnicianName('');
    setServiceCost('');
    const returnDate = new Date();
    returnDate.setDate(returnDate.getDate() + 7);
    setExpectedReturnDate(returnDate.toISOString().split('T')[0]);
  };

  const handleSaveAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAsset) return;

    try {
      setIsSubmitting(true);
      await fetchJson(`/api/assets/${selectedAsset.id}/maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: targetStatus,
          condition_code: targetCondition,
          service_notes: `[Workshop ${modalMode}] Tech: ${technicianName || 'Internal IT'}, Expected Return: ${expectedReturnDate || 'N/A'}. ${serviceNotes}`,
          service_vendor: technicianName,
          service_cost: serviceCost ? Number(serviceCost) : null,
        }),
      });

      setToastMessage(`Maintenance updated for ${selectedAsset.asset_number}: Status -> ${targetStatus}`);
      setSelectedAsset(null);
      if (onRefreshAssets) onRefreshAssets();
      setTimeout(() => setToastMessage(null), 4000);
    } catch (err: any) {
      appToast.error(`Error updating maintenance: ${err.message}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const workshopColumns = useMemo<ExtendedColumnDefinition<Asset>[]>(() => [
    {
      id: 'asset_number',
      label: 'Asset # & Tag',
      minWidth: 135,
      width: 150,
      sortable: true,
      filterType: 'text',
      accessor: (a) => `${a.asset_number} ${a.asset_tag || ''}`,
      cell: (asset) => (
        <div className="font-mono font-bold text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
          <div>{asset.asset_number}</div>
          {asset.asset_tag && <span className="text-[10px] text-slate-400 font-sans block">{asset.asset_tag}</span>}
        </div>
      ),
    },
    {
      id: 'name',
      label: 'Asset & Model',
      minWidth: 190,
      width: 240,
      sortable: true,
      filterType: 'text',
      accessor: (a) => `${a.name} ${a.manufacturer || ''} ${a.model || ''}`,
      cell: (asset) => (
        <div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectAsset(asset.id);
            }}
            className="font-bold text-slate-900 dark:text-slate-100 hover:text-indigo-600 dark:hover:text-indigo-300 text-left cursor-pointer"
          >
            {asset.name}
          </button>
          <div className="text-[10px] text-slate-500 dark:text-slate-400">
            {asset.manufacturer} {asset.model}
          </div>
        </div>
      ),
    },
    {
      id: 'category_name',
      label: 'Category',
      minWidth: 120,
      width: 150,
      sortable: true,
      filterType: 'text',
      accessor: (a) => a.category_name || '',
    },
    {
      id: 'site_name',
      label: 'Facility / Site',
      minWidth: 120,
      width: 150,
      sortable: true,
      filterType: 'text',
      accessor: (a) => a.site_name || '',
    },
    {
      id: 'status',
      label: 'Status',
      minWidth: 115,
      width: 125,
      sortable: true,
      filterType: 'select',
      filterOptions: [
        { label: 'IN_REPAIR', value: 'IN_REPAIR' },
        { label: 'IN_USE', value: 'IN_USE' },
        { label: 'IN_STOCK', value: 'IN_STOCK' },
      ],
      align: 'center',
      accessor: (a) => a.status,
      cell: (asset) => (
        <span
          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
            asset.status === 'IN_REPAIR'
              ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
              : asset.status === 'IN_USE'
              ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
          }`}
        >
          {asset.status}
        </span>
      ),
    },
    {
      id: 'condition_code',
      label: 'Condition',
      minWidth: 110,
      width: 125,
      sortable: true,
      filterType: 'select',
      filterOptions: [
        { label: 'EXCELLENT', value: 'EXCELLENT' },
        { label: 'GOOD', value: 'GOOD' },
        { label: 'FAIR', value: 'FAIR' },
        { label: 'POOR', value: 'POOR' },
        { label: 'DAMAGED', value: 'DAMAGED' },
      ],
      align: 'center',
      accessor: (a) => a.condition_code || 'GOOD',
      cell: (asset) => (
        <span
          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
            asset.condition_code === 'DAMAGED' || asset.condition_code === 'POOR'
              ? 'bg-rose-50 dark:bg-rose-950/45 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70'
              : asset.condition_code === 'FAIR'
              ? 'bg-amber-50 dark:bg-amber-950/45 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
              : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
          }`}
        >
          {asset.condition_code || 'GOOD'}
        </span>
      ),
    },
    {
      id: 'assigned_employee_name',
      label: 'Custodian',
      minWidth: 140,
      width: 160,
      sortable: true,
      filterType: 'text',
      accessor: (a) => a.assigned_employee_name || 'Unassigned',
      cell: (asset) => (
        <span className="text-slate-700 dark:text-slate-300">
          {asset.assigned_employee_name || <span className="text-slate-400 italic">Stock Pool</span>}
        </span>
      ),
    },
    {
      id: 'amc_end_date',
      label: 'AMC Expiry',
      minWidth: 120,
      width: 135,
      sortable: true,
      filterType: 'dateRange',
      accessor: (a) => a.amc_end_date || '',
      cell: (asset) => (
        <div className="font-mono text-[11px] tabular-nums">
          <span className="text-slate-700 dark:text-slate-300">{asset.amc_end_date || '—'}</span>
          {typeof asset.amcDaysRemaining === 'number' && asset.amcDaysRemaining >= 0 && asset.amcDaysRemaining <= 30 && (
            <span className="block text-[10px] text-amber-700 dark:text-amber-300 font-semibold font-sans">
              Due in {asset.amcDaysRemaining}d
            </span>
          )}
        </div>
      ),
    },
    {
      id: 'actions',
      label: 'Workshop Actions',
      minWidth: 255,
      width: 270,
      sortable: false,
      align: 'center',
      accessor: (a) => a.asset_number,
      cell: (asset) => (
        <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
          {currentUser?.role_code !== 'Viewer' && (
            <>
              <button
                type="button"
                onClick={() => handleOpenModal(asset, 'UPDATE_STATUS')}
                className="px-2 py-1 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 rounded text-[11px] font-semibold cursor-pointer"
              >
                Status
              </button>
              <button
                type="button"
                onClick={() => handleOpenModal(asset, 'RECORD_LOG')}
                className="px-2 py-1 bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 rounded text-[11px] font-semibold cursor-pointer"
              >
                Log
              </button>
              {onOpenAmcRenewalModal && (
                <button
                  type="button"
                  onClick={() => onOpenAmcRenewalModal(asset)}
                  className="px-2 py-1 bg-amber-50 dark:bg-amber-950/45 hover:bg-amber-100 dark:hover:bg-amber-900/60 text-amber-800 dark:text-amber-300 rounded text-[11px] font-semibold cursor-pointer"
                  title={asset.amc_end_date ? 'Renew AMC Contract' : 'Enroll in AMC'}
                >
                  AMC
                </button>
              )}
              {asset.status === 'IN_REPAIR' && (
                <button
                  type="button"
                  onClick={() => handleOpenModal(asset, 'APPROVE_RETURN')}
                  className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-semibold cursor-pointer"
                >
                  RTC
                </button>
              )}
              {onOpenDisposalModal && (
                <button
                  type="button"
                  onClick={() => onOpenDisposalModal(asset)}
                  className="px-2 py-1 bg-rose-50 dark:bg-rose-950/45 hover:bg-rose-100 dark:hover:bg-rose-900/60 text-rose-700 dark:text-rose-300 rounded text-[11px] font-semibold cursor-pointer"
                >
                  Scrap
                </button>
              )}
            </>
          )}
        </div>
      ),
    },
  ], [currentUser, onSelectAsset, onOpenDisposalModal, onOpenAmcRenewalModal]);

  return (
    <div className="space-y-6">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="bg-emerald-600 text-white px-4 py-2.5 text-xs font-semibold rounded-xl flex items-center justify-between shadow-lg animate-in fade-in">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-200" />
            <span>{toastMessage}</span>
          </div>
          <button onClick={() => setToastMessage(null)} className="text-emerald-200 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Sub-module Summary Strip */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Repairs & Maintenance Workshop</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Operational asset workshop monitoring repairs, technician servicing logs, and Return-to-Service (RTC) approvals
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-900 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 shadow-2xs">
          <Calendar className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
          <span>Active Valuation Date:</span>
          <span className="font-mono font-bold text-slate-800 dark:text-slate-200 tabular-nums">{asOfDate}</span>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">Undergoing Repair</span>
            <span className="text-3xl font-extrabold text-blue-600 dark:text-blue-400 font-mono">{inRepairAssets.length}</span>
            <span className="text-xs text-slate-400 block mt-1">Status: IN_REPAIR</span>
          </div>
          <div className="w-9 h-9 rounded-lg bg-blue-50 dark:bg-blue-950/45 text-blue-600 dark:text-blue-400 flex items-center justify-center">
            <Wrench className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">Degraded / Damaged</span>
            <span className="text-3xl font-extrabold text-rose-600 dark:text-rose-400 font-mono">{damagedAssets.length}</span>
            <span className="text-xs text-slate-400 block mt-1">POOR or DAMAGED condition</span>
          </div>
          <div className="w-9 h-9 rounded-lg bg-rose-50 dark:bg-rose-950/45 text-rose-600 dark:text-rose-400 flex items-center justify-center">
            <AlertTriangle className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">Expiring AMCs (&lt;30d)</span>
            <span className="text-3xl font-extrabold text-amber-600 dark:text-amber-400 font-mono">{amcExpiringAssets.length}</span>
            <span className="text-xs text-slate-400 block mt-1">Vendor contracts due for renewal</span>
          </div>
          <div className="w-9 h-9 rounded-lg bg-amber-50 dark:bg-amber-950/45 text-amber-600 dark:text-amber-400 flex items-center justify-center">
            <Clock className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex items-center justify-between">
          <div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 block">Total Active Units</span>
            <span className="text-3xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">{activeFleet.length}</span>
            <span className="text-xs text-slate-400 block mt-1">Fleet monitored in workshop</span>
          </div>
          <div className="w-9 h-9 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 flex items-center justify-center">
            <ShieldCheck className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-slate-600 dark:text-slate-400 flex items-center gap-1">
            <Filter className="w-3.5 h-3.5 text-slate-400" />
            Queue:
          </span>
          <button
            onClick={() => setStatusFilter('ALL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              statusFilter === 'ALL' ? 'bg-indigo-600 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300'
            }`}
          >
            All Workshop ({activeFleet.length})
          </button>
          <button
            onClick={() => setStatusFilter('IN_REPAIR')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              statusFilter === 'IN_REPAIR' ? 'bg-indigo-600 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300'
            }`}
          >
            In Active Repair ({inRepairAssets.length})
          </button>
          <button
            onClick={() => setStatusFilter('DAMAGED')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              statusFilter === 'DAMAGED' ? 'bg-rose-600 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300'
            }`}
          >
            Damaged Hardware ({damagedAssets.length})
          </button>
          <button
            onClick={() => setStatusFilter('EXPIRING_AMC')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
              statusFilter === 'EXPIRING_AMC' ? 'bg-amber-600 text-white' : 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300'
            }`}
          >
            Expiring AMC ({amcExpiringAssets.length})
          </button>
        </div>
      </div>

      {/* InAssetDataGrid Workshop Table */}
      <InAssetDataGrid<Asset>
        moduleKey="maintenance_workshop"
        userId={currentUser?.id}
        data={filteredAssets}
        columns={workshopColumns}
        onExportCsv={handleExportCsv}
        searchPlaceholder="Quick search workshop equipment by number, tag, model, site, or custodian..."
        emptyMessage="No equipment records match the current workshop filter."
      />

      {/* Modal: Update Status / Log Service / Return to Service */}
      {selectedAsset && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-800/60">
              <div className="flex items-center gap-2">
                <Wrench className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">
                  {modalMode === 'APPROVE_RETURN'
                    ? 'Approve Return to Service (RTC)'
                    : modalMode === 'RECORD_LOG'
                    ? 'Record Technician Service Log'
                    : 'Update Repair & Maintenance Status'}
                </h3>
              </div>
              <button onClick={() => setSelectedAsset(null)} className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveAction} className="p-5 space-y-4 text-xs">
              <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                <div className="font-mono font-bold text-indigo-600 dark:text-indigo-400 text-sm">{selectedAsset.asset_number}</div>
                <div className="font-semibold text-slate-800 dark:text-slate-200">{selectedAsset.name}</div>
                <div className="text-slate-400 text-[11px] mt-0.5">
                  Current: {selectedAsset.status} • Condition: {selectedAsset.condition_code} • Site: {selectedAsset.site_name}
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Target Operational Status</label>
                <select
                  value={targetStatus}
                  onChange={(e) => setTargetStatus(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 font-medium"
                >
                  <option value="IN_STOCK">IN_STOCK (Return to Storage Pool)</option>
                  <option value="IN_USE">IN_USE (Return to Active Custodian)</option>
                  <option value="IN_REPAIR">IN_REPAIR (Under Maintenance/Workshop)</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Hardware Condition</label>
                <select
                  value={targetCondition}
                  onChange={(e) => setTargetCondition(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 font-medium"
                >
                  <option value="GOOD">GOOD (Operating Normal)</option>
                  <option value="NEW">NEW (Replacement / Pristine)</option>
                  <option value="FAIR">FAIR (Minor Wear, Operational)</option>
                  <option value="POOR">POOR (Degraded / Needs Attention)</option>
                  <option value="DAMAGED">DAMAGED (Hardware Failure)</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Assigned Technician / Vendor</label>
                <input
                  type="text"
                  placeholder="e.g., Authorized OEM Engineer / Internal IT Support"
                  value={technicianName}
                  onChange={(e) => setTechnicianName(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Expected Return Date</label>
                <input
                  type="date"
                  value={expectedReturnDate}
                  onChange={(e) => setExpectedReturnDate(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 font-mono"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1 whitespace-nowrap">
                  Service Cost
                </label>
                <CurrencyInput
                  currencyCode="INR"
                  placeholder="0.00"
                  value={serviceCost}
                  onChange={(e) => setServiceCost(e.target.value)}
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Technician Notes & Diagnostics</label>
                <textarea
                  rows={2}
                  placeholder="Describe repair actions taken, component replacements, diagnostic test results..."
                  value={serviceNotes}
                  onChange={(e) => setServiceNotes(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setSelectedAsset(null)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold transition flex items-center gap-1.5 shadow-xs"
                >
                  {isSubmitting && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>Save Workshop Action</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
