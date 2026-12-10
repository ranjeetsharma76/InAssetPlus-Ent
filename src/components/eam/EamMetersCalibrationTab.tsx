/**
 * EAM PM Schedules, Meter Readings & Safety Compliance Tab
 * Standardized with InAssetPageHeader, 3 Finance-style KPI cards, and InAssetDataGrid
 */
import React, { useMemo, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { exportToCsv } from '../../lib/exportService.ts';
import { User } from '../../types/inasset.ts';
import { EamAssetRecord, EamMeterReading } from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import { Gauge, ShieldCheck, Plus, X, CalendarClock, CheckCircle2 } from 'lucide-react';

interface EamMetersCalibrationTabProps {
  assets: EamAssetRecord[];
  readings: EamMeterReading[];
  currentUser?: User | null;
  asOfDate?: string;
  canMutate: boolean;
  onRefresh: () => void;
}

export const EamMetersCalibrationTab: React.FC<EamMetersCalibrationTabProps> = ({
  assets,
  readings,
  currentUser,
  asOfDate,
  canMutate,
  onRefresh,
}) => {
  const today = new Date().toISOString().split('T')[0];
  const meteredAssets = useMemo(() => assets.filter((a) => a.meter_type !== 'NONE'), [assets]);
  const [subTab, setSubTab] = useState<'schedule' | 'readings'>('schedule');
  const [showMeterForm, setShowMeterForm] = useState(false);
  const [assetId, setAssetId] = useState<string>(meteredAssets[0] ? String(meteredAssets[0].id) : '');
  const [readingVal, setReadingVal] = useState<string>('');
  const [notes, setNotes] = useState('');
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const metrics = useMemo(() => {
    const active = assets.filter((a) => a.status !== 'DISPOSED');
    const certified = active.filter((a) => a.safety_compliance_status === 'CERTIFIED').length;
    const dueSoon = active.filter((a) => a.safety_compliance_status === 'DUE_SOON').length;
    const overdueSafety = active.filter((a) => a.safety_compliance_status === 'OVERDUE').length;
    const safetyPct = active.length > 0 ? Math.round((certified / active.length) * 100) : 100;
    const pmScheduled = active.filter((a) => a.next_pm_due_date);
    const pmOverdue = pmScheduled.filter((a) => (a.next_pm_due_date || '') <= today).length;
    return {
      totalActive: active.length,
      certified,
      dueSoon,
      overdueSafety,
      safetyPct,
      pmScheduledCount: pmScheduled.length,
      pmOverdue,
    };
  }, [assets, today]);

  const handleLogMeter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assetId || !readingVal) return;
    try {
      await fetchJson('/api/eam/meters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          asset_id: Number(assetId),
          reading_value: Number(readingVal),
          notes,
        }),
      });
      setReadingVal('');
      setNotes('');
      setShowMeterForm(false);
      setBanner({ type: 'ok', text: 'Meter reading logged and current asset telemetry updated.' });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to record meter reading' });
    }
  };

  const handleLogPmDone = async (asset: EamAssetRecord) => {
    try {
      const intervalDays = Number(asset.pm_frequency_days) || 90;
      const next = new Date();
      next.setDate(next.getDate() + intervalDays);
      const nextIso = next.toISOString().split('T')[0];
      await fetchJson(`/api/eam/assets/${asset.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          last_pm_date: today,
          next_pm_due_date: nextIso,
        }),
      });
      setBanner({
        type: 'ok',
        text: `Logged Preventive Maintenance for ${asset.asset_number}. Next PM due on ${nextIso}.`,
      });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to update PM schedule' });
    }
  };

  const handleMarkCertified = async (asset: EamAssetRecord) => {
    try {
      const next = new Date();
      next.setDate(next.getDate() + 180);
      const nextIso = next.toISOString().split('T')[0];
      await fetchJson(`/api/eam/assets/${asset.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          last_calibration_date: today,
          next_calibration_due_date: nextIso,
          safety_inspection_due_date: nextIso,
          safety_compliance_status: 'CERTIFIED',
        }),
      });
      setBanner({
        type: 'ok',
        text: `Updated calibration & safety certification for ${asset.asset_number} through ${nextIso}.`,
      });
      onRefresh();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to update certification' });
    }
  };

  const scheduleColumns = useMemo<ExtendedColumnDefinition<EamAssetRecord>[]>(() => {
    const cols: ExtendedColumnDefinition<EamAssetRecord>[] = [
      {
        id: 'asset_name',
        label: 'Equipment / Facility',
        minWidth: 230,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.asset_number} ${row.name}`,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.name}</div>
            <div className="text-[11px] font-mono text-slate-500">
              {row.asset_number} · {row.eam_class.replace('_', ' ')}
            </div>
          </div>
        ),
      },
      {
        id: 'eam_class',
        label: 'EAM Class',
        minWidth: 130,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Machinery', value: 'MACHINERY' },
          { label: 'HVAC', value: 'HVAC' },
          { label: 'Vehicle', value: 'VEHICLE' },
          { label: 'Utility', value: 'UTILITY' },
          { label: 'Safety Equipment', value: 'SAFETY_EQUIPMENT' },
          { label: 'Building', value: 'BUILDING' },
          { label: 'Floor', value: 'FLOOR' },
        ],
        accessor: (row) => row.eam_class,
        cell: (row) => (
          <span className="text-slate-700 dark:text-slate-300 font-medium">
            {row.eam_class.replace('_', ' ')}
          </span>
        ),
      },
      {
        id: 'meter',
        label: 'Current Meter',
        minWidth: 145,
        align: 'right',
        sortable: true,
        accessor: (row) => Number(row.current_meter_reading) || 0,
        cell: (row) => (
          <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
            {row.meter_type === 'NONE'
              ? '—'
              : `${Number(row.current_meter_reading).toLocaleString('en-IN')} ${row.meter_unit}`}
          </span>
        ),
      },
      {
        id: 'next_pm_due_date',
        label: 'Next PM Due',
        minWidth: 145,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.next_pm_due_date || '',
        cell: (row) => {
          const isOverdue = Boolean(row.next_pm_due_date && row.next_pm_due_date <= today);
          return (
            <div className="font-mono tabular-nums">
              <div
                className={
                  isOverdue
                    ? 'font-bold text-rose-600 dark:text-rose-400'
                    : 'text-slate-700 dark:text-slate-300'
                }
              >
                {row.next_pm_due_date || '—'}
              </div>
              {row.last_pm_date && (
                <div className="text-[10px] text-slate-400">Last: {row.last_pm_date}</div>
              )}
            </div>
          );
        },
      },
      {
        id: 'next_calibration_due_date',
        label: 'Calibration Due',
        minWidth: 135,
        sortable: true,
        accessor: (row) => row.next_calibration_due_date || '',
        cell: (row) => (
          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
            {row.next_calibration_due_date || '—'}
          </span>
        ),
      },
      {
        id: 'safety_compliance_status',
        label: 'Safety Posture',
        minWidth: 155,
        sortable: true,
        filterType: 'select',
        filterOptions: [
          { label: 'Certified', value: 'CERTIFIED' },
          { label: 'Due Soon', value: 'DUE_SOON' },
          { label: 'Overdue', value: 'OVERDUE' },
        ],
        accessor: (row) => row.safety_compliance_status,
        cell: (row) => (
          <div>
            <span
              className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                row.safety_compliance_status === 'CERTIFIED'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
                  : row.safety_compliance_status === 'DUE_SOON'
                  ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70'
                  : 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70'
              }`}
            >
              {row.safety_compliance_status.replace('_', ' ')}
            </span>
            <div className="text-[10px] font-mono text-slate-400 mt-0.5">
              {row.safety_inspection_due_date || '—'}
            </div>
          </div>
        ),
      },
    ];

    if (canMutate) {
      cols.push({
        id: 'actions',
        label: 'Compliance Actions',
        minWidth: 205,
        align: 'right',
        sortable: false,
        cell: (row) => (
          <div className="inline-flex items-center gap-1.5">
            {row.pm_frequency_days ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleLogPmDone(row);
                }}
                className="px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:border-amber-400 text-slate-700 dark:text-slate-200 text-[11px] font-semibold cursor-pointer whitespace-nowrap"
              >
                Log PM Done
              </button>
            ) : null}
            {row.safety_compliance_status !== 'CERTIFIED' && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleMarkCertified(row);
                }}
                className="px-2.5 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold cursor-pointer whitespace-nowrap"
              >
                Recertify (+180d)
              </button>
            )}
          </div>
        ),
      });
    }
    return cols;
  }, [canMutate, today]);

  const readingColumns = useMemo<ExtendedColumnDefinition<EamMeterReading>[]>(
    () => [
      {
        id: 'recorded_at',
        label: 'Timestamp',
        minWidth: 165,
        sortable: true,
        filterType: 'text',
        accessor: (row) => row.recorded_at,
        cell: (row) => (
          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
            {row.recorded_at.slice(0, 16).replace('T', ' ')}
          </span>
        ),
      },
      {
        id: 'asset_name',
        label: 'Equipment / Vehicle',
        minWidth: 240,
        sortable: true,
        filterType: 'text',
        accessor: (row) => `${row.asset_number} ${row.asset_name}`,
        cell: (row) => (
          <div>
            <div className="font-semibold text-slate-900 dark:text-slate-100">{row.asset_name}</div>
            <div className="text-[11px] font-mono text-slate-500">{row.asset_number}</div>
          </div>
        ),
      },
      {
        id: 'reading_value',
        label: 'Recorded Reading',
        minWidth: 160,
        align: 'right',
        sortable: true,
        accessor: (row) => Number(row.reading_value) || 0,
        cell: (row) => (
          <span className="font-mono tabular-nums font-bold text-slate-900 dark:text-slate-100">
            {Number(row.reading_value).toLocaleString('en-IN')} {row.meter_unit}
          </span>
        ),
      },
      {
        id: 'notes',
        label: 'Telemetry Notes',
        minWidth: 240,
        sortable: false,
        filterType: 'text',
        accessor: (row) => row.notes || '',
        cell: (row) => <span className="text-slate-600 dark:text-slate-400">{row.notes || '—'}</span>,
      },
    ],
    []
  );

  const handleExportSchedule = () => {
    exportToCsv({
      filename: `InAsset_EAM_PM_Safety_Matrix_${asOfDate || 'export'}.csv`,
      data: assets,
      columns: [
        { header: 'Asset Number', accessor: (r) => r.asset_number },
        { header: 'Name', accessor: (r) => r.name },
        { header: 'EAM Class', accessor: (r) => r.eam_class },
        {
          header: 'Current Meter',
          accessor: (r) =>
            r.meter_type === 'NONE' ? '' : `${r.current_meter_reading} ${r.meter_unit}`,
        },
        { header: 'Last PM', accessor: (r) => r.last_pm_date || '' },
        { header: 'Next PM Due', accessor: (r) => r.next_pm_due_date || '' },
        { header: 'Calibration Due', accessor: (r) => r.next_calibration_due_date || '' },
        { header: 'Safety Status', accessor: (r) => r.safety_compliance_status },
        { header: 'Safety Inspection Due', accessor: (r) => r.safety_inspection_due_date || '' },
      ],
    });
  };

  const handleExportReadings = () => {
    exportToCsv({
      filename: `InAsset_EAM_Meter_Log_${asOfDate || 'export'}.csv`,
      data: readings,
      columns: [
        { header: 'Timestamp', accessor: (r) => r.recorded_at },
        { header: 'Asset Number', accessor: (r) => r.asset_number },
        { header: 'Asset Name', accessor: (r) => r.asset_name },
        { header: 'Reading', accessor: (r) => r.reading_value },
        { header: 'Unit', accessor: (r) => r.meter_unit },
        { header: 'Notes', accessor: (r) => r.notes || '' },
      ],
    });
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="PM Schedules, Meters & Safety Compliance"
        badge={{ label: 'EAM · Compliance', tone: 'amber' }}
        description="Track recurring preventive maintenance intervals, runtime/odometer meters, and ISO calibration / statutory safety inspection dates."
        asOfDate={asOfDate}
        actions={
          canMutate && meteredAssets.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowMeterForm(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold transition cursor-pointer shadow-xs whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Log Meter Reading</span>
            </button>
          ) : undefined
        }
        tabs={[
          {
            id: 'schedule',
            label: 'PM & Safety Schedule',
            icon: ShieldCheck,
            count: assets.length,
          },
          {
            id: 'readings',
            label: 'Meter Reading Log',
            icon: Gauge,
            count: readings.length,
          },
        ]}
        activeTab={subTab}
        onTabChange={(id) => setSubTab(id as 'schedule' | 'readings')}
      />

      {/* 3 Finance-style KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Safety & Calibration Compliance
          </span>
          <div
            className={`text-3xl font-extrabold font-mono ${
              metrics.safetyPct >= 85
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-amber-600 dark:text-amber-400'
            }`}
          >
            {metrics.safetyPct}%
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>
              {metrics.certified}/{metrics.totalActive} Certified
            </span>
            <span>
              {metrics.dueSoon} Due Soon · {metrics.overdueSafety} Overdue
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Preventive Maintenance Backlog
          </span>
          <div
            className={`text-3xl font-extrabold font-mono ${
              metrics.pmOverdue > 0
                ? 'text-rose-600 dark:text-rose-400'
                : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {metrics.pmOverdue}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{metrics.pmScheduledCount} On PM Cycles</span>
            <span className="inline-flex items-center gap-1 font-sans">
              <CalendarClock className="w-3.5 h-3.5 text-amber-500" />
              Recurring Schedule
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 block mb-1">
            Metered Fleet & Telemetry
          </span>
          <div className="text-3xl font-extrabold text-amber-600 dark:text-amber-400 font-mono">
            {meteredAssets.length}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>{readings.length} Historical Logs</span>
            <span>Hours / Odometer / Cycles</span>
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

      {/* Log Meter Reading Modal — AssetFormModal UX */}
      {showMeterForm && canMutate && meteredAssets.length > 0 && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4"
          onClick={() => setShowMeterForm(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl max-w-2xl w-full shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-slate-200 dark:border-slate-800"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0 bg-white dark:bg-slate-900">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800/70 flex items-center justify-center text-amber-600 dark:text-amber-400">
                  <Gauge className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                    Log Equipment Meter Reading
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Record runtime hours, odometer mileage, or cycle count to update live equipment telemetry
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowMeterForm(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={handleLogMeter}
              className="flex flex-col flex-1 overflow-hidden text-xs"
            >
              <div className="overflow-y-auto p-5 space-y-4">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Metered Equipment / Vehicle <span className="text-rose-500">*</span>
                  </label>
                  <select
                    required
                    value={assetId}
                    onChange={(e) => setAssetId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                  >
                    {meteredAssets.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.asset_number} — {a.name} (Current: {a.current_meter_reading} {a.meter_unit})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      New Reading Value <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="number"
                      step="any"
                      min={0}
                      required
                      value={readingVal}
                      onChange={(e) => setReadingVal(e.target.value)}
                      placeholder="e.g., 15050"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Inspection / Telemetry Notes
                    </label>
                    <input
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="e.g., Shift inspection check"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-amber-500/30 focus:border-amber-500 outline-none"
                    />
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
                    onClick={() => setShowMeterForm(false)}
                    className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-700 text-white shadow-xs cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Save Reading</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Standardized InAssetDataGrid */}
      {subTab === 'schedule' ? (
        <InAssetDataGrid
          moduleKey="eam_pm_safety_matrix"
          data={assets}
          columns={scheduleColumns}
          keyField="id"
          userId={currentUser?.id}
          defaultSortField="next_pm_due_date"
          defaultSortDirection="asc"
          onExportCsv={handleExportSchedule}
          searchPlaceholder="Search equipment, EAM class, or safety compliance..."
          emptyMessage="No physical EAM assets scheduled."
        />
      ) : (
        <InAssetDataGrid
          moduleKey="eam_meter_readings"
          data={readings}
          columns={readingColumns}
          keyField="id"
          userId={currentUser?.id}
          defaultSortField="recorded_at"
          defaultSortDirection="desc"
          onExportCsv={handleExportReadings}
          searchPlaceholder="Search meter logs by equipment or notes..."
          emptyMessage="No meter telemetry readings logged yet."
        />
      )}
    </div>
  );
};
