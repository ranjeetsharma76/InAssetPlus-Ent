/**
 * ITAM Software Asset Management (SAM) & License Reclamation Tab
 * Standardized with InAssetPageHeader, 3 Finance-style KPI cards, and InAssetDataGrid
 */
import React, { useMemo, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { exportToCsv } from '../../lib/exportService.ts';
import { Employee, User, Vendor } from '../../types/inasset.ts';
import {
  ItamHardwareRecord,
  ItamSoftwareLicense,
  ItamSoftwareAllocation,
} from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import { KeyRound, Plus, UserPlus, RotateCcw, X, Layers, CheckCircle2 } from 'lucide-react';

interface ItamSoftwareTabProps {
  selectedCompanyId: number | null;
  currentUser?: User | null;
  asOfDate?: string;
  licenses: ItamSoftwareLicense[];
  allocations: ItamSoftwareAllocation[];
  hardware: ItamHardwareRecord[];
  employees: Employee[];
  vendors: Vendor[];
  canMutate: boolean;
  onRefresh: () => void;
}

function formatINR(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Number(val) || 0);
}

export const ItamSoftwareTab: React.FC<ItamSoftwareTabProps> = ({
  selectedCompanyId,
  currentUser,
  asOfDate,
  licenses,
  allocations,
  hardware,
  employees,
  vendors,
  canMutate,
  onRefresh,
}) => {
  const [subTab, setSubTab] = useState<'pools' | 'allocations'>('pools');
  const [showNewLicense, setShowNewLicense] = useState(false);
  const [allocatingLicense, setAllocatingLicense] = useState<ItamSoftwareLicense | null>(null);
  const [allocEmpId, setAllocEmpId] = useState<string>(employees[0] ? String(employees[0].id) : '');
  const [allocHwId, setAllocHwId] = useState<string>('');
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [newLic, setNewLic] = useState({
    software_name: '',
    publisher: '',
    version: '',
    license_type: 'PER_SEAT',
    license_key: '',
    total_seats: 15,
    unit_cost: 24000,
    renewal_date: '2027-03-31',
    vendor_id: vendors[0] ? String(vendors[0].id) : '',
  });

  const activeAllocations = useMemo(
    () => allocations.filter((a) => a.status !== 'RECLAIMED'),
    [allocations]
  );

  const metrics = useMemo(() => {
    const totalSeats = licenses.reduce((s, l) => s + (Number(l.total_seats) || 0), 0);
    const allocatedSeats = licenses.reduce((s, l) => s + (Number(l.allocated_seats) || 0), 0);
    const annualSpend = licenses.reduce(
      (s, l) => s + (Number(l.total_seats) || 0) * (Number(l.unit_cost) || 0),
      0
    );
    const reclaimCandidates = activeAllocations.filter((a) => a.status === 'RECLAIM_CANDIDATE');
    const reclaimSavings = reclaimCandidates.reduce((s, a) => s + (Number(a.unit_cost) || 0), 0);
    const utilizationPct = totalSeats > 0 ? Math.round((allocatedSeats / totalSeats) * 100) : 0;
    return {
      totalSeats,
      allocatedSeats,
      annualSpend,
      reclaimCandidates,
      reclaimSavings,
      utilizationPct,
    };
  }, [licenses, activeAllocations]);

  const handleCreateLicense = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await fetchJson('/api/itam/software', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          company_id: selectedCompanyId ?? currentUser?.company_id ?? 1,
          ...newLic,
          vendor_id: newLic.vendor_id ? Number(newLic.vendor_id) : null,
        }),
      });
      setShowNewLicense(false);
      setNewLic({ ...newLic, software_name: '', publisher: '', license_key: '' });
      setBanner({ type: 'ok', text: 'Software license entitlement pool added.' });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Could not add software license' });
    }
  };

  const handleAllocateSeat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allocatingLicense || !allocEmpId) return;
    try {
      await fetchJson(`/api/itam/software/${allocatingLicense.id}/allocate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employee_id: Number(allocEmpId),
          hardware_asset_id: allocHwId ? Number(allocHwId) : null,
        }),
      });
      setAllocatingLicense(null);
      setBanner({ type: 'ok', text: `Seat allocated for ${allocatingLicense.software_name}.` });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Seat allocation failed' });
    }
  };

  const handleReclaim = async (alloc: ItamSoftwareAllocation) => {
    try {
      await fetchJson(`/api/itam/allocations/${alloc.id}/reclaim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: alloc.reclaim_reason || 'Idle license reclaimed by ITAM SAM',
        }),
      });
      setBanner({
        type: 'ok',
        text: `Reclaimed ${alloc.software_name} seat from ${alloc.employee_name} (${formatINR(alloc.unit_cost)} saved).`,
      });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'License reclamation failed' });
    }
  };

  const poolColumns = useMemo<ExtendedColumnDefinition<ItamSoftwareLicense>[]>(() => {
    const cols: ExtendedColumnDefinition<ItamSoftwareLicense>[] = [
      {
        id: 'software_name',
        label: 'Software & Publisher',
        minWidth: 230,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.software_name} ${row.publisher}`,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.software_name}</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {row.publisher}
              {row.version ? ` · ${row.version}` : ''}
            </div>
          </div>
        ),
      },
      {
        id: 'license_key',
        label: 'License Key & Type',
        minWidth: 190,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.license_key || ''} ${row.license_type}`,
        cell: (row) => (
          <div>
            <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
              {row.license_key || '—'}
            </div>
            <div className="text-[11px] text-slate-400">{row.license_type.replace('_', ' ')}</div>
          </div>
        ),
      },
      {
        id: 'seats',
        label: 'Seats Used / Total',
        minWidth: 140,
        align: 'right',
        sortable: true,
        accessor: (row) => row.allocated_seats,
        cell: (row) => (
          <span
            className={`font-mono tabular-nums font-bold ${
              row.allocated_seats > row.total_seats
                ? 'text-rose-600 dark:text-rose-400'
                : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {row.allocated_seats} / {row.total_seats}
          </span>
        ),
      },
      {
        id: 'annual_cost',
        label: 'Annual Spend',
        minWidth: 140,
        align: 'right',
        sortable: true,
        accessor: (row) => (Number(row.total_seats) || 0) * (Number(row.unit_cost) || 0),
        cell: (row) => (
          <div className="font-mono tabular-nums">
            <div className="font-bold text-slate-900 dark:text-slate-100">
              {formatINR(row.total_seats * row.unit_cost)}
            </div>
            <div className="text-[10px] text-slate-400">{formatINR(row.unit_cost)}/seat</div>
          </div>
        ),
      },
      {
        id: 'renewal_date',
        label: 'Renewal Date',
        minWidth: 130,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.renewal_date || 'Perpetual',
        cell: (row) => (
          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
            {row.renewal_date || 'Perpetual'}
          </span>
        ),
      },
      {
        id: 'compliance_status',
        label: 'Compliance',
        minWidth: 140,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Compliant', value: 'COMPLIANT' },
          { label: 'Expiring Soon', value: 'EXPIRING_SOON' },
          { label: 'Over Allocated', value: 'OVER_ALLOCATED' },
          { label: 'Expired', value: 'EXPIRED' },
        ],
        accessor: (row) => row.compliance_status,
        cell: (row) => (
          <span
            className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
              row.compliance_status === 'COMPLIANT'
                ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
                : row.compliance_status === 'EXPIRING_SOON'
                ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                : 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70'
            }`}
          >
            {row.compliance_status.replace('_', ' ')}
          </span>
        ),
      },
    ];

    if (canMutate) {
      cols.push({
        id: 'actions',
        label: 'Action',
        minWidth: 125,
        align: 'right',
        sortable: false,
        cell: (row) => (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setAllocatingLicense(row);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:border-blue-400 hover:bg-blue-50/60 dark:hover:bg-blue-950/40 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer whitespace-nowrap"
          >
            <UserPlus className="w-3 h-3 text-blue-600 dark:text-blue-400" />
            <span>Assign Seat</span>
          </button>
        ),
      });
    }
    return cols;
  }, [canMutate]);

  const allocationColumns = useMemo<ExtendedColumnDefinition<ItamSoftwareAllocation>[]>(() => {
    const cols: ExtendedColumnDefinition<ItamSoftwareAllocation>[] = [
      {
        id: 'software_name',
        label: 'Software Product',
        minWidth: 210,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.software_name,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.software_name}</div>
            <div className="text-[11px] font-mono text-slate-500">{formatINR(row.unit_cost)}/yr</div>
          </div>
        ),
      },
      {
        id: 'employee_name',
        label: 'Assigned Custodian',
        minWidth: 190,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.employee_name || ''} ${row.employee_number || ''}`,
        cell: (row) => (
          <div>
            <div className="font-medium text-slate-800 dark:text-slate-200">{row.employee_name}</div>
            {row.employee_number && (
              <div className="text-[11px] font-mono text-slate-400">{row.employee_number}</div>
            )}
          </div>
        ),
      },
      {
        id: 'hardware_asset_number',
        label: 'Linked Endpoint',
        minWidth: 150,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.hardware_asset_number || 'User-based',
        cell: (row) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {row.hardware_asset_number || 'User-based'}
          </span>
        ),
      },
      {
        id: 'last_used_at',
        label: 'Last Used',
        minWidth: 130,
        sortable: true,
        accessor: (row) => row.last_used_at || '',
        cell: (row) => (
          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
            {row.last_used_at || 'Unknown'}
          </span>
        ),
      },
      {
        id: 'status',
        label: 'Telemetry State',
        minWidth: 190,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Active Seat', value: 'ALLOCATED' },
          { label: 'Idle · Reclaim Candidate', value: 'RECLAIM_CANDIDATE' },
        ],
        accessor: (row) => row.status,
        cell: (row) => (
          <div>
            <span
              className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                row.status === 'RECLAIM_CANDIDATE'
                  ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                  : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
              }`}
            >
              {row.status === 'RECLAIM_CANDIDATE' ? 'Idle · Reclaim Candidate' : 'Active Seat'}
            </span>
            {row.reclaim_reason && (
              <div className="text-[10px] text-slate-400 mt-0.5">{row.reclaim_reason}</div>
            )}
          </div>
        ),
      },
    ];

    if (canMutate) {
      cols.push({
        id: 'reclaim',
        label: 'Reclamation',
        minWidth: 140,
        align: 'right',
        sortable: false,
        cell: (row) => (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleReclaim(row);
            }}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
              row.status === 'RECLAIM_CANDIDATE'
                ? 'bg-amber-600 hover:bg-amber-700 text-white'
                : 'border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reclaim License</span>
          </button>
        ),
      });
    }
    return cols;
  }, [canMutate]);

  const handleExportPools = () => {
    exportToCsv({
      filename: `InAsset_ITAM_Software_Pools_${asOfDate || 'export'}.csv`,
      data: licenses,
      columns: [
        { header: 'Software', accessor: (r) => r.software_name },
        { header: 'Publisher', accessor: (r) => r.publisher },
        { header: 'Version', accessor: (r) => r.version || '' },
        { header: 'License Type', accessor: (r) => r.license_type },
        { header: 'License Key', accessor: (r) => r.license_key || '' },
        { header: 'Allocated Seats', accessor: (r) => r.allocated_seats },
        { header: 'Total Seats', accessor: (r) => r.total_seats },
        { header: 'Unit Cost (INR)', accessor: (r) => r.unit_cost },
        { header: 'Annual Spend (INR)', accessor: (r) => r.total_seats * r.unit_cost },
        { header: 'Renewal Date', accessor: (r) => r.renewal_date || 'Perpetual' },
        { header: 'Compliance', accessor: (r) => r.compliance_status },
      ],
    });
  };

  const handleExportAllocations = () => {
    exportToCsv({
      filename: `InAsset_ITAM_Seat_Allocations_${asOfDate || 'export'}.csv`,
      data: activeAllocations,
      columns: [
        { header: 'Software', accessor: (r) => r.software_name },
        { header: 'Employee', accessor: (r) => r.employee_name || '' },
        { header: 'Employee ID', accessor: (r) => r.employee_number || '' },
        { header: 'Linked Endpoint', accessor: (r) => r.hardware_asset_number || 'User-based' },
        { header: 'Last Used', accessor: (r) => r.last_used_at || '' },
        { header: 'State', accessor: (r) => r.status },
        { header: 'Annual Cost (INR)', accessor: (r) => r.unit_cost },
      ],
    });
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Software Asset Management (SAM)"
        badge={{ label: 'ITAM · SAM', tone: 'blue' }}
        description="Track software entitlements, masked license keys, seat true-up posture, renewal dates, and 1-click idle license reclamation."
        asOfDate={asOfDate}
        actions={
          canMutate ? (
            <button
              type="button"
              onClick={() => setShowNewLicense(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition cursor-pointer shadow-xs whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Software Pool</span>
            </button>
          ) : undefined
        }
        tabs={[
          { id: 'pools', label: 'License Pools', icon: Layers, count: licenses.length },
          {
            id: 'allocations',
            label: 'Seat Allocations & Reclamation',
            icon: KeyRound,
            count: activeAllocations.length,
          },
        ]}
        activeTab={subTab}
        onTabChange={(id) => setSubTab(id as 'pools' | 'allocations')}
      />

      {/* 3 Finance-style KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Annual Software Spend
          </span>
          <div className="text-3xl font-extrabold text-slate-900 dark:text-slate-100 font-mono">
            {formatINR(metrics.annualSpend)}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{licenses.length} Active Pools</span>
            <span>SAM Entitlement Ledger</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Seat Allocation & Utilization
          </span>
          <div className="text-3xl font-extrabold text-blue-600 dark:text-blue-400 font-mono">
            {metrics.allocatedSeats} / {metrics.totalSeats}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{metrics.utilizationPct}% Utilized</span>
            <span>{Math.max(0, metrics.totalSeats - metrics.allocatedSeats)} Available</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Reclaimable Annual Savings
          </span>
          <div className="text-3xl font-extrabold text-emerald-600 dark:text-emerald-400 font-mono">
            {formatINR(metrics.reclaimSavings)}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{metrics.reclaimCandidates.length} Idle Seat(s)</span>
            <button
              type="button"
              onClick={() => setSubTab('allocations')}
              className="font-sans font-semibold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              View Queue →
            </button>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`px-4 py-2.5 rounded-lg border text-xs flex items-center justify-between ${
            banner.type === 'ok'
              ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
              : 'border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Add Software License Pool Modal — AssetFormModal UX */}
      {showNewLicense && canMutate && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4"
          onClick={() => setShowNewLicense(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl max-w-3xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800/70 flex items-center justify-center text-blue-600 dark:text-blue-400">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Register Software License Pool (SAM)
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Add a SaaS or software entitlement pool for seat tracking, compliance & reclamation
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowNewLicense(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={handleCreateLicense}
              className="flex flex-col flex-1 overflow-hidden text-xs"
            >
              <div className="overflow-y-auto p-5 space-y-5">
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-3">
                    Software Identity & Licensing Model
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Software Name <span className="text-rose-500">*</span>
                      </label>
                      <input
                        required
                        value={newLic.software_name}
                        onChange={(e) => setNewLic({ ...newLic, software_name: e.target.value })}
                        placeholder="e.g., SolidWorks Professional"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Publisher <span className="text-rose-500">*</span>
                      </label>
                      <input
                        required
                        value={newLic.publisher}
                        onChange={(e) => setNewLic({ ...newLic, publisher: e.target.value })}
                        placeholder="e.g., Dassault Systèmes"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Version / Edition
                      </label>
                      <input
                        value={newLic.version}
                        onChange={(e) => setNewLic({ ...newLic, version: e.target.value })}
                        placeholder="e.g., 2026 Enterprise / E3"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        License Type <span className="text-rose-500">*</span>
                      </label>
                      <select
                        value={newLic.license_type}
                        onChange={(e) => setNewLic({ ...newLic, license_type: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      >
                        <option value="PER_SEAT">Per Seat (Named User)</option>
                        <option value="SUBSCRIPTION">SaaS Subscription</option>
                        <option value="CONCURRENT">Concurrent / Floating</option>
                        <option value="SITE">Site / Enterprise Agreement</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        License Key (Masked)
                      </label>
                      <input
                        value={newLic.license_key}
                        onChange={(e) => setNewLic({ ...newLic, license_key: e.target.value })}
                        placeholder="SWPRO-2026-****-8821"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Reseller / Vendor
                      </label>
                      <select
                        value={newLic.vendor_id}
                        onChange={(e) => setNewLic({ ...newLic, vendor_id: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      >
                        <option value="">-- Direct Publisher --</option>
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
                    Seats, Commercial Cost & Renewal
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Total Entitlement Seats <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="number"
                        min={1}
                        required
                        value={newLic.total_seats}
                        onChange={(e) => setNewLic({ ...newLic, total_seats: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Annual Seat Cost (INR) <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="number"
                        min={0}
                        required
                        value={newLic.unit_cost}
                        onChange={(e) => setNewLic({ ...newLic, unit_cost: Number(e.target.value) })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Renewal Date
                      </label>
                      <input
                        type="date"
                        value={newLic.renewal_date}
                        onChange={(e) => setNewLic({ ...newLic, renewal_date: e.target.value })}
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                      />
                    </div>
                  </div>
                  <div className="mt-3 px-3.5 py-2.5 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/70 dark:border-blue-900/50 flex items-center justify-between text-[11px]">
                    <span className="text-blue-800 dark:text-blue-200 font-medium">
                      Estimated Annual Pool Commitment (feeds ITAM OpEx Budget Forecast)
                    </span>
                    <span className="font-mono font-bold text-blue-700 dark:text-blue-300">
                      {formatINR((Number(newLic.total_seats) || 0) * (Number(newLic.unit_cost) || 0))} / yr
                    </span>
                  </div>
                </div>
              </div>

              {/* Sticky Footer */}
              <div className="flex items-center justify-between gap-3 px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 shrink-0">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Fields marked <span className="text-rose-500">*</span> are required
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowNewLicense(false)}
                    className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded-lg shadow-xs cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Save Software Pool</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Standardized InAssetDataGrid */}
      {subTab === 'pools' ? (
        <InAssetDataGrid
          moduleKey="itam_sam_pools"
          data={licenses}
          columns={poolColumns}
          keyField="id"
          userId={currentUser?.id}
          defaultSortField="annual_cost"
          defaultSortDirection="desc"
          onExportCsv={handleExportPools}
          searchPlaceholder="Search software pools, publishers, or license keys..."
          emptyMessage="No software license pools configured yet."
        />
      ) : (
        <InAssetDataGrid
          moduleKey="itam_sam_allocations"
          data={activeAllocations}
          columns={allocationColumns}
          keyField="id"
          userId={currentUser?.id}
          defaultSortField="status"
          defaultSortDirection="desc"
          onExportCsv={handleExportAllocations}
          searchPlaceholder="Search assigned employees, software, or linked endpoints..."
          emptyMessage="No active seat allocations found."
        />
      )}

      {/* Allocate Seat Modal — AssetFormModal UX */}
      {allocatingLicense && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
          onClick={() => setAllocatingLicense(null)}
        >
          <div
            className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between shrink-0 bg-white dark:bg-slate-900">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800/70 flex items-center justify-center text-blue-600 dark:text-blue-400">
                  <UserPlus className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Assign Software Seat
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {allocatingLicense.software_name} ({allocatingLicense.allocated_seats}/{allocatingLicense.total_seats} seats used)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAllocatingLicense(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleAllocateSeat} className="flex flex-col flex-1 overflow-hidden text-xs">
              <div className="overflow-y-auto p-5 space-y-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Employee Custodian <span className="text-rose-500">*</span>
                  </label>
                  <select
                    required
                    value={allocEmpId}
                    onChange={(e) => setAllocEmpId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                  >
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.display_name} ({emp.employee_number})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Linked Endpoint (Optional)
                  </label>
                  <select
                    value={allocHwId}
                    onChange={(e) => setAllocHwId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 outline-none"
                  >
                    <option value="">User-level subscription</option>
                    {hardware.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.asset_number} — {h.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50 dark:bg-slate-800/60 shrink-0">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Cost: {formatINR(allocatingLicense.unit_cost)}/yr
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAllocatingLicense(null)}
                    className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white rounded-lg shadow-xs cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Assign Seat</span>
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
