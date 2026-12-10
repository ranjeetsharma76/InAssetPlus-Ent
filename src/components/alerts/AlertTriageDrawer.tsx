import React, { useEffect, useState, useCallback } from 'react';
import {
  AlertAuditLogEntry,
  AssignableAlertUser,
  UnifiedAlertRecord,
  UnifiedAlertWorkflowStatus,
} from './alertTypes.ts';
import { fetchJson } from '../../lib/api.ts';
import { formatCurrency } from '../../lib/currency.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  X,
  AlertCircle,
  AlertTriangle,
  Clock,
  CheckCircle2,
  UserCheck,
  ShieldAlert,
  ArrowUpRight,
  MessageSquarePlus,
  BellOff,
  History,
  FileText,
  ExternalLink,
  Trash2,
  Wrench,
  Layers,
  Flame,
} from 'lucide-react';

interface AlertTriageDrawerProps {
  alert: UnifiedAlertRecord | null;
  assignableUsers: AssignableAlertUser[];
  canMutate: boolean;
  onClose: () => void;
  onUpdated: (updated: UnifiedAlertRecord) => void;
  onOpenAsset?: (assetId: number) => void;
  onOpenContracts?: () => void;
  onTriggerDecommission?: (assetId: number) => void;
  onTriggerAmcRenewal?: (assetId: number) => void;
}

