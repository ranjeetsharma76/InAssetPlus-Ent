import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  Eye,
  Package,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Wrench,
} from 'lucide-react';
import { fetchJson, fetchListPage } from '../../lib/api.ts';

const WORK_ORDER_PAGE_SIZE = 25;
import { EamAssetRecord, EamSparePart } from '../../types/itamEam.ts';
import { InAssetPageHeader } from '../layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../grid/InAssetDataGrid.tsx';
import {
  EnterpriseButton,
  EnterpriseDialog,
  EnterpriseStatusIndicator,
} from '../ui/EnterprisePrimitives.tsx';

interface EamMaintenanceWorkbenchTabProps {
  selectedCompanyId: number | null;
  eamAssets: EamAssetRecord[];
  spareParts: EamSparePart[];
  canMutate: boolean;
  onRefreshParent: () => void;
}

type SubView = 'work-orders' | 'pm-schedules' | 'movements' | 'rma-recalls';

function formatCurrency(val: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  }).format(Number(val) || 0);
}

export const EamMaintenanceWorkbenchTab: React.FC<EamMaintenanceWorkbenchTabProps> = ({
  selectedCompanyId,
  eamAssets,
  spareParts,
  canMutate,
  onRefreshParent,
}) => {
  const [subView, setSubView] = useState<SubView>('work-orders');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const [metrics, setMetrics] = useState<any>(null);
  const [workOrders, setWorkOrders] = useState<any[]>([]);
  const [woPage, setWoPage] = useState(1);
  const [woTotal, setWoTotal] = useState(0);
  const [pmSchedules, setPmSchedules] = useState<any[]>([]);
  const [movements, setMovements] = useState<any[]>([]);
  const [rmaRecalls, setRmaRecalls] = useState<any[]>([]);

  // New Work Order form
  const [woAssetId, setWoAssetId] = useState('');
  const [woType, setWoType] = useState('PREVENTIVE');
  const [woPriority, setWoPriority] = useState('MEDIUM');
  const [woScheduledDate, setWoScheduledDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [woSummary, setWoSummary] = useState('');

  // Active WO tasks drawer & record inspection dialog
  const [expandedWoId, setExpandedWoId] = useState<number | null>(null);
  const [inspectedWo, setInspectedWo] = useState<any | null>(null);
  const [woTasks, setWoTasks] = useState<any[]>([]);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [issuePartId, setIssuePartId] = useState('');
  const [issuePartQty, setIssuePartQty] = useState('1');

  // New PM Schedule form
  const [pmAssetId, setPmAssetId] = useState('');
  const [pmTitle, setPmTitle] = useState('');
  const [pmWoType, setPmWoType] = useState('PREVENTIVE');
  const [pmTriggerType, setPmTriggerType] = useState('TIME_BASED');
  const [pmFreqDays, setPmFreqDays] = useState('90');
  const [pmMeterInterval, setPmMeterInterval] = useState('500');
  const [pmChecklistText, setPmChecklistText] = useState('Inspect seals, Check lubrication, Verify safety interlocks');

  // Recall Campaign form
  const [recallRef, setRecallRef] = useState('');
  const [recallMfr, setRecallMfr] = useState('');
  const [recallModel, setRecallModel] = useState('');
  const [recallIssue, setRecallIssue] = useState('');

  const loadAll = useCallback(async () => {
    if (!selectedCompanyId) return;
    setLoading(true);
    setError(null);
    try {
      const qs = `?company_id=${selectedCompanyId}`;
      const [mRes, woRes, pmRes, movRes, rmaRes] = await Promise.all([
        fetchJson<any>(`/api/eam/reliability-metrics${qs}`).catch(() => null),
        fetchListPage<any>(`/api/eam/work-orders${qs}`, woPage, WORK_ORDER_PAGE_SIZE).catch(() => null),
        fetchJson<any[]>(`/api/eam/pm-schedules${qs}`).catch(() => []),
        fetchJson<any[]>(`/api/eam/spare-parts/movements${qs}`).catch(() => []),
        fetchJson<any[]>(`/api/eam/rma-recalls${qs}`).catch(() => []),
      ]);
      setMetrics(mRes);
      setWorkOrders(woRes ? woRes.rows : []);
      setWoTotal(woRes ? woRes.total : 0);
      // A page emptied by a status change or filter: step back to the last page that has rows
      if (woRes && woRes.rows.length === 0 && woPage > 1 && woRes.total > 0) {
        setWoPage(Math.max(1, Math.ceil(woRes.total / WORK_ORDER_PAGE_SIZE)));
      }
      setPmSchedules(Array.isArray(pmRes) ? pmRes : []);
      setMovements(Array.isArray(movRes) ? movRes : []);
      setRmaRecalls(Array.isArray(rmaRes) ? rmaRes : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load EAM maintenance operations');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, woPage]);

  useEffect(() => {
    setWoPage(1);
  }, [selectedCompanyId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const loadTasksForWo = async (woId: number) => {
    if (expandedWoId === woId) {
      setExpandedWoId(null);
      return;
    }
    setExpandedWoId(woId);
    try {
      const tasks = await fetchJson<any[]>(`/api/eam/work-orders/${woId}/tasks`);
      setWoTasks(Array.isArray(tasks) ? tasks : []);
    } catch {
      setWoTasks([]);
    }
  };

  const handleCreateWo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !woAssetId || !woSummary.trim()) return;
    setError(null);
    setBanner(null);
    try {
      await fetchJson('/api/eam/work-orders', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          asset_id: Number(woAssetId),
          wo_type: woType,
          priority: woPriority,
          scheduled_date: woScheduledDate,
          summary: woSummary.trim(),
        }),
      });
      setWoSummary('');
      setBanner('Maintenance work order created.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to create work order');
    }
  };

  const handleTransitionWo = async (woId: number, status: string) => {
    setError(null);
    setBanner(null);
    try {
      await fetchJson(`/api/eam/work-orders/${woId}`, {
        method: 'PUT',
        body: JSON.stringify({
          status,
          actual_hours: status === 'COMPLETED' ? 2 : undefined,
          downtime_hours: status === 'COMPLETED' ? 1 : undefined,
          completion_notes:
            status === 'COMPLETED' ? 'Completed via EAM Maintenance Workbench' : undefined,
        }),
      });
      setBanner(`Work order transitioned to ${status}.`);
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to transition work order');
    }
  };

  const handleAddTask = async (woId: number) => {
    if (!newTaskTitle.trim()) return;
    setError(null);
    try {
      await fetchJson(`/api/eam/work-orders/${woId}/tasks`, {
        method: 'POST',
        body: JSON.stringify({ task_title: newTaskTitle.trim() }),
      });
      setNewTaskTitle('');
      const tasks = await fetchJson<any[]>(`/api/eam/work-orders/${woId}/tasks`);
      setWoTasks(Array.isArray(tasks) ? tasks : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to add checklist task');
    }
  };

  const handleToggleTask = async (woId: number, taskId: number, currentDone: boolean) => {
    setError(null);
    try {
      await fetchJson(`/api/eam/work-orders/${woId}/tasks/${taskId}`, {
        method: 'PUT',
        body: JSON.stringify({ is_completed: !currentDone }),
      });
      const tasks = await fetchJson<any[]>(`/api/eam/work-orders/${woId}/tasks`);
      setWoTasks(Array.isArray(tasks) ? tasks : []);
    } catch (err: any) {
      setError(err?.message || 'Failed to update checklist task');
    }
  };

  const handleIssuePart = async (woId: number) => {
    if (!issuePartId) return;
    setError(null);
    setBanner(null);
    try {
      await fetchJson(`/api/eam/work-orders/${woId}/consume-part`, {
        method: 'POST',
        body: JSON.stringify({
          spare_part_id: Number(issuePartId),
          quantity_used: Math.max(1, Number(issuePartQty) || 1),
        }),
      });
      setBanner('Spare part issued to work order and stock ledger updated.');
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to issue spare part');
    }
  };

  const handleReturnPart = async (woId: number, sparePartId: number) => {
    setError(null);
    setBanner(null);
    try {
      await fetchJson(`/api/eam/work-orders/${woId}/return-part`, {
        method: 'POST',
        body: JSON.stringify({
          spare_part_id: sparePartId,
          quantity: 1,
          reason: 'Unused spare returned to storeroom',
        }),
      });
      setBanner('Spare part returned to storeroom inventory.');
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to return spare part');
    }
  };

  const handleCreatePmSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !pmAssetId || !pmTitle.trim()) return;
    setError(null);
    setBanner(null);
    try {
      const checklist = pmChecklistText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await fetchJson('/api/eam/pm-schedules', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          asset_id: Number(pmAssetId),
          title: pmTitle.trim(),
          wo_type: pmWoType,
          trigger_type: pmTriggerType,
          frequency_days: pmTriggerType !== 'METER_BASED' ? Number(pmFreqDays) || 90 : null,
          meter_interval: pmTriggerType !== 'TIME_BASED' ? Number(pmMeterInterval) || 500 : null,
          checklist,
        }),
      });
      setPmTitle('');
      setBanner('Preventive maintenance schedule plan created.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to create PM schedule');
    }
  };

  const handleGenerateDuePm = async () => {
    if (!selectedCompanyId) return;
    setError(null);
    setBanner(null);
    try {
      const res = await fetchJson<any>('/api/eam/pm-schedules/generate-due', {
        method: 'POST',
        body: JSON.stringify({ company_id: selectedCompanyId }),
      });
      setBanner(
        `Evaluated ${res.evaluated_schedules} PM schedule(s): generated ${res.generated_count} work order(s), suppressed ${res.suppressed_duplicate_count} duplicate(s).`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to generate due PM work orders');
    }
  };

  const handleInitiateRecallCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCompanyId || !recallRef.trim() || !recallMfr.trim() || !recallIssue.trim()) return;
    setError(null);
    setBanner(null);
    try {
      const res = await fetchJson<any>('/api/eam/rma-recalls/campaign', {
        method: 'POST',
        body: JSON.stringify({
          company_id: selectedCompanyId,
          recall_reference: recallRef.trim(),
          manufacturer: recallMfr.trim(),
          model: recallModel.trim() || undefined,
          issue_summary: recallIssue.trim(),
        }),
      });
      setRecallRef('');
      setRecallIssue('');
      setBanner(
        `Recall campaign processed: matched ${res.matched_assets_count} asset(s), created ${res.created_count} recall record(s).`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to initiate recall campaign');
    }
  };

  const handleUpdateRmaStatus = async (id: number, status: string) => {
    setError(null);
    try {
      await fetchJson(`/api/eam/rma-recalls/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ status }),
      });
      await loadAll();
      onRefreshParent();
    } catch (err: any) {
      setError(err?.message || 'Failed to update RMA/recall status');
    }
  };

  return (
    <div className="space-y-5">
      <InAssetPageHeader
        title="Maintenance Operations, PM Plans & Reliability"
        description="Preventive & meter-triggered maintenance plans, work order lifecycle & checklists, spare-parts stock ledger, reliability KPIs (MTBF/MTTR), and vendor RMA/recall campaigns."
        actions={
          <div className="flex items-center gap-2">
            {canMutate && (
              <button
                type="button"
                onClick={handleGenerateDuePm}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                <Play className="h-3.5 w-3.5" />
                Generate Due PM WOs
              </button>
            )}
            <button
              type="button"
              onClick={loadAll}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
      />

      {/* Reliability KPI Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">PM Compliance</div>
          <div className="mt-1 text-xl font-bold text-emerald-700">
            {metrics?.pm_compliance_percent ?? 100}%
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {metrics?.active_pm_schedules || 0} active plan(s) • {metrics?.overdue_pm_schedules || 0} overdue
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">MTBF / MTTR</div>
          <div className="mt-1 text-xl font-bold text-slate-900">
            {metrics?.mtbf_hours ?? 0}h / {metrics?.mttr_hours ?? 0}h
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {metrics?.total_downtime_hours ?? 0}h total recorded downtime
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Work Order Backlog</div>
          <div className="mt-1 text-xl font-bold text-amber-700">
            {metrics?.open_wo_backlog ?? 0} Open
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {metrics?.completed_work_orders ?? 0} completed • {metrics?.low_stock_parts_count ?? 0} low-stock parts
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="text-xs font-medium text-slate-500">Total Maintenance Spend</div>
          <div className="mt-1 text-xl font-bold text-slate-900">
            {formatCurrency(metrics?.total_maintenance_spend || 0)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            Labor {formatCurrency(metrics?.total_labor_cost || 0)} + Parts {formatCurrency(metrics?.total_parts_cost || 0)}
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-800">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {banner && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{banner}</span>
        </div>
      )}

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-2">
        {[
          { id: 'work-orders' as SubView, label: 'Work Orders & Checklists', icon: Wrench },
          { id: 'pm-schedules' as SubView, label: 'PM Schedule Plans', icon: CalendarClock },
          { id: 'movements' as SubView, label: 'Spare-Parts Movement Ledger', icon: Package },
          { id: 'rma-recalls' as SubView, label: 'Vendor RMA & Recall Campaigns', icon: ShieldAlert },
        ].map((item) => {
          const Icon = item.icon;
          const active = subView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSubView(item.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                active
                  ? 'bg-slate-900 text-white'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* 1. WORK ORDERS & CHECKLISTS */}
      {subView === 'work-orders' && (
        <div className="space-y-4">
          {canMutate && (
            <form
              onSubmit={handleCreateWo}
              className="rounded-xl border border-slate-200 bg-white p-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6"
            >
              <select
                value={woAssetId}
                onChange={(e) => setWoAssetId(e.target.value)}
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                required
              >
                <option value="">Select equipment…</option>
                {eamAssets.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.asset_number} — {a.name}
                  </option>
                ))}
              </select>
              <select
                value={woType}
                onChange={(e) => setWoType(e.target.value)}
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
              >
                <option value="PREVENTIVE">PREVENTIVE</option>
                <option value="CORRECTIVE">CORRECTIVE</option>
                <option value="CALIBRATION">CALIBRATION</option>
                <option value="SAFETY_INSPECTION">SAFETY_INSPECTION</option>
              </select>
              <select
                value={woPriority}
                onChange={(e) => setWoPriority(e.target.value)}
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
              >
                <option value="EMERGENCY">EMERGENCY</option>
                <option value="HIGH">HIGH</option>
                <option value="MEDIUM">MEDIUM</option>
                <option value="LOW">LOW</option>
              </select>
              <input
                type="date"
                value={woScheduledDate}
                onChange={(e) => setWoScheduledDate(e.target.value)}
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                required
              />
              <input
                value={woSummary}
                onChange={(e) => setWoSummary(e.target.value)}
                placeholder="Work order summary"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                required
              />
              <button
                type="submit"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                <Plus className="h-3.5 w-3.5" />
                Create WO
              </button>
            </form>
          )}

          <div className="space-y-3">
            {workOrders.map((wo) => (
              <div key={wo.id} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-bold text-slate-900">
                        {wo.wo_number}
                      </span>
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                        {wo.wo_type}
                      </span>
                      <span className="rounded bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                        {wo.status}
                      </span>
                    </div>
                    <div className="mt-1 text-xs font-medium text-slate-800">
                      {wo.asset_number} — {wo.asset_name}: {wo.summary}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500">
                      Scheduled {wo.scheduled_date} • Parts {formatCurrency(wo.parts_cost || 0)} • Labor{' '}
                      {formatCurrency(wo.labor_cost || 0)} • Total{' '}
                      {formatCurrency(wo.total_cost || (Number(wo.labor_cost || 0) + Number(wo.parts_cost || 0)))}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setInspectedWo(wo)}
                      className="inline-flex items-center gap-1 rounded border ap-divider px-2.5 py-1 text-[11px] font-semibold ap-text hover:bg-[var(--ap-surface-hover)] cursor-pointer"
                    >
                      <Eye className="h-3 w-3" />
                      Inspect
                    </button>
                    <button
                      type="button"
                      onClick={() => loadTasksForWo(wo.id)}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      <ClipboardCheck className="h-3 w-3" />
                      Tasks & Parts
                    </button>
                    {canMutate && wo.status === 'OPEN' && (
                      <button
                        type="button"
                        onClick={() => handleTransitionWo(wo.id, 'IN_PROGRESS')}
                        className="rounded bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white"
                      >
                        Start
                      </button>
                    )}
                    {canMutate && (wo.status === 'DISPATCHED' || wo.status === 'IN_PROGRESS') && (
                      <button
                        type="button"
                        onClick={() => handleTransitionWo(wo.id, 'COMPLETED')}
                        className="rounded bg-emerald-700 px-2.5 py-1 text-[11px] font-semibold text-white"
                      >
                        Complete
                      </button>
                    )}
                    {canMutate && wo.status === 'COMPLETED' && (
                      <button
                        type="button"
                        onClick={() => handleTransitionWo(wo.id, 'CLOSED')}
                        className="rounded border border-slate-300 px-2.5 py-1 text-[11px] font-semibold text-slate-700"
                      >
                        Close
                      </button>
                    )}
                  </div>
                </div>

                {expandedWoId === wo.id && (
                  <div className="mt-3 grid grid-cols-1 gap-4 border-t border-slate-100 pt-3 lg:grid-cols-2">
                    <div className="space-y-2">
                      <div className="text-xs font-semibold text-slate-800">Checklist Tasks</div>
                      {woTasks.map((t) => (
                        <label key={t.id} className="flex items-center gap-2 text-xs text-slate-700">
                          <input
                            type="checkbox"
                            checked={Boolean(t.is_completed)}
                            disabled={!canMutate}
                            onChange={() => handleToggleTask(wo.id, t.id, Boolean(t.is_completed))}
                          />
                          <span className={t.is_completed ? 'line-through text-slate-400' : ''}>
                            {t.task_title}
                          </span>
                        </label>
                      ))}
                      {canMutate && (
                        <div className="flex gap-2 pt-1">
                          <input
                            value={newTaskTitle}
                            onChange={(e) => setNewTaskTitle(e.target.value)}
                            placeholder="Add inspection task…"
                            className="flex-1 rounded border border-slate-200 px-2 py-1 text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => handleAddTask(wo.id)}
                            className="rounded bg-slate-900 px-2.5 py-1 text-xs font-semibold text-white"
                          >
                            Add
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      <div className="text-xs font-semibold text-slate-800">Spare Parts Used</div>
                      {(wo.consumed_parts || []).map((cp: any) => (
                        <div
                          key={cp.id}
                          className="flex items-center justify-between text-xs text-slate-700"
                        >
                          <span>
                            {cp.part_number} — {cp.part_name} (x{cp.quantity_used})
                          </span>
                          {canMutate && wo.status !== 'CLOSED' && (
                            <button
                              type="button"
                              onClick={() => handleReturnPart(wo.id, cp.spare_part_id)}
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 hover:underline"
                            >
                              <RotateCcw className="h-3 w-3" /> Return 1
                            </button>
                          )}
                        </div>
                      ))}
                      {canMutate && wo.status !== 'CLOSED' && (
                        <div className="flex gap-2 pt-1">
                          <select
                            value={issuePartId}
                            onChange={(e) => setIssuePartId(e.target.value)}
                            className="flex-1 rounded border border-slate-200 px-2 py-1 text-xs"
                          >
                            <option value="">Select spare part…</option>
                            {spareParts.map((sp) => (
                              <option key={sp.id} value={sp.id}>
                                {sp.part_number} — {sp.name} (On hand: {sp.quantity_on_hand})
                              </option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min={1}
                            value={issuePartQty}
                            onChange={(e) => setIssuePartQty(e.target.value)}
                            className="w-16 rounded border border-slate-200 px-2 py-1 text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => handleIssuePart(wo.id)}
                            className="rounded bg-slate-900 px-2.5 py-1 text-xs font-semibold text-white"
                          >
                            Issue
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ))}
            {workOrders.length === 0 && (
              <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500">
                No maintenance work orders found for this company.
              </div>
            )}
            {woTotal > WORK_ORDER_PAGE_SIZE && (
              <nav
                aria-label="Work order pages"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-600"
              >
                <span>
                  Showing{' '}
                  <strong className="text-slate-900">
                    {(woPage - 1) * WORK_ORDER_PAGE_SIZE + 1}–{Math.min(woPage * WORK_ORDER_PAGE_SIZE, woTotal)}
                  </strong>{' '}
                  of <strong className="text-slate-900">{woTotal}</strong> work orders
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={woPage <= 1 || loading}
                    onClick={() => setWoPage((p) => Math.max(1, p - 1))}
                    className="rounded-lg border border-slate-200 px-2.5 py-1 font-semibold disabled:opacity-40 hover:bg-slate-50 cursor-pointer"
                  >
                    Previous
                  </button>
                  <span className="px-1.5 tabular-nums">
                    Page {woPage} of {Math.max(1, Math.ceil(woTotal / WORK_ORDER_PAGE_SIZE))}
                  </span>
                  <button
                    type="button"
                    disabled={woPage >= Math.ceil(woTotal / WORK_ORDER_PAGE_SIZE) || loading}
                    onClick={() => setWoPage((p) => p + 1)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1 font-semibold disabled:opacity-40 hover:bg-slate-50 cursor-pointer"
                  >
                    Next
                  </button>
                </div>
              </nav>
            )}
          </div>
        </div>
      )}

      {/* 2. PM SCHEDULE PLANS */}
      {subView === 'pm-schedules' && (
        <div className="space-y-4">
          {canMutate && (
            <form
              onSubmit={handleCreatePmSchedule}
              className="rounded-xl border border-slate-200 bg-white p-4 space-y-3"
            >
              <div className="text-sm font-semibold text-slate-900">
                Create Preventive Maintenance Schedule Plan
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
                <select
                  value={pmAssetId}
                  onChange={(e) => setPmAssetId(e.target.value)}
                  className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                  required
                >
                  <option value="">Select equipment…</option>
                  {eamAssets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.asset_number} — {a.name}
                    </option>
                  ))}
                </select>
                <input
                  value={pmTitle}
                  onChange={(e) => setPmTitle(e.target.value)}
                  placeholder="Schedule title"
                  className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                  required
                />
                <select
                  value={pmWoType}
                  onChange={(e) => setPmWoType(e.target.value)}
                  className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                >
                  <option value="PREVENTIVE">PREVENTIVE</option>
                  <option value="CALIBRATION">CALIBRATION</option>
                  <option value="SAFETY_INSPECTION">SAFETY_INSPECTION</option>
                </select>
                <select
                  value={pmTriggerType}
                  onChange={(e) => setPmTriggerType(e.target.value)}
                  className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                >
                  <option value="TIME_BASED">TIME_BASED</option>
                  <option value="METER_BASED">METER_BASED</option>
                  <option value="COMBINED">COMBINED</option>
                </select>
                {pmTriggerType !== 'METER_BASED' && (
                  <input
                    type="number"
                    min={1}
                    value={pmFreqDays}
                    onChange={(e) => setPmFreqDays(e.target.value)}
                    placeholder="Every N days"
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                  />
                )}
                {pmTriggerType !== 'TIME_BASED' && (
                  <input
                    type="number"
                    min={1}
                    value={pmMeterInterval}
                    onChange={(e) => setPmMeterInterval(e.target.value)}
                    placeholder="Meter interval"
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                  />
                )}
              </div>
              <input
                value={pmChecklistText}
                onChange={(e) => setPmChecklistText(e.target.value)}
                placeholder="Comma-separated checklist tasks"
                className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                <Plus className="h-3.5 w-3.5" />
                Save PM Plan
              </button>
            </form>
          )}

          <InAssetDataGrid<any>
            moduleKey="eam-pm-schedules"
            data={pmSchedules}
            keyField="id"
            companyId={selectedCompanyId}
            exportFileName="eam-pm-schedules"
            searchPlaceholder="Filter schedule code, title, or equipment..."
            emptyMessage="No PM schedule plans configured yet."
            columns={
              [
                {
                  id: 'schedule_code',
                  label: 'Code / Plan',
                  pinned: 'left',
                  accessor: (ps) => `${ps.schedule_code || ''} ${ps.title || ''}`.trim(),
                  cell: (ps) => (
                    <div>
                      <div className="font-mono font-semibold ap-text">{ps.schedule_code}</div>
                      <div className="text-[11px] ap-text-muted">{ps.title}</div>
                    </div>
                  ),
                },
                {
                  id: 'asset_number',
                  label: 'Equipment',
                  accessor: (ps) => `${ps.asset_number || ''} ${ps.asset_name || ''}`.trim(),
                  cell: (ps) => (
                    <span>
                      {ps.asset_number} — {ps.asset_name}
                    </span>
                  ),
                },
                {
                  id: 'trigger_type',
                  label: 'Trigger',
                  filterType: 'select',
                  accessor: (ps) => ps.trigger_type || '',
                  cell: (ps) => (
                    <div>
                      <div className="font-semibold">{ps.trigger_type}</div>
                      <div className="text-[11px] ap-text-muted">{ps.wo_type}</div>
                    </div>
                  ),
                },
                {
                  id: 'next_due',
                  label: 'Next Due',
                  accessor: (ps) => ps.next_due_date || '',
                  cell: (ps) => (
                    <div className="font-mono text-[11px]">
                      {ps.next_due_date && <div>Date: {ps.next_due_date}</div>}
                      {ps.next_due_meter !== null && ps.next_due_meter !== undefined && (
                        <div>
                          Meter: {ps.next_due_meter} {ps.meter_unit || 'hrs'} (curr: {ps.current_meter_reading ?? 0})
                        </div>
                      )}
                    </div>
                  ),
                },
                {
                  id: 'open_wo_count',
                  label: 'Open WOs',
                  align: 'right',
                  accessor: (ps) => Number(ps.open_wo_count) || 0,
                  cell: (ps) => (
                    <span className="font-mono font-semibold">{ps.open_wo_count || 0}</span>
                  ),
                },
              ] as ExtendedColumnDefinition<any>[]
            }
          />
        </div>
      )}

      {/* 3. SPARE PARTS MOVEMENT LEDGER */}
      {subView === 'movements' && (
        <InAssetDataGrid<any>
          moduleKey="eam-spare-movements"
          data={movements}
          keyField="id"
          companyId={selectedCompanyId}
          exportFileName="eam-spare-movements"
          searchPlaceholder="Filter part #, movement type, WO #, or notes..."
          emptyMessage="No spare-part stock movements recorded yet."
          columns={
            [
              {
                id: 'created_at',
                label: 'Timestamp',
                accessor: (m) => m.created_at || '',
                cell: (m) => (
                  <span className="font-mono ap-text-muted">
                    {String(m.created_at || '').slice(0, 19).replace('T', ' ')}
                  </span>
                ),
              },
              {
                id: 'part_number',
                label: 'Spare Part',
                pinned: 'left',
                accessor: (m) => `${m.part_number || ''} ${m.part_name || ''}`.trim(),
                cell: (m) => (
                  <span className="font-medium ap-text">
                    {m.part_number} — {m.part_name}
                  </span>
                ),
              },
              {
                id: 'movement_type',
                label: 'Type',
                filterType: 'select',
                accessor: (m) => m.movement_type || '',
                cell: (m) => <span className="font-mono text-[11px]">{m.movement_type}</span>,
              },
              {
                id: 'quantity_delta',
                label: 'Qty Delta',
                align: 'right',
                accessor: (m) => Number(m.quantity_delta) || 0,
                cell: (m) => (
                  <span
                    className={`font-mono font-semibold ${
                      Number(m.quantity_delta) < 0
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {Number(m.quantity_delta) > 0 ? `+${m.quantity_delta}` : m.quantity_delta}
                  </span>
                ),
              },
              {
                id: 'balance_after',
                label: 'Balance After',
                align: 'right',
                accessor: (m) => Number(m.balance_after) || 0,
                cell: (m) => <span className="font-mono font-semibold">{m.balance_after}</span>,
              },
              {
                id: 'notes',
                label: 'Reference / Notes',
                accessor: (m) => `${m.wo_number || ''} ${m.notes || ''} ${m.reference_code || ''}`.trim(),
                cell: (m) => (
                  <span className="ap-text-muted">
                    {m.wo_number ? `${m.wo_number} — ` : ''}
                    {m.notes || m.reference_code || '—'}
                  </span>
                ),
              },
            ] as ExtendedColumnDefinition<any>[]
          }
        />
      )}

      {/* 4. VENDOR RMA & MANUFACTURER RECALL CAMPAIGNS */}
      {subView === 'rma-recalls' && (
        <div className="space-y-4">
          {canMutate && (
            <form
              onSubmit={handleInitiateRecallCampaign}
              className="rounded-xl border border-slate-200 bg-white p-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5"
            >
              <input
                value={recallRef}
                onChange={(e) => setRecallRef(e.target.value)}
                placeholder="OEM Recall Bulletin #"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                required
              />
              <input
                value={recallMfr}
                onChange={(e) => setRecallMfr(e.target.value)}
                placeholder="Manufacturer (exact)"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                required
              />
              <input
                value={recallModel}
                onChange={(e) => setRecallModel(e.target.value)}
                placeholder="Model (optional)"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
              />
              <input
                value={recallIssue}
                onChange={(e) => setRecallIssue(e.target.value)}
                placeholder="Safety/defect summary"
                className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs"
                required
              />
              <button
                type="submit"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                <Activity className="h-3.5 w-3.5" />
                Launch Recall Campaign
              </button>
            </form>
          )}

          <InAssetDataGrid<any>
            moduleKey="eam-rma-recalls"
            data={rmaRecalls}
            keyField="id"
            companyId={selectedCompanyId}
            exportFileName="eam-rma-recalls"
            searchPlaceholder="Filter RMA #, asset, or recall issue..."
            emptyMessage="No vendor RMA or manufacturer recall records found."
            columns={
              [
                {
                  id: 'rma_number',
                  label: 'RMA / Recall #',
                  pinned: 'left',
                  accessor: (r) => `${r.rma_number || ''} ${r.record_type || ''}`.trim(),
                  cell: (r) => (
                    <div>
                      <div className="font-mono font-semibold ap-text">{r.rma_number}</div>
                      <div className="text-[10px] ap-text-muted">{r.record_type}</div>
                    </div>
                  ),
                },
                {
                  id: 'asset_number',
                  label: 'Asset',
                  accessor: (r) => `${r.asset_number || ''} ${r.asset_name || ''}`.trim(),
                  cell: (r) => (
                    <span>
                      {r.asset_number} — {r.asset_name}
                    </span>
                  ),
                },
                {
                  id: 'issue_summary',
                  label: 'Issue / Ref',
                  accessor: (r) => `${r.issue_summary || ''} ${r.recall_reference || ''}`.trim(),
                  cell: (r) => (
                    <div>
                      <div>{r.issue_summary}</div>
                      {r.recall_reference && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-400">
                          Ref: {r.recall_reference}
                        </div>
                      )}
                    </div>
                  ),
                },
                {
                  id: 'status',
                  label: 'Status',
                  filterType: 'select',
                  accessor: (r) => r.status || '',
                  cell: (r) => (
                    <EnterpriseStatusIndicator
                      tone={r.status === 'CLOSED' ? 'success' : r.status === 'INITIATED' ? 'warning' : 'info'}
                      label={r.status}
                    />
                  ),
                },
                ...(canMutate
                  ? [
                      {
                        id: 'actions',
                        label: 'Workflow',
                        align: 'right',
                        sortable: false,
                        accessor: () => '',
                        cell: (r: any) => (
                          <div className="inline-flex items-center gap-1.5">
                            {r.status === 'INITIATED' && (
                              <button
                                type="button"
                                onClick={() => handleUpdateRmaStatus(r.id, 'SHIPPED_TO_VENDOR')}
                                className="rounded border ap-divider px-2 py-1 text-[11px] font-semibold ap-text hover:bg-[var(--ap-surface-hover)] cursor-pointer"
                              >
                                Ship to Vendor
                              </button>
                            )}
                            {r.status !== 'CLOSED' && (
                              <button
                                type="button"
                                onClick={() => handleUpdateRmaStatus(r.id, 'CLOSED')}
                                className="rounded border border-emerald-300 dark:border-emerald-700 px-2 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 cursor-pointer"
                              >
                                Close
                              </button>
                            )}
                          </div>
                        ),
                      } as ExtendedColumnDefinition<any>,
                    ]
                  : []),
              ] as ExtendedColumnDefinition<any>[]
            }
          />
        </div>
      )}

      <EnterpriseDialog
        open={inspectedWo !== null}
        onClose={() => setInspectedWo(null)}
        title={inspectedWo ? `Work Order ${inspectedWo.wo_number}` : 'Work Order Details'}
        description={
          inspectedWo ? `${inspectedWo.asset_number || ''} — ${inspectedWo.asset_name || ''}` : ''
        }
        size="lg"
        footer={
          <div className="flex items-center gap-2">
            {inspectedWo && (
              <EnterpriseButton
                size="sm"
                variant="secondary"
                onClick={() => {
                  const id = inspectedWo.id;
                  setInspectedWo(null);
                  loadTasksForWo(id);
                }}
              >
                Open Tasks &amp; Parts
              </EnterpriseButton>
            )}
            <EnterpriseButton size="sm" variant="primary" onClick={() => setInspectedWo(null)}>
              Close
            </EnterpriseButton>
          </div>
        }
      >
        {inspectedWo && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted">Work Scope &amp; Priority</div>
              <p><span className="ap-text-muted">Type:</span> <strong>{inspectedWo.wo_type}</strong></p>
              <p><span className="ap-text-muted">Priority:</span> <strong>{inspectedWo.priority}</strong></p>
              <p><span className="ap-text-muted">Status:</span> <strong>{inspectedWo.status}</strong></p>
              <p><span className="ap-text-muted">Scheduled Date:</span> <span className="font-mono">{inspectedWo.scheduled_date || '—'}</span></p>
            </div>
            <div className="p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted">Cost &amp; Reliability</div>
              <p><span className="ap-text-muted">Parts Cost:</span> <span className="font-mono">{formatCurrency(inspectedWo.parts_cost || 0)}</span></p>
              <p><span className="ap-text-muted">Labor Cost:</span> <span className="font-mono">{formatCurrency(inspectedWo.labor_cost || 0)}</span></p>
              <p><span className="ap-text-muted">Total Cost:</span> <strong className="font-mono">{formatCurrency(inspectedWo.total_cost || (Number(inspectedWo.labor_cost || 0) + Number(inspectedWo.parts_cost || 0)))}</strong></p>
              <p><span className="ap-text-muted">Downtime Hours:</span> <span className="font-mono">{inspectedWo.downtime_hours ?? 0} hrs</span></p>
            </div>
            <div className="sm:col-span-2 p-3 rounded-lg ap-surface-subtle border ap-divider space-y-1">
              <div className="text-[11px] font-semibold uppercase tracking-wider ap-text-muted">Summary &amp; Root Cause</div>
              <p className="ap-text">{inspectedWo.summary}</p>
              {(inspectedWo.failure_code || inspectedWo.root_cause) && (
                <p className="ap-text-muted text-[11px] pt-1">
                  Failure Code: <strong>{inspectedWo.failure_code || '—'}</strong> · Root Cause: {inspectedWo.root_cause || '—'}
                </p>
              )}
            </div>
          </div>
        )}
      </EnterpriseDialog>
    </div>
  );
};
