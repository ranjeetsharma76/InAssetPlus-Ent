import React, { useState, useEffect, useCallback } from 'react';
import { Company, User } from '../../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../../lib/api.ts';
import { appConfirm, appToast } from '../ui/FeedbackProvider.tsx';
import {
  CalendarClock,
  Plus,
  Play,
  Download,
  History,
  Trash2,
  Pencil,
  CheckCircle2,
  XCircle,
  PauseCircle,
  Mail,
  X,
  Clock,
} from 'lucide-react';

interface ScheduledReportsPanelProps {
  currentUser: User | null;
  companies: Company[];
  selectedCompanyId: number | null;
  asOfDate: string;
  domain: 'ITAM' | 'EAM' | 'ALL';
}

interface CatalogItem {
  key: string;
  label: string;
  defaultCategory: 'RAW_EXTRACT' | 'EXECUTIVE_REPORT' | 'SIGN_OFF_PACK' | 'AUDIT_EVIDENCE_PACK';
  supportedFormats: Array<'CSV' | 'XLSX' | 'JSON_MANIFEST'>;
  description: string;
}

interface ScheduledReport {
  id: number;
  company_id: number;
  company_name: string;
  company_code: string;
  name: string;
  report_category: 'RAW_EXTRACT' | 'EXECUTIVE_REPORT' | 'SIGN_OFF_PACK' | 'AUDIT_EVIDENCE_PACK';
  report_key: string;
  output_format: 'CSV' | 'XLSX' | 'JSON_MANIFEST';
  asset_domain: 'ALL' | 'ITAM' | 'EAM';
  frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  day_of_week: number;
  day_of_month: number;
  time_of_day: string;
  recipients: string[];
  is_enabled: boolean;
  last_run_at: string | null;
  last_run_status: string | null;
  next_run_at: string | null;
  created_by_name: string;
  total_runs: number;
}