function formatUtcStamp(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const AlertTriageDrawer: React.FC<AlertTriageDrawerProps> = ({
  alert,
  assignableUsers,
  canMutate,
  onClose,
  onUpdated,
  onOpenAsset,
  onOpenContracts,
  onTriggerDecommission,
  onTriggerAmcRenewal,
}) => {
  const [liveAlert, setLiveAlert] = useState<UnifiedAlertRecord | null>(alert);
  const [auditLogs, setAuditLogs] = useState<AlertAuditLogEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);

  const [status, setStatus] = useState<UnifiedAlertWorkflowStatus>('OPEN');
  const [assigneeId, setAssigneeId] = useState<string>('');
  const [snoozeDays, setSnoozeDays] = useState<number>(30);
  const [resolutionNote, setResolutionNote] = useState<string>('');
  const [newNote, setNewNote] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [addingNote, setAddingNote] = useState(false);

  const loadAudit = useCallback(async (alertId: number) => {
    try {
      setLoadingAudit(true);
      const data = await fetchJson<{ alert: UnifiedAlertRecord; auditLogs: AlertAuditLogEntry[] }>(
        `/api/alerts/${alertId}/audit`
      );
      setLiveAlert(data.alert);
      setAuditLogs(data.auditLogs || []);
      setStatus(data.alert.workflow_status);
      setAssigneeId(data.alert.assigned_to_user_id ? String(data.alert.assigned_to_user_id) : '');
      setResolutionNote(data.alert.resolution_note || '');
    } catch (err: any) {
      appToast.error(err.message || 'Failed to load alert history');
    } finally {
      setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    if (alert) {
      setLiveAlert(alert);
      setStatus(alert.workflow_status);
      setAssigneeId(alert.assigned_to_user_id ? String(alert.assigned_to_user_id) : '');
      setResolutionNote(alert.resolution_note || '');
      setNewNote('');
      loadAudit(alert.id);
    }
  }, [alert, loadAudit]);

  if (!alert || !liveAlert) return null;

  const isCritical = liveAlert.severity === 'CRITICAL';
  const isWarning = liveAlert.severity === 'WARNING';
  const isContract = liveAlert.source_type === 'CONTRACT';
  const meta = liveAlert.metadata || {};

  const handleSaveTriage = async (extraPayload?: Record<string, any>) => {
    if (!canMutate) return;
    try {
      setSaving(true);
      const payload: Record<string, any> = {
        assigned_to_user_id: assigneeId ? Number(assigneeId) : null,
        workflow_status: status === 'AUTO_RESOLVED' ? 'OPEN' : status,
        ...(status === 'SNOOZED' ? { snooze_days: snoozeDays } : {}),
        ...(status === 'RESOLVED' && resolutionNote.trim() ? { resolution_note: resolutionNote.trim() } : {}),
        ...(extraPayload || {}),
      };
      const res = await fetchJson<{ success: boolean; alert: UnifiedAlertRecord }>(
        `/api/alerts/${liveAlert.id}/triage`,
        {
          method: 'PATCH',
          body: JSON.stringify(payload),
        }
      );
      setLiveAlert(res.alert);
      onUpdated(res.alert);
      await loadAudit(liveAlert.id);
      appToast.success('Alert triage state saved');
    } catch (err: any) {
      appToast.error(err.message || 'Failed to update alert');
    } finally {
      setSaving(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canMutate || !newNote.trim()) return;
    try {
      setAddingNote(true);
      await fetchJson(`/api/alerts/${liveAlert.id}/notes`, {
        method: 'POST',
        body: JSON.stringify({ note: newNote.trim() }),
      });
      setNewNote('');
      await loadAudit(liveAlert.id);
      appToast.success('Audit note added');
    } catch (err: any) {
      appToast.error(err.message || 'Failed to add note');
    } finally {
      setAddingNote(false);
    }
  };

  useEffect(() => {
    if (!alert) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [alert, onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={liveAlert?.title || 'Alert Triage Drawer'}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-xl bg-white dark:bg-slate-900 h-full shadow-2xl border-l border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden">
        {/* Top Bar */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3 bg-slate-50 dark:bg-slate-950/60">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider border ${
                  isCritical
                    ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-800'
                    : isWarning
                    ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                    : 'bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-300 dark:border-sky-800'
                }`}
              >
                {isCritical ? <AlertCircle className="w-3 h-3" /> : <AlertTriangle className="w-3 h-3" />}
                <span>{liveAlert.severity}</span>
              </span>
              <span className="font-mono text-[11px] font-bold text-slate-600 dark:text-slate-300">
                ALT-{liveAlert.id}
              </span>
              <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                {liveAlert.company_code} · {liveAlert.asset_domain}
              </span>
              {liveAlert.sla_breached && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-600 text-white text-[10px] font-bold uppercase">
                  <Flame className="w-3 h-3" />
                  SLA Breached
                </span>
              )}
              {liveAlert.escalation_level > 0 && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-600 text-white text-[10px] font-bold uppercase">
                  Esc L{liveAlert.escalation_level}
                </span>
              )}
            </div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-1.5 leading-snug">
              {liveAlert.title}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {/* Description & SLA Metrics */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-4 space-y-3">
            <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">{liveAlert.description}</p>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 pt-2 border-t border-slate-200/80 dark:border-slate-800">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  {liveAlert.metric_label || 'Trigger Metric'}
                </div>
                <div className="font-mono font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {liveAlert.metric_value || '—'}
                </div>
              </div>
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Due Date</div>
                <div className="font-mono font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  {liveAlert.due_date || 'Immediate'}
                </div>
              </div>
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">SLA Deadline</div>
                <div
                  className={`font-mono font-bold mt-0.5 ${
                    liveAlert.sla_breached
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  {liveAlert.sla_breached
                    ? 'BREACHED'
                    : liveAlert.sla_hours_remaining !== null
                    ? `${Math.max(0, liveAlert.sla_hours_remaining)}h left`
                    : `${liveAlert.sla_hours}h SLA`}
                </div>
              </div>
            </div>

            {/* Deduplication / Contract Scope Callout */}
            {isContract && Number(meta.linked_assets_count) > 0 && (
              <div className="p-2.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/70 flex items-start gap-2 text-[11px] text-indigo-800 dark:text-indigo-200">
                <Layers className="w-4 h-4 shrink-0 mt-0.5 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <strong>Master Contract Coverage:</strong> Governs{' '}
                  <strong>{meta.linked_assets_count}</strong> linked asset(s)
                  {Number(meta.suppressed_asset_amc_count) > 0
                    ? ` — ${meta.suppressed_asset_amc_count} redundant per-asset AMC alert(s) automatically consolidated here.`
                    : '.'}
                  {Number(meta.annual_value) > 0 && (
                    <span className="block font-mono mt-0.5">
                      Annualized Value: {formatCurrency(meta.annual_value, liveAlert.currency_code)} · Notice Deadline:{' '}
                      {meta.notice_deadline_date || '—'}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* EOL Progression Bar if applicable */}
            {typeof meta.elapsed_life_percent === 'number' && (
              <div className="pt-1">
                <div className="flex justify-between text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                  <span>Useful Life ({meta.useful_life_source || 'POLICY'})</span>
                  <span className="font-mono font-bold text-slate-700 dark:text-slate-200">
                    {meta.elapsed_life_percent}% ({meta.elapsed_life_months ?? 0} / {meta.useful_life_months ?? 0} mos)
                  </span>
                </div>
                <div className="w-full h-2 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full ${
                      meta.elapsed_life_percent >= 100
                        ? 'bg-rose-600'
                        : meta.elapsed_life_percent >= 85
                        ? 'bg-amber-500'
                        : 'bg-indigo-600'
                    }`}
                    style={{ width: `${Math.min(100, meta.elapsed_life_percent)}%` }}
                  />
                </div>
              </div>
            )}

            {/* Quick Contextual Action Buttons */}
            <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-slate-200/80 dark:border-slate-800">
              {isContract && onOpenContracts && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenContracts();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>{liveAlert.action_label || 'Open Contract Workspace'}</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              )}
              {!isContract && liveAlert.asset_id && liveAlert.action_type === 'DECOMMISSION' && onTriggerDecommission && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onTriggerDecommission(liveAlert.asset_id!);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Decommission / Scrap</span>
                </button>
              )}
              {!isContract && liveAlert.asset_id && liveAlert.action_type === 'RENEW_AMC' && onTriggerAmcRenewal && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onTriggerAmcRenewal(liveAlert.asset_id!);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer"
                >
                  <Wrench className="w-3.5 h-3.5" />
                  <span>{liveAlert.action_label || 'Renew AMC'}</span>
                </button>
              )}
              {!isContract && liveAlert.asset_id && onOpenAsset && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenAsset(liveAlert.asset_id!);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold cursor-pointer"
                >
                  <span>Open Asset Record</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Triage Workflow Form */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3.5">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-indigo-500" />
                <span>Persistent Triage &amp; SLA Ownership</span>
              </h4>
              {canMutate && liveAlert.workflow_status !== 'RESOLVED' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSaveTriage({ escalate: true })}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 text-[11px] font-semibold cursor-pointer"
                >
                  <ShieldAlert className="w-3 h-3" />
                  <span>Escalate (L{Math.min(3, liveAlert.escalation_level + 1)})</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Workflow Status
                </label>
                <select
                  value={status}
                  disabled={!canMutate || saving}
                  onChange={(e) => setStatus(e.target.value as UnifiedAlertWorkflowStatus)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs"
                >
                  <option value="OPEN">Open</option>
                  <option value="ACKNOWLEDGED">Acknowledged</option>
                  <option value="IN_PROGRESS">In Progress</option>
                  <option value="SNOOZED">Snoozed</option>
                  <option value="RESOLVED">Resolved</option>
                  {status === 'AUTO_RESOLVED' && <option value="AUTO_RESOLVED">Auto-Resolved</option>}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Assigned Owner
                </label>
                <select
                  value={assigneeId}
                  disabled={!canMutate || saving}
                  onChange={(e) => setAssigneeId(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs"
                >
                  <option value="">Unassigned</option>
                  {assignableUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.display_name} ({u.role_code})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {status === 'SNOOZED' && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Snooze Duration
                </label>
                <div className="flex items-center gap-2">
                  {[7, 15, 30, 60, 90].map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setSnoozeDays(d)}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border cursor-pointer ${
                        snoozeDays === d
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                      }`}
                    >
                      {d}d
                    </button>
                  ))}
                </div>
              </div>
            )}

            {status === 'RESOLVED' && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                  Resolution Evidence / Note
                </label>
                <textarea
                  rows={2}
                  value={resolutionNote}
                  disabled={!canMutate || saving}
                  onChange={(e) => setResolutionNote(e.target.value)}
                  placeholder="Document PO/renewal reference, service ticket, or justification..."
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs"
                />
              </div>
            )}

            {canMutate && (
              <div className="flex items-center justify-end gap-2 pt-1">
                {liveAlert.workflow_status === 'SNOOZED' && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleSaveTriage({ workflow_status: 'OPEN' })}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold cursor-pointer"
                  >
                    <BellOff className="w-3.5 h-3.5" />
                    <span>Unsnooze</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSaveTriage()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{saving ? 'Saving...' : 'Save Triage Changes'}</span>
                </button>
              </div>
            )}
          </div>

          {/* Persistent Audit Trail & Notes */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <History className="w-3.5 h-3.5 text-slate-400" />
              <span>Audit Timeline &amp; Investigation Notes ({auditLogs.length})</span>
            </h4>

            {canMutate && (
              <form onSubmit={handleAddNote} className="flex gap-2">
                <input
                  type="text"
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder="Add triage note, vendor follow-up, or ticket reference..."
                  className="flex-1 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xs"
                />
                <button
                  type="submit"
                  disabled={addingNote || !newNote.trim()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold cursor-pointer disabled:opacity-40"
                >
                  <MessageSquarePlus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              </form>
            )}

            {loadingAudit ? (
              <div className="py-6 text-center text-slate-400 flex items-center justify-center gap-2">
                <Clock className="w-4 h-4 animate-spin" />
                <span>Loading audit history...</span>
              </div>
            ) : auditLogs.length === 0 ? (
              <div className="py-4 text-center text-slate-400">No audit entries recorded yet.</div>
            ) : (
              <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                {auditLogs.map((log) => (
                  <div
                    key={log.id}
                    className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950/50 border border-slate-200/70 dark:border-slate-800"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-slate-400">
                      <span className="font-bold text-slate-700 dark:text-slate-200">
                        {log.actor_name}{' '}
                        <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 ml-1">
                          [{log.event_type}]
                        </span>
                      </span>
                      <span className="font-mono">{formatUtcStamp(log.created_at)}</span>
                    </div>
                    <p className="text-xs text-slate-700 dark:text-slate-300 mt-1">{log.details}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
