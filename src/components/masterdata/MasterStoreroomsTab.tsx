/**
 * Master Data & Entities — Storerooms Directory (IT Storeroom, Plant Storeroom, Central Depot)
 * Governed centrally in Admin -> Master Data with InAssetDataGrid & AssetFormModal-style modal.
 */
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { exportToCsv } from '../../lib/exportService.ts';
import { Site, Employee, User } from '../../types/inasset.ts';
import { Stockroom } from '../../types/itamEam.ts';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import {
  Warehouse,
  Pencil,
  CheckCircle2,
  X,
  RotateCcw,
  Power,
  Laptop,
  Factory,
  Boxes,
  MapPin,
} from 'lucide-react';

export type StoreroomTypeCode = 'IT_STOCKROOM' | 'EAM_PARTS_STORE' | 'CENTRAL_DEPOT';

export const STOREROOM_TYPE_META: Record<
  StoreroomTypeCode,
  { label: string; description: string; badgeClass: string }
> = {
  IT_STOCKROOM: {
    label: 'IT Storeroom',
    description: 'IT hardware staging, laptops, servers & accessories',
    badgeClass:
      'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800/70',
  },
  EAM_PARTS_STORE: {
    label: 'Plant Storeroom',
    description: 'Plant machinery spares, MRO consumables & facility tools',
    badgeClass:
      'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
  },
  CENTRAL_DEPOT: {
    label: 'Central Depot',
    description: 'Shared multi-domain hub serving both IT & Plant sites',
    badgeClass:
      'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70',
  },
};

export function formatStoreroomTypeLabel(type: string): string {
  return STOREROOM_TYPE_META[type as StoreroomTypeCode]?.label || type.replace(/_/g, ' ');
}

interface MasterStoreroomsTabProps {
  selectedCompanyId: number | null;
  currentUser: User | null;
  sites: Site[];
  employees: Employee[];
  openCreateSignal: number;
  onCountChange?: (count: number) => void;
  onNotice?: (notice: { type: 'success' | 'error'; message: string }) => void;
}