const CATEGORY_LABELS: Record<string, { label: string; cls: string }> = {
  RAW_EXTRACT: {
    label: 'Raw Extract',
    cls: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  },
  EXECUTIVE_REPORT: {
    label: 'Executive Report',
    cls: 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800/70',
  },
  SIGN_OFF_PACK: {
    label: 'Sign-Off Pack',
    cls: 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
  },
  AUDIT_EVIDENCE_PACK: {
    label: 'Audit Evidence Pack',
    cls: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
  },
};

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const ScheduledReportsPanel: React.FC<ScheduledReportsPanelProps> = ({
  currentUser,
  companies,
  selectedCompanyId,
  asOfDate,
  domain,
}) => {
  const isViewer = currentUser?.role_code === 'Viewer';
  const [schedules, setSchedules] = useState<ScheduledReport[]>([]);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [runningId, setRunningId] = useState<number | null>(null);

  // Create / Edit modal state
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [formState, setFormState] = useState({
    company_id: selectedCompanyId || currentUser?.company_id || companies[0]?.id || 0,
    name: '',
    report_key: 'audit_evidence_pack',
    report_category: 'AUDIT_EVIDENCE_PACK' as ScheduledReport['report_category'],
    output_format: 'XLSX' as ScheduledReport['output_format'],
    asset_domain: (domain === 'ITAM' || domain === 'EAM' ? domain : 'ALL') as ScheduledReport['asset_domain'],
    frequency: 'WEEKLY' as ScheduledReport['frequency'],
    day_of_week: 1,
    day_of_month: 1,
    time_of_day: '08:00',
    recipientsText: '',
    is_enabled: true,
  });

  // Run history drawer/panel state
  const [historySchedule, setHistorySchedule] = useState<ScheduledReport | null>(null);
  const [historyRuns, setHistoryRuns] = useState<any[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const loadSchedules = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (selectedCompanyId) qs.set('company_id', String(selectedCompanyId));
      if (domain === 'ITAM' || domain === 'EAM') qs.set('asset_domain', domain);
      const data = await fetchJson<{ schedules: ScheduledReport[]; catalog: CatalogItem[] }>(
        `/api/reports/schedules?${qs.toString()}`
      );
      setSchedules(data.schedules || []);
      setCatalog(data.catalog || []);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to load scheduled reports');
    } finally {
      setLoading(false);
    }
  }, [selectedCompanyId, domain]);

  useEffect(() => {
    loadSchedules();
  }, [loadSchedules]);

  const openCreateModal = () => {
    const defaultCat = catalog[0];
    setEditingId(null);
    setFormState({
      company_id: selectedCompanyId || currentUser?.company_id || companies[0]?.id || 0,
      name: '',
      report_key: defaultCat?.key || 'audit_evidence_pack',
      report_category: defaultCat?.defaultCategory || 'AUDIT_EVIDENCE_PACK',
      output_format: defaultCat?.supportedFormats[0] || 'XLSX',
      asset_domain: domain === 'ITAM' || domain === 'EAM' ? domain : 'ALL',
      frequency: 'WEEKLY',
      day_of_week: 1,
      day_of_month: 1,
      time_of_day: '08:00',
      recipientsText: currentUser?.email || '',
      is_enabled: true,
    });
    setFormOpen(true);
  };

  const openEditModal = (s: ScheduledReport) => {
    setEditingId(s.id);
    setFormState({
      company_id: s.company_id,
      name: s.name,
      report_key: s.report_key,
      report_category: s.report_category,
      output_format: s.output_format,
      asset_domain: s.asset_domain,
      frequency: s.frequency,
      day_of_week: s.day_of_week ?? 1,
      day_of_month: s.day_of_month ?? 1,
      time_of_day: s.time_of_day || '08:00',
      recipientsText: (s.recipients || []).join(', '),
      is_enabled: s.is_enabled,
    });
    setFormOpen(true);
  };

  const handleReportKeyChange = (key: string) => {
    const meta = catalog.find((c) => c.key === key);
    setFormState((prev) => ({
      ...prev,
      report_key: key,
      report_category: meta ? meta.defaultCategory : prev.report_category,
      output_format:
        meta && !meta.supportedFormats.includes(prev.output_format)
          ? meta.supportedFormats[0]
          : prev.output_format,
    }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formState.name.trim()) {
      appToast.error('Please enter a schedule name.');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        company_id: formState.company_id,
        name: formState.name.trim(),
        report_key: formState.report_key,
        report_category: formState.report_category,
        output_format: formState.output_format,
        asset_domain: formState.asset_domain,
        frequency: formState.frequency,
        day_of_week: formState.day_of_week,
        day_of_month: formState.day_of_month,
        time_of_day: formState.time_of_day,
        recipients: formState.recipientsText,
        is_enabled: formState.is_enabled,
      };
      if (editingId) {
        await fetchJson(`/api/reports/schedules/${editingId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        appToast.success('Scheduled report updated');
      } else {
        await fetchJson('/api/reports/schedules', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        appToast.success('Scheduled report created');
      }
      setFormOpen(false);
      loadSchedules();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to save schedule');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (s: ScheduledReport) => {
    try {
      await fetchJson(`/api/reports/schedules/${s.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_enabled: !s.is_enabled }),
      });
      appToast.success(s.is_enabled ? 'Schedule paused' : 'Schedule activated');
      loadSchedules();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to update schedule');
    }
  };

  const handleRunNow = async (s: ScheduledReport) => {
    setRunningId(s.id);
    try {
      const res = await fetchJson<{ run: any }>(`/api/reports/schedules/${s.id}/run`, { method: 'POST' });
      appToast.success(`Executed "${s.name}" (${res.run?.row_count ?? 0} rows)`);
      loadSchedules();
      if (historySchedule?.id === s.id) {
        loadHistory(s);
      }
    } catch (err: any) {
      appToast.error(err?.message || 'Execution failed');
    } finally {
      setRunningId(null);
    }
  };

  const handleDownloadOutput = (s: ScheduledReport) => {
    const ext = s.output_format === 'CSV' ? 'csv' : s.output_format === 'JSON_MANIFEST' ? 'json' : 'xlsx';
    const safeName = `${s.report_key}_${asOfDate}.${ext}`;
    downloadAuthenticatedFile(
      `/api/reports/schedules/${s.id}/download?as_of_date=${encodeURIComponent(asOfDate)}`,
      safeName
    ).catch((err) => appToast.error(`Download failed: ${err.message}`));
  };

  const handleDelete = async (s: ScheduledReport) => {
    const ok = await appConfirm({
      title: 'Delete Scheduled Report',
      message: `Permanently delete "${s.name}" and its execution history?`,
      confirmLabel: 'Delete Schedule',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      await fetchJson(`/api/reports/schedules/${s.id}`, { method: 'DELETE' });
      appToast.success('Scheduled report deleted');
      if (historySchedule?.id === s.id) setHistorySchedule(null);
      loadSchedules();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to delete schedule');
    }
  };

  const loadHistory = async (s: ScheduledReport) => {
    setHistorySchedule(s);
    setHistoryLoading(true);
    try {
      const data = await fetchJson<{ runs: any[] }>(`/api/reports/schedules/${s.id}/runs`);
      setHistoryRuns(data.runs || []);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to load run history');
    } finally {
      setHistoryLoading(false);
    }
  };

  const selectedCatalogMeta = catalog.find((c) => c.key === formState.report_key);

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-2xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <CalendarClock className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
              Scheduled Reports & Automated Governance Delivery
            </h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-2xl">
            Configure recurring delivery cadences for Raw Extracts, Executive Rollups, Sign-Off Packs, and Audit Evidence Packs. Each run computes a SHA-256 verification hash and logs an immutable execution record.
          </p>
        </div>

        {!isViewer && (
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-xs cursor-pointer shrink-0"
          >
            <Plus className="w-4 h-4" />
            <span>New Scheduled Report</span>
          </button>
        )}
      </div>

      {/* Schedules List */}
      {loading ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-14 text-center text-xs text-slate-400">
          <Clock className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-600" />
          Loading scheduled report definitions...
        </div>
      ) : schedules.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 rounded-xl p-12 text-center space-y-3">
          <CalendarClock className="w-8 h-8 text-slate-400 mx-auto" />
          <div className="text-sm font-bold text-slate-800 dark:text-slate-200">No Scheduled Reports Configured</div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Create recurring schedules to automatically run Fixed Asset Registers, Verification Compliance Rollups, or 7-Schedule Audit Evidence Packs on a Daily, Weekly, or Monthly cadence.
          </p>
          {!isViewer && (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create First Schedule</span>
            </button>
          )}
        </div>
      ) : (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-2xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                <tr>
                  <th className="py-3 px-4">Schedule & Output Mode</th>
                  <th className="py-3 px-4">Cadence & Scope</th>
                  <th className="py-3 px-4">Recipients</th>
                  <th className="py-3 px-4">Last Run / Next Run</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {schedules.map((s) => {
                  const catBadge = CATEGORY_LABELS[s.report_category] || CATEGORY_LABELS.EXECUTIVE_REPORT;
                  const meta = catalog.find((c) => c.key === s.report_key);
                  return (
                    <tr key={s.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-slate-900 dark:text-slate-100">{s.name}</span>
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${catBadge.cls}`}>
                            {catBadge.label}
                          </span>
                          {!s.is_enabled && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-500">
                              <PauseCircle className="w-3 h-3" /> Paused
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {meta?.label || s.report_key} • <span className="font-mono font-semibold">{s.output_format}</span> • {s.company_code}
                        </div>
                      </td>

                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-800 dark:text-slate-200">
                          {s.frequency === 'DAILY'
                            ? `Daily at ${s.time_of_day} UTC`
                            : s.frequency === 'WEEKLY'
                            ? `Weekly (${WEEKDAYS[s.day_of_week] || 'Mon'}) at ${s.time_of_day}`
                            : `Monthly (Day ${s.day_of_month}) at ${s.time_of_day}`}
                        </div>
                        <div className="text-[11px] text-slate-500">Domain: {s.asset_domain}</div>
                      </td>

                      <td className="py-3 px-4">
                        <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
                          <Mail className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span>
                            {s.recipients.length === 0
                              ? 'Archive only'
                              : s.recipients.length === 1
                              ? s.recipients[0]
                              : `${s.recipients[0]} +${s.recipients.length - 1}`}
                          </span>
                        </div>
                      </td>

                      <td className="py-3 px-4 font-mono text-[11px]">
                        <div className="flex items-center gap-1.5">
                          {s.last_run_status === 'COMPLETED' ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          ) : s.last_run_status === 'FAILED' ? (
                            <XCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                          ) : (
                            <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          )}
                          <span className="text-slate-700 dark:text-slate-300">
                            {s.last_run_at ? new Date(s.last_run_at).toLocaleString() : 'Never run'}
                          </span>
                        </div>
                        <div className="text-slate-500 mt-0.5">
                          Next: {s.next_run_at && s.is_enabled ? new Date(s.next_run_at).toLocaleDateString() : 'Paused'} ({s.total_runs} runs)
                        </div>
                      </td>

                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1.5">
                          {!isViewer && (
                            <button
                              type="button"
                              onClick={() => handleRunNow(s)}
                              disabled={runningId === s.id}
                              title="Run schedule immediately"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 text-indigo-700 dark:text-indigo-300 font-semibold cursor-pointer disabled:opacity-50"
                            >
                              <Play className="w-3 h-3" />
                              <span>{runningId === s.id ? 'Running...' : 'Run Now'}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDownloadOutput(s)}
                            title="Download report output matching this schedule"
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => loadHistory(s)}
                            title="View execution history"
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer"
                          >
                            <History className="w-3.5 h-3.5" />
                          </button>
                          {!isViewer && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleToggleEnabled(s)}
                                title={s.is_enabled ? 'Pause schedule' : 'Activate schedule'}
                                className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer"
                              >
                                {s.is_enabled ? 'Pause' : 'Resume'}
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditModal(s)}
                                title="Edit schedule"
                                className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDelete(s)}
                                title="Delete schedule"
                                className="p-1.5 rounded-lg border border-rose-200 dark:border-rose-900/60 hover:bg-rose-50 dark:hover:bg-rose-950/50 text-rose-600 dark:text-rose-400 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Run History Panel */}
      {historySchedule && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xs">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div className="text-xs font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-600" />
              <span>Execution Audit Log: {historySchedule.name}</span>
            </div>
            <button
              type="button"
              onClick={() => setHistorySchedule(null)}
              className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {historyLoading ? (
            <div className="p-8 text-center text-xs text-slate-400">Loading run history...</div>
          ) : historyRuns.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              No execution runs recorded yet. Click "Run Now" to generate the first snapshot.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold">
                  <tr>
                    <th className="py-2 px-4">Timestamp</th>
                    <th className="py-2 px-4">Trigger</th>
                    <th className="py-2 px-4">Status</th>
                    <th className="py-2 px-4 text-right">Rows</th>
                    <th className="py-2 px-4">Artifact & SHA-256 Digest</th>
                    <th className="py-2 px-4 text-right">Duration</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {historyRuns.map((r) => (
                    <tr key={r.id}>
                      <td className="py-2.5 px-4 font-mono text-[11px]">
                        {new Date(r.created_at).toLocaleString()}
                      </td>
                      <td className="py-2.5 px-4">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">{r.trigger_type}</span>
                        {r.triggered_by_name && (
                          <span className="text-slate-500"> • {r.triggered_by_name}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-4">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            r.status === 'COMPLETED'
                              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                              : 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                          }`}
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono font-bold">{r.row_count}</td>
                      <td className="py-2.5 px-4">
                        <div className="font-mono text-[11px] text-slate-800 dark:text-slate-200">
                          {r.artifact_filename || r.summary_text}
                        </div>
                        {r.sha256_hash && (
                          <div className="font-mono text-[10px] text-slate-400">
                            SHA-256: {String(r.sha256_hash).slice(0, 24)}…
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono text-slate-500">{r.duration_ms} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Modal */}
      {formOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                {editingId ? 'Edit Scheduled Report' : 'Create Scheduled Report'}
              </h4>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSave} className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Schedule Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={formState.name}
                    onChange={(e) => setFormState((p) => ({ ...p, name: e.target.value }))}
                    placeholder="e.g., Monthly Statutory Audit Pack — Finance Committee"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  />
                </div>

                {companies.length > 1 && !editingId && (
                  <div className="sm:col-span-2">
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Legal Entity
                    </label>
                    <select
                      value={formState.company_id}
                      onChange={(e) => setFormState((p) => ({ ...p, company_id: Number(e.target.value) }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                    >
                      {companies.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code} — {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Report Deliverable
                  </label>
                  <select
                    value={formState.report_key}
                    onChange={(e) => handleReportKeyChange(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    {catalog.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  {selectedCatalogMeta && (
                    <p className="text-[11px] text-slate-500 mt-1">{selectedCatalogMeta.description}</p>
                  )}
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Output Classification
                  </label>
                  <select
                    value={formState.report_category}
                    onChange={(e) => setFormState((p) => ({ ...p, report_category: e.target.value as any }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="RAW_EXTRACT">Raw Extract</option>
                    <option value="EXECUTIVE_REPORT">Executive Report</option>
                    <option value="SIGN_OFF_PACK">Sign-Off Pack</option>
                    <option value="AUDIT_EVIDENCE_PACK">Audit Evidence Pack</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Output Format
                  </label>
                  <select
                    value={formState.output_format}
                    onChange={(e) => setFormState((p) => ({ ...p, output_format: e.target.value as any }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    {(selectedCatalogMeta?.supportedFormats || ['XLSX', 'CSV']).map((fmt) => (
                      <option key={fmt} value={fmt}>
                        {fmt}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Asset Domain Scope
                  </label>
                  <select
                    value={formState.asset_domain}
                    onChange={(e) => setFormState((p) => ({ ...p, asset_domain: e.target.value as any }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="ALL">All Domains (ITAM + EAM)</option>
                    <option value="ITAM">ITAM Only</option>
                    <option value="EAM">EAM Only</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Frequency
                  </label>
                  <select
                    value={formState.frequency}
                    onChange={(e) => setFormState((p) => ({ ...p, frequency: e.target.value as any }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="DAILY">Daily</option>
                    <option value="WEEKLY">Weekly</option>
                    <option value="MONTHLY">Monthly</option>
                  </select>
                </div>

                {formState.frequency === 'WEEKLY' && (
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Day of Week
                    </label>
                    <select
                      value={formState.day_of_week}
                      onChange={(e) => setFormState((p) => ({ ...p, day_of_week: Number(e.target.value) }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                    >
                      {WEEKDAYS.map((day, idx) => (
                        <option key={day} value={idx}>
                          {day}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {formState.frequency === 'MONTHLY' && (
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Day of Month (1–28)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={28}
                      value={formState.day_of_month}
                      onChange={(e) => setFormState((p) => ({ ...p, day_of_month: Number(e.target.value) || 1 }))}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                )}

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Run Time (UTC)
                  </label>
                  <input
                    type="time"
                    value={formState.time_of_day}
                    onChange={(e) => setFormState((p) => ({ ...p, time_of_day: e.target.value }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Distribution Recipients (comma-separated emails)
                  </label>
                  <input
                    type="text"
                    value={formState.recipientsText}
                    onChange={(e) => setFormState((p) => ({ ...p, recipientsText: e.target.value }))}
                    placeholder="cfo@company.com, audit@company.com"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setFormOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer disabled:opacity-50"
                >
                  {saving ? 'Saving...' : editingId ? 'Save Changes' : 'Create Schedule'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
