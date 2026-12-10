/**
 * EAM MRO Spare Parts Inventory Tab — Linked to Shared Stockrooms with Low-Stock Alerts & Restock
 * Standardized with InAssetPageHeader, 3 Finance-style KPI cards, and InAssetDataGrid
 */
import React, { useMemo, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { exportToCsv } from '../../lib/exportService.ts';
import { User, Vendor } from '../../types/inasset.ts';
import { EamSparePart, Stockroom } from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import { Package, Plus, AlertTriangle, RefreshCw, X, CheckCircle2 } from 'lucide-react';
import { formatStoreroomTypeLabel } from '../masterdata/MasterStoreroomsTab.tsx';

interface EamSparePartsTabProps {
  selectedCompanyId: number | null;
  currentUser?: User | null;
  asOfDate?: string;
  spareParts: EamSparePart[];
  stockrooms: Stockroom[];
  vendors: Vendor[];
  canMutate: boolean;
  onRefresh: () => void;
}

const EAM_CLASSES = [
  'HVAC',
  'MACHINERY',
  'VEHICLE',
  'UTILITY',
  'SAFETY_EQUIPMENT',
  'BUILDING',
  'FLOOR',
];

function formatINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

export const EamSparePartsTab: React.FC<EamSparePartsTabProps> = ({
  selectedCompanyId,
  currentUser,
  asOfDate,
  spareParts,
  stockrooms,
  vendors,
  canMutate,
  onRefresh,
}) => {
  const [subTab, setSubTab] = useState<'all' | 'low-stock'>('all');
  const [showNew, setShowNew] = useState(false);
  const [restockingId, setRestockingId] = useState<number | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [form, setForm] = useState({
    part_number: '',
    name: '',
    compatible_eam_class: 'MACHINERY',
    stockroom_id: stockrooms[0] ? String(stockrooms[0].id) : '',
    vendor_id: vendors[0] ? String(vendors[0].id) : '',
    quantity_on_hand: 10,
    reorder_point: 4,
    unit_cost: 2500,
    unit_of_measure: 'PCS',
  });

  const lowStockParts = useMemo(
    () => spareParts.filter((p) => p.quantity_on_hand <= p.reorder_point),
    [spareParts]
  );

  const totalInventoryValue = useMemo(
    () =>
      spareParts.reduce(
        (sum, p) => sum + (Number(p.quantity_on_hand) || 0) * (Number(p.unit_cost) || 0),
        0
      ),
    [spareParts]
  );

  const totalUnitsOnHand = useMemo(
    () => spareParts.reduce((sum, p) => sum + (Number(p.quantity_on_hand) || 0), 0),
    [spareParts]
  );

  const visibleParts = subTab === 'low-stock' ? lowStockParts : spareParts;

  const handleCreatePart = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    try {
      await fetchJson('/api/eam/spare-parts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          company_id:
            selectedCompanyId ??
            stockrooms.find((sr) => sr.id === Number(form.stockroom_id))?.company_id ??
            currentUser?.company_id ??
            1,
          part_number: form.part_number.trim() || undefined,
          name: form.name.trim(),
          compatible_eam_class: form.compatible_eam_class,
          stockroom_id: form.stockroom_id ? Number(form.stockroom_id) : null,
          vendor_id: form.vendor_id ? Number(form.vendor_id) : null,
          quantity_on_hand: Number(form.quantity_on_hand) || 0,
          reorder_point: Number(form.reorder_point) || 0,
          unit_cost: Number(form.unit_cost) || 0,
          unit_of_measure: form.unit_of_measure.trim() || 'PCS',
        }),
      });
      setShowNew(false);
      setForm({
        part_number: '',
        name: '',
        compatible_eam_class: 'MACHINERY',
        stockroom_id: stockrooms[0] ? String(stockrooms[0].id) : '',
        vendor_id: vendors[0] ? String(vendors[0].id) : '',
        quantity_on_hand: 10,
        reorder_point: 4,
        unit_cost: 2500,
        unit_of_measure: 'PCS',
      });
      setBanner({ type: 'ok', text: 'MRO spare part SKU registered in storeroom catalog.' });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to add spare part.' });
    }
  };

  const handleQuickRestock = async (part: EamSparePart, qty = 10) => {
    setBanner(null);
    setRestockingId(part.id);
    try {
      await fetchJson(`/api/eam/spare-parts/${part.id}/restock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: qty }),
      });
      setBanner({
        type: 'ok',
        text: `Restocked +${qty} ${part.unit_of_measure} of ${part.part_number} (${part.name}).`,
      });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to restock spare part.' });
    } finally {
      setRestockingId(null);
    }
  };

  const stockroomOptions = useMemo(
    () =>
      Array.from(new Set(spareParts.map((p) => p.stockroom_name || 'Central Store'))).map((name) => ({
        label: name,
        value: name,
      })),
    [spareParts]
  );

  const columns = useMemo<ExtendedColumnDefinition<EamSparePart>[]>(() => {
    const cols: ExtendedColumnDefinition<EamSparePart>[] = [
      {
        id: 'name',
        label: 'Part SKU & Name',
        minWidth: 230,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.part_number} ${row.name}`,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.name}</div>
            <div className="font-mono text-[11px] text-slate-500">{row.part_number}</div>
          </div>
        ),
      },
      {
        id: 'compatible_eam_class',
        label: 'Compatible Class',
        minWidth: 150,
        sortable: true,
        filterType: 'select',
        filterOptions: EAM_CLASSES.map((c) => ({ label: c.replace('_', ' '), value: c })),
        accessor: (row) => row.compatible_eam_class,
        cell: (row) => (
          <span className="text-slate-700 dark:text-slate-300 font-medium">
            {row.compatible_eam_class.replace('_', ' ')}
          </span>
        ),
      },
      {
        id: 'stockroom_name',
        label: 'Plant Storeroom & Vendor',
        minWidth: 190,
        sortable: true,
        filterType: 'select',
        filterOptions: stockroomOptions,
        accessor: (row) => row.stockroom_name || 'Central Store',
        cell: (row) => (
          <div>
            <div className="text-slate-800 dark:text-slate-200">
              {row.stockroom_name || 'Central Store'}
            </div>
            <div className="text-[11px] text-slate-500">{row.vendor_name || 'Direct Vendor'}</div>
          </div>
        ),
      },
      {
        id: 'quantity_on_hand',
        label: 'On Hand / Min',
        minWidth: 140,
        align: 'right',
        sortable: true,
        accessor: (row) => Number(row.quantity_on_hand) || 0,
        cell: (row) => {
          const isLow = row.quantity_on_hand <= row.reorder_point;
          return (
            <div className="font-mono tabular-nums">
              <div
                className={`font-bold ${
                  isLow ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-slate-100'
                }`}
              >
                {row.quantity_on_hand} {row.unit_of_measure}
              </div>
              <div className="text-[10px] text-slate-400">Min {row.reorder_point}</div>
            </div>
          );
        },
      },
      {
        id: 'total_value',
        label: 'Line Valuation',
        minWidth: 140,
        align: 'right',
        sortable: true,
        accessor: (row) => (Number(row.quantity_on_hand) || 0) * (Number(row.unit_cost) || 0),
        cell: (row) => (
          <div className="font-mono tabular-nums">
            <div className="font-bold text-slate-900 dark:text-slate-100">
              {formatINR(row.quantity_on_hand * row.unit_cost)}
            </div>
            <div className="text-[10px] text-slate-400">{formatINR(row.unit_cost)} ea</div>
          </div>
        ),
      },
      {
        id: 'stock_health',
        label: 'Stock Health',
        minWidth: 135,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'In Stock', value: 'IN_STOCK' },
          { label: 'Reorder Alert', value: 'LOW_STOCK' },
        ],
        accessor: (row) => (row.quantity_on_hand <= row.reorder_point ? 'LOW_STOCK' : 'IN_STOCK'),
        cell: (row) => {
          const isLow = row.quantity_on_hand <= row.reorder_point;
          return (
            <span
              className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                isLow
                  ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                  : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
              }`}
            >
              {isLow ? 'Reorder Alert' : 'In Stock'}
            </span>
          );
        },
      },
    ];

    if (canMutate) {
      cols.push({
        id: 'actions',
        label: 'Replenish',
        minWidth: 125,
        align: 'right',
        sortable: false,
        cell: (row) => (
          <button
            type="button"
            disabled={restockingId === row.id}
            onClick={(e) => {
              e.stopPropagation();
              handleQuickRestock(row, 10);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border border-slate-200 dark:border-slate-700 hover:border-amber-400 dark:hover:border-amber-600 text-slate-700 dark:text-slate-200 transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3 h-3 ${restockingId === row.id ? 'animate-spin' : ''}`} />
            <span>+10 Restock</span>
          </button>
        ),
      });
    }
    return cols;
  }, [canMutate, restockingId, stockroomOptions]);

  const handleExportCsv = () => {
    exportToCsv({
      filename: `InAsset_EAM_Spare_Parts_${asOfDate || 'export'}.csv`,
      data: visibleParts,
      columns: [
        { header: 'Part Number', accessor: (r) => r.part_number },
        { header: 'Name', accessor: (r) => r.name },
        { header: 'Compatible Class', accessor: (r) => r.compatible_eam_class },
        { header: 'Storeroom', accessor: (r) => r.stockroom_name || 'Central Store' },
        { header: 'Vendor', accessor: (r) => r.vendor_name || '' },
        { header: 'Qty On Hand', accessor: (r) => r.quantity_on_hand },
        { header: 'Reorder Point', accessor: (r) => r.reorder_point },
        { header: 'UOM', accessor: (r) => r.unit_of_measure },
        { header: 'Unit Cost (INR)', accessor: (r) => r.unit_cost },
        { header: 'Total Value (INR)', accessor: (r) => r.quantity_on_hand * r.unit_cost },
      ],
    });
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="MRO Spare Parts Inventory"
        badge={{ label: 'EAM · MRO Parts', tone: 'amber' }}
        description="Storeroom-backed maintenance consumables, compatible equipment mapping, reorder alerts, and 1-click inventory replenishment."
        asOfDate={asOfDate}
        actions={
          canMutate ? (
            <button
              type="button"
              onClick={() => setShowNew(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white cursor-pointer shadow-xs whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Spare Part</span>
            </button>
          ) : undefined
        }
        tabs={[
          { id: 'all', label: 'All MRO Spare Parts', icon: Package, count: spareParts.length },
          {
            id: 'low-stock',
            label: 'Reorder Alerts',
            icon: AlertTriangle,
            count: lowStockParts.length,
          },
        ]}
        activeTab={subTab}
        onTabChange={(id) => setSubTab(id as 'all' | 'low-stock')}
      />

      {/* 3 Finance-style KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Active MRO Catalog SKUs
          </span>
          <div className="text-3xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">
            {spareParts.length}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{totalUnitsOnHand.toLocaleString('en-IN')} Total Units</span>
            <span>{stockrooms.length} Storeroom(s)</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Below Reorder Point
          </span>
          <div
            className={`text-3xl font-extrabold font-mono ${
              lowStockParts.length > 0
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {lowStockParts.length}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>
              {lowStockParts.length > 0 ? 'Replenishment recommended' : 'All stock levels healthy'}
            </span>
            {lowStockParts.length > 0 && (
              <button
                type="button"
                onClick={() => setSubTab('low-stock')}
                className="font-semibold text-amber-600 dark:text-amber-400 hover:underline cursor-pointer"
              >
                Filter Alerts →
              </button>
            )}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            On-Hand MRO Valuation
          </span>
          <div className="text-3xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono">
            {formatINR(totalInventoryValue)}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>Weighted by Unit Cost</span>
            <span>Storeroom Ledger</span>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between px-4 py-2.5 rounded-lg border text-xs ${
            banner.type === 'ok'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Register MRO Spare Part Modal — AssetFormModal UX */}
      {showNew && canMutate && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4"
          onClick={() => setShowNew(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl max-w-3xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800/70 flex items-center justify-center text-amber-600 dark:text-amber-400">
                  <Package className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Register MRO Spare Part SKU
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Add a maintenance consumable to a Plant Storeroom or Central Depot with reorder threshold
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowNew(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={handleCreatePart}
              className="flex flex-col flex-1 overflow-hidden text-xs"
            >
              <div className="overflow-y-auto p-5 space-y-5">
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                    Part Classification & Storeroom Assignment
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Part Name <span className="text-rose-500">*</span>
                      </label>
                      <input
                        required
                        placeholder="e.g., Hydraulic Seal Kit 50mm"
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Part Number (Optional)
                      </label>
                      <input
                        placeholder="Auto-generated if blank"
                        value={form.part_number}
                        onChange={(e) => setForm({ ...form, part_number: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Compatible EAM Class <span className="text-rose-500">*</span>
                      </label>
                      <select
                        value={form.compatible_eam_class}
                        onChange={(e) => setForm({ ...form, compatible_eam_class: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      >
                        {EAM_CLASSES.map((cls) => (
                          <option key={cls} value={cls}>
                            {cls.replace('_', ' ')}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="md:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Storeroom Location
                      </label>
                      <select
                        value={form.stockroom_id}
                        onChange={(e) => setForm({ ...form, stockroom_id: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      >
                        <option value="">-- Select Storeroom --</option>
                        {stockrooms.map((sr) => (
                          <option key={sr.id} value={sr.id}>
                            {sr.code} · {sr.name} ({formatStoreroomTypeLabel(sr.stockroom_type)})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Preferred Vendor
                      </label>
                      <select
                        value={form.vendor_id}
                        onChange={(e) => setForm({ ...form, vendor_id: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      >
                        <option value="">-- Preferred Vendor --</option>
                        {vendors.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                <div className="pt-4 border-t border-slate-100 dark:border-slate-800">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                    Stock Quantities & Unit Valuation
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Unit of Measure
                      </label>
                      <input
                        placeholder="PCS / SET / LTR"
                        value={form.unit_of_measure}
                        onChange={(e) => setForm({ ...form, unit_of_measure: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Initial Qty On Hand
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={form.quantity_on_hand}
                        onChange={(e) => setForm({ ...form, quantity_on_hand: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Reorder Point
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={form.reorder_point}
                        onChange={(e) => setForm({ ...form, reorder_point: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Unit Cost (INR)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={form.unit_cost}
                        onChange={(e) => setForm({ ...form, unit_cost: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                      />
                    </div>
                  </div>
                  <div className="mt-3 px-3.5 py-2.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/70 dark:border-amber-900/50 flex items-center justify-between text-[11px]">
                    <span className="text-amber-800 dark:text-amber-200 font-medium">
                      Opening Inventory Valuation
                    </span>
                    <span className="font-mono font-bold text-amber-700 dark:text-amber-300">
                      {formatINR((Number(form.quantity_on_hand) || 0) * (Number(form.unit_cost) || 0))}
                    </span>
                  </div>
                </div>
              </div>

              {/* Sticky Footer */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Manage Storerooms under Admin → Master Data & Entities
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowNew(false)}
                    className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-700 text-white shadow-xs cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Save Spare Part</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Standardized InAssetDataGrid */}
      <InAssetDataGrid
        moduleKey={`eam_spare_parts_${subTab}`}
        data={visibleParts}
        columns={columns}
        keyField="id"
        userId={currentUser?.id}
        defaultSortField="quantity_on_hand"
        defaultSortDirection="asc"
        onExportCsv={handleExportCsv}
        searchPlaceholder="Search spare part SKUs, compatible equipment classes, or storerooms..."
        emptyMessage={
          subTab === 'low-stock'
            ? 'All MRO spare parts are above their reorder points.'
            : 'No spare parts registered yet.'
        }
      />
    </div>
  );
};