export const MasterStoreroomsTab: React.FC<MasterStoreroomsTabProps> = ({
  selectedCompanyId,
  currentUser,
  sites,
  employees,
  openCreateSignal,
  onCountChange,
  onNotice,
}) => {
  const [storerooms, setStorerooms] = useState<Stockroom[]>([]);
  const [loading, setLoading] = useState(true);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editing, setEditing] = useState<Stockroom | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [siteId, setSiteId] = useState<string>('');
  const [storeroomType, setStoreroomType] = useState<StoreroomTypeCode>('IT_STOCKROOM');
  const [managerEmployeeId, setManagerEmployeeId] = useState<string>('');
  const [capacity, setCapacity] = useState<string>('200');
  const [isActive, setIsActive] = useState(true);

  const canMutate =
    currentUser?.role_code === 'Administrator' || currentUser?.role_code === 'AssetManager';

  const loadStorerooms = useCallback(async () => {
    try {
      setLoading(true);
      const qs = selectedCompanyId ? `?company_id=${selectedCompanyId}` : '';
      const rows = await fetchJson<Stockroom[]>(`/api/platform/stockrooms${qs}`);
      setStorerooms(rows || []);
      if (onCountChange) onCountChange((rows || []).length);
    } catch (err: any) {
      onNotice?.({ type: 'error', message: err?.message || 'Failed to load storerooms' });
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, onCountChange, onNotice]);

  useEffect(() => {
    loadStorerooms();
  }, [loadStorerooms]);

  const openCreateModal = useCallback(() => {
    setEditing(null);
    setFormError(null);
    setCode('');
    setName('');
    setSiteId(sites[0] ? String(sites[0].id) : '');
    setStoreroomType('IT_STOCKROOM');
    setManagerEmployeeId('');
    setCapacity('200');
    setIsActive(true);
    setIsModalOpen(true);
  }, [sites]);

  useEffect(() => {
    if (openCreateSignal > 0) {
      openCreateModal();
    }
  }, [openCreateSignal, openCreateModal]);

  const openEditModal = (sr: Stockroom) => {
    setEditing(sr);
    setFormError(null);
    setCode(sr.code || '');
    setName(sr.name || '');
    setSiteId(sr.site_id ? String(sr.site_id) : sites[0] ? String(sites[0].id) : '');
    setStoreroomType(sr.stockroom_type || 'IT_STOCKROOM');
    setManagerEmployeeId(sr.manager_employee_id ? String(sr.manager_employee_id) : '');
    setCapacity(String(sr.capacity ?? 200));
    setIsActive(sr.is_active !== 0);
    setIsModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!code.trim() || !name.trim() || !siteId) {
      setFormError('Storeroom Code, Name, and Site are required.');
      return;
    }

    try {
      setSaving(true);
      const payload = {
        company_id: selectedCompanyId || currentUser?.company_id || 1,
        site_id: Number(siteId),
        code: code.trim().toUpperCase(),
        name: name.trim(),
        stockroom_type: storeroomType,
        manager_employee_id: managerEmployeeId ? Number(managerEmployeeId) : null,
        capacity: Math.max(1, Number(capacity) || 100),
        is_active: isActive ? 1 : 0,
      };

      if (editing) {
        await fetchJson(`/api/platform/stockrooms/${editing.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        onNotice?.({
          type: 'success',
          message: `Updated storeroom ${payload.code} (${payload.name}).`,
        });
      } else {
        await fetchJson('/api/platform/stockrooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        onNotice?.({
          type: 'success',
          message: `Created ${formatStoreroomTypeLabel(storeroomType)} "${payload.name}" (${payload.code}).`,
        });
      }
      setIsModalOpen(false);
      await loadStorerooms();
    } catch (err: any) {
      setFormError(err?.message || 'Failed to save storeroom');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (sr: Stockroom) => {
    try {
      const nextActive = sr.is_active === 0 ? 1 : 0;
      await fetchJson(`/api/platform/stockrooms/${sr.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: nextActive }),
      });
      onNotice?.({
        type: 'success',
        message: `${sr.name} marked ${nextActive ? 'Active' : 'Inactive'}.`,
      });
      await loadStorerooms();
    } catch (err: any) {
      onNotice?.({ type: 'error', message: err?.message || 'Failed to update storeroom status' });
    }
  };

  const summary = useMemo(() => {
    const itCount = storerooms.filter((s) => s.stockroom_type === 'IT_STOCKROOM').length;
    const plantCount = storerooms.filter((s) => s.stockroom_type === 'EAM_PARTS_STORE').length;
    const centralCount = storerooms.filter((s) => s.stockroom_type === 'CENTRAL_DEPOT').length;
    const totalAssets = storerooms.reduce((acc, s) => acc + (Number(s.asset_count) || 0), 0);
    const totalSpares = storerooms.reduce((acc, s) => acc + (Number(s.spare_part_units) || 0), 0);
    return { itCount, plantCount, centralCount, totalAssets, totalSpares };
  }, [storerooms]);

  // Site-by-site capacity utilization matrix for spatial visualization
  const siteCapacityMatrix = useMemo(() => {
    const map = new Map<
      string,
      {
        siteName: string;
        rooms: Stockroom[];
        usedUnits: number;
        totalCapacity: number;
      }
    >();

    for (const sr of storerooms) {
      const siteName = sr.site_name || 'Unassigned Site';
      const entry = map.get(siteName) || {
        siteName,
        rooms: [],
        usedUnits: 0,
        totalCapacity: 0,
      };
      const used = (Number(sr.asset_count) || 0) + (Number(sr.spare_part_units) || 0);
      const cap = Math.max(0, Number(sr.capacity) || 0);
      entry.rooms.push(sr);
      entry.usedUnits += used;
      entry.totalCapacity += cap;
      map.set(siteName, entry);
    }

    return Array.from(map.values()).sort((a, b) => b.usedUnits - a.usedUnits);
  }, [storerooms]);

  const columns = useMemo<ExtendedColumnDefinition<Stockroom>[]>(
    () => [
      {
        id: 'code',
        label: 'Storeroom Code',
        minWidth: 135,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.code,
        cell: (row) => (
          <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
            {row.code}
          </span>
        ),
      },
      {
        id: 'name',
        label: 'Storeroom Name',
        minWidth: 230,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.name} ${row.code}`,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {STOREROOM_TYPE_META[row.stockroom_type]?.description || 'Enterprise storeroom'}
            </div>
          </div>
        ),
      },
      {
        id: 'stockroom_type',
        label: 'Storeroom Type',
        minWidth: 155,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'IT Storeroom', value: 'IT_STOCKROOM' },
          { label: 'Plant Storeroom', value: 'EAM_PARTS_STORE' },
          { label: 'Central Depot', value: 'CENTRAL_DEPOT' },
        ],
        accessor: (row) => row.stockroom_type,
        cell: (row) => {
          const meta = STOREROOM_TYPE_META[row.stockroom_type];
          return (
            <span
              className={`inline-flex px-2.5 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${
                meta?.badgeClass ||
                'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
              }`}
            >
              {meta?.label || row.stockroom_type}
            </span>
          );
        },
      },
      {
        id: 'site_name',
        label: 'Site / Facility',
        minWidth: 170,
        sortable: true,
        filterType: 'select',
        filterOptions: sites.map((s) => ({ label: s.name, value: s.name })),
        accessor: (row) => row.site_name || '',
        cell: (row) => (
          <div className="whitespace-nowrap">
            <div className="font-medium text-slate-800 dark:text-slate-200">
              {row.site_name || '—'}
            </div>
            {row.site_code && (
              <div className="text-[10px] font-mono text-slate-400">{row.site_code}</div>
            )}
          </div>
        ),
      },
      {
        id: 'manager_name',
        label: 'Store Manager',
        minWidth: 155,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.manager_name || 'Unassigned',
        cell: (row) =>
          row.manager_name ? (
            <span className="text-slate-800 dark:text-slate-200 font-medium">{row.manager_name}</span>
          ) : (
            <span className="text-slate-400 italic text-[11px]">Unassigned</span>
          ),
      },
      {
        id: 'usage',
        label: 'Stock Usage / Capacity',
        minWidth: 165,
        align: 'right',
        sortable: true,
        accessor: (row) => (Number(row.asset_count) || 0) + (Number(row.spare_part_units) || 0),
        cell: (row) => {
          const used = (Number(row.asset_count) || 0) + (Number(row.spare_part_units) || 0);
          const cap = Number(row.capacity) || 0;
          const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
          return (
            <div className="font-mono tabular-nums text-right">
              <div className="font-bold text-slate-900 dark:text-slate-100">
                {used.toLocaleString('en-IN')} / {cap.toLocaleString('en-IN')}
                <span className="text-[10px] font-normal text-slate-400 ml-1">({pct}%)</span>
              </div>
              <div className="text-[10px] text-slate-500">
                {row.asset_count || 0} Assets · {row.spare_part_units || 0} Spares
              </div>
            </div>
          );
        },
      },
      {
        id: 'is_active',
        label: 'Status',
        minWidth: 105,
        align: 'center',
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Active', value: '1' },
          { label: 'Inactive', value: '0' },
        ],
        accessor: (row) => (row.is_active === 0 ? '0' : '1'),
        cell: (row) => (
          <span
            className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
              row.is_active === 0
                ? 'bg-slate-100 dark:bg-slate-800 text-slate-500 border-slate-200 dark:border-slate-700'
                : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
            }`}
          >
            {row.is_active === 0 ? 'Inactive' : 'Active'}
          </span>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        minWidth: 110,
        align: 'center',
        sortable: false,
        cell: (row) => (
          <div className="flex items-center justify-center gap-1" onClick={(e) => e.stopPropagation()}>
            {canMutate && (
              <>
                <button
                  type="button"
                  title="Edit Storeroom"
                  onClick={() => openEditModal(row)}
                  className="p-1.5 rounded-md hover:bg-indigo-50 dark:hover:bg-indigo-950/50 text-slate-600 dark:text-slate-300 hover:text-indigo-600 cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  title={row.is_active === 0 ? 'Reactivate Storeroom' : 'Deactivate Storeroom'}
                  onClick={() => handleToggleActive(row)}
                  className={`p-1.5 rounded-md cursor-pointer ${
                    row.is_active === 0
                      ? 'hover:bg-emerald-50 dark:hover:bg-emerald-950/50 text-emerald-600'
                      : 'hover:bg-rose-50 dark:hover:bg-rose-950/50 text-slate-500 hover:text-rose-600'
                  }`}
                >
                  {row.is_active === 0 ? (
                    <RotateCcw className="w-3.5 h-3.5" />
                  ) : (
                    <Power className="w-3.5 h-3.5" />
                  )}
                </button>
              </>
            )}
          </div>
        ),
      },
    ],
    [sites, canMutate]
  );

  const handleExport = () => {
    exportToCsv({
      filename: 'InAsset_Master_Storerooms.csv',
      data: storerooms,
      columns: [
        { header: 'Code', accessor: (r) => r.code },
        { header: 'Storeroom Name', accessor: (r) => r.name },
        { header: 'Storeroom Type', accessor: (r) => formatStoreroomTypeLabel(r.stockroom_type) },
        { header: 'Site', accessor: (r) => r.site_name || '' },
        { header: 'Store Manager', accessor: (r) => r.manager_name || '' },
        { header: 'In-Stock Assets', accessor: (r) => r.asset_count || 0 },
        { header: 'Spare Part Units', accessor: (r) => r.spare_part_units || 0 },
        { header: 'Capacity', accessor: (r) => r.capacity || 0 },
        { header: 'Status', accessor: (r) => (r.is_active === 0 ? 'Inactive' : 'Active') },
      ],
    });
  };

  return (
    <div className="space-y-5">
      {/* 3 Storeroom Type KPI Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>IT Storerooms</span>
            <Laptop className="w-4 h-4 text-blue-500" />
          </div>
          <div className="text-2xl font-extrabold text-blue-600 dark:text-blue-400 font-mono mt-1">
            {summary.itCount}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            Laptop, server &amp; IT staging stores
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>Plant Storerooms</span>
            <Factory className="w-4 h-4 text-amber-500" />
          </div>
          <div className="text-2xl font-extrabold text-amber-600 dark:text-amber-400 font-mono mt-1">
            {summary.plantCount}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            Plant MRO spares &amp; facility stores
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span>Central Depots &amp; Stock</span>
            <Boxes className="w-4 h-4 text-indigo-500" />
          </div>
          <div className="text-2xl font-extrabold text-indigo-600 dark:text-indigo-400 font-mono mt-1">
            {summary.centralCount}{' '}
            <span className="text-xs font-normal text-slate-400">
              depot(s) · {summary.totalAssets} assets · {summary.totalSpares} spares
            </span>
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
            Cross-domain hubs across sites
          </div>
        </div>
      </div>

      {/* Site & Storeroom Capacity Utilization Matrix */}
      {siteCapacityMatrix.length > 0 && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                Site &amp; Storeroom Capacity Utilization Matrix
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Real-time shelf occupancy across IT hardware staging stores, Plant MRO storerooms &amp; central depots
              </p>
            </div>
            <div className="flex items-center gap-3 text-[10px] font-semibold text-slate-500 dark:text-slate-400">
              <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-emerald-500" /> &lt; 75% Healthy</span>
              <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-amber-500" /> 75–94% High</span>
              <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-rose-500" /> &ge; 95% Near Full</span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {siteCapacityMatrix.map((siteGroup) => {
              const sitePct =
                siteGroup.totalCapacity > 0
                  ? Math.min(100, Math.round((siteGroup.usedUnits / siteGroup.totalCapacity) * 100))
                  : 0;
              return (
                <div
                  key={siteGroup.siteName}
                  className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 p-3 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-xs text-slate-900 dark:text-slate-100 truncate flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                      <span className="truncate">{siteGroup.siteName}</span>
                    </span>
                    <span className="font-mono text-[11px] font-semibold text-slate-600 dark:text-slate-300 shrink-0">
                      {siteGroup.usedUnits} / {siteGroup.totalCapacity || '—'} ({sitePct}%)
                    </span>
                  </div>

                  <div className="space-y-1.5">
                    {siteGroup.rooms.map((sr) => {
                      const used = (Number(sr.asset_count) || 0) + (Number(sr.spare_part_units) || 0);
                      const cap = Math.max(0, Number(sr.capacity) || 0);
                      const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
                      const barColor =
                        pct >= 95 ? 'bg-rose-500' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-500';
                      return (
                        <div key={sr.id} className="space-y-0.5 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-slate-700 dark:text-slate-300 font-medium">
                              <span className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400 mr-1">
                                {sr.code}
                              </span>
                              {sr.name}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500 shrink-0">
                              {used}/{cap || '—'}
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all ${barColor}`}
                              style={{ width: `${Math.max(pct, used > 0 ? 4 : 0)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <InAssetDataGrid<Stockroom>
        moduleKey="master_storerooms_v2"
        userId={currentUser?.id}
        data={storerooms}
        columns={columns}
        keyField="id"
        defaultSortField="code"
        defaultSortDirection="asc"
        onExportCsv={handleExport}
        searchPlaceholder="Search storeroom code, name, site, or store manager..."
        emptyMessage={
          loading ? 'Loading storerooms...' : 'No storerooms configured yet. Click "Add Storeroom" to create one.'
        }
      />

      {/* AssetFormModal-Style Centered Pop-Up Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-2xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800">
            {/* Modal Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
              <div>
                <div className="flex items-center gap-2">
                  <Warehouse className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    {editing ? `Edit Storeroom — ${editing.code}` : 'Register New Storeroom'}
                  </h2>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Define an IT Storeroom, Plant Storeroom, or Central Depot linked to an enterprise site.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden">
              <div className="overflow-y-auto p-5 space-y-4 text-xs">
                {formError && (
                  <div className="px-3.5 py-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-medium">
                    {formError}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Storeroom Type *
                    </label>
                    <select
                      required
                      value={storeroomType}
                      onChange={(e) => setStoreroomType(e.target.value as StoreroomTypeCode)}
                      className="w-full p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-semibold"
                    >
                      <option value="IT_STOCKROOM">IT Storeroom (IT Hardware &amp; Staging)</option>
                      <option value="EAM_PARTS_STORE">Plant Storeroom (EAM Machinery &amp; MRO Spares)</option>
                      <option value="CENTRAL_DEPOT">Central Depot (Shared Multi-Domain Hub)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Storeroom Code *
                    </label>
                    <input
                      required
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      placeholder={
                        storeroomType === 'IT_STOCKROOM'
                          ? 'e.g. BLR-IT-01'
                          : storeroomType === 'EAM_PARTS_STORE'
                          ? 'e.g. PUN-PLT-01'
                          : 'e.g. HQ-DEPOT-01'
                      }
                      className="w-full p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono uppercase"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Storeroom Name *
                    </label>
                    <input
                      required
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={
                        storeroomType === 'IT_STOCKROOM'
                          ? 'e.g. Bangalore HQ — IT Hardware Storeroom'
                          : storeroomType === 'EAM_PARTS_STORE'
                          ? 'e.g. Pune Plant — MRO & Machinery Storeroom'
                          : 'e.g. Regional Central Logistics Depot'
                      }
                      className="w-full p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="w-3 h-3 text-slate-400" /> Site / Facility *
                      </span>
                    </label>
                    <select
                      required
                      value={siteId}
                      onChange={(e) => setSiteId(e.target.value)}
                      className="w-full p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="">-- Select Site --</option>
                      {sites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.code} — {s.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Store Manager / Custodian
                    </label>
                    <select
                      value={managerEmployeeId}
                      onChange={(e) => setManagerEmployeeId(e.target.value)}
                      className="w-full p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    >
                      <option value="">Unassigned</option>
                      {employees.map((emp) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.display_name} ({emp.employee_number})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Capacity (Max Units)
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={capacity}
                      onChange={(e) => setCapacity(e.target.value)}
                      className="w-full p-2.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums"
                    />
                  </div>

                  {editing && (
                    <div className="flex items-end pb-2">
                      <label className="inline-flex items-center gap-2 font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={isActive}
                          onChange={(e) => setIsActive(e.target.checked)}
                          className="rounded border-slate-300"
                        />
                        <span>Storeroom Active for Inventory &amp; Spares</span>
                      </label>
                    </div>
                  )}
                </div>
              </div>

              {/* Sticky Footer */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>Available immediately across ITAM, EAM &amp; Asset Registration</span>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 font-medium cursor-pointer transition whitespace-nowrap"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer shadow-xs transition whitespace-nowrap disabled:opacity-50"
                  >
                    {saving ? 'Saving...' : editing ? 'Save Storeroom Changes' : 'Register Storeroom'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
