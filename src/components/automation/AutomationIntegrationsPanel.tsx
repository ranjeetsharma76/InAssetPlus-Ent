import React, { useCallback, useEffect, useState } from 'react';
import { fetchJson } from '../../lib/api.ts';
import { User } from '../../types/inasset.ts';
import {
  Activity,
  Bell,
  CheckCircle2,
  Clock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Trash2,
  Webhook,
  Zap,
} from 'lucide-react';

interface AutomationIntegrationsPanelProps {
  selectedCompanyId?: number | null;
  currentUser: User | null;
  defaultSubTab?: 'jobs' | 'rules' | 'endpoints' | 'outbox';
}

type SubTab = 'jobs' | 'rules' | 'endpoints' | 'outbox';

const CONNECTOR_TYPES = [
  'WEBHOOK',
  'SAP_ERP',
  'ORACLE_ERP',
  'DYNAMICS_365',
  'SERVICENOW',
  'GENERIC_REST',
];

const AUTH_MODES = ['HMAC_SHA256', 'BEARER_TOKEN', 'API_KEY_HEADER', 'NONE'];
const CHANNEL_TYPES = ['IN_APP', 'EMAIL_DIGEST', 'WEBHOOK', 'ERP_SYNC'];
const SEVERITIES = ['INFO', 'UPCOMING', 'WARNING', 'CRITICAL'];
const DEFAULT_EVENTS = [
  '*',
  'ALERT_RAISED',
  'ALERT_SLA_BREACHED',
  'ASSET_CAPITALIZED',
  'ASSET_TRANSFERRED',
  'ASSET_RETIRED',
  'WARRANTY_EXPIRING',
  'CONTRACT_EXPIRING',
  'CONTRACT_SLA_BREACHED',
  'PM_WO_GENERATED',
  'SAM_RECLAMATION_CANDIDATES',
  'BUDGET_THRESHOLD_BREACHED',
  'VERIFICATION_CAMPAIGN_SIGNED_OFF',
  'REPORT_SCHEDULE_COMPLETED',
  'REPORT_SCHEDULE_FAILED',
];

export const AutomationIntegrationsPanel: React.FC<AutomationIntegrationsPanelProps> = ({
  selectedCompanyId,
  currentUser,
  defaultSubTab = 'jobs',
}) => {
  const effectiveCompanyId = selectedCompanyId || currentUser?.company_id || null;
  const [subTab, setSubTab] = useState<SubTab>(defaultSubTab);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [health, setHealth] = useState<any | null>(null);
  const [jobs, setJobs] = useState<any[]>([]);
  const [jobRuns, setJobRuns] = useState<any[]>([]);
  const [rules, setRules] = useState<any[]>([]);
  const [inbox, setInbox] = useState<{ unread_count: number; items: any[] }>({
    unread_count: 0,
    items: [],
  });
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [outboxEvents, setOutboxEvents] = useState<any[]>([]);
  const [outboxStatusFilter, setOutboxStatusFilter] = useState<string>('ALL');
  const [selectedOutboxId, setSelectedOutboxId] = useState<number | null>(null);
  const [deliveryAttempts, setDeliveryAttempts] = useState<any[]>([]);

  // New Notification Rule Form
  const [showRuleForm, setShowRuleForm] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [ruleEventType, setRuleEventType] = useState('WARRANTY_EXPIRING');
  const [ruleSeverity, setRuleSeverity] = useState('WARNING');
  const [ruleChannel, setRuleChannel] = useState('IN_APP');
  const [ruleRoles, setRuleRoles] = useState('Administrator,AssetManager');
  const [ruleEmails, setRuleEmails] = useState('');
  const [ruleEndpointId, setRuleEndpointId] = useState('');
  const [ruleThrottle, setRuleThrottle] = useState('60');

  // New Integration Endpoint Form
  const [showEndpointForm, setShowEndpointForm] = useState(false);
  const [epCode, setEpCode] = useState('');
  const [epName, setEpName] = useState('');
  const [epConnector, setEpConnector] = useState('WEBHOOK');
  const [epUrl, setEpUrl] = useState('https://');
  const [epAuthMode, setEpAuthMode] = useState('HMAC_SHA256');
  const [epSecret, setEpSecret] = useState('');
  const [epEvents, setEpEvents] = useState('ASSET_CAPITALIZED,REPORT_SCHEDULE_COMPLETED');
  const [epMaxRetries, setEpMaxRetries] = useState('3');

  const querySuffix = effectiveCompanyId ? `?company_id=${effectiveCompanyId}` : '';

  const loadAll = useCallback(async () => {
    if (!effectiveCompanyId) return;
    setLoading(true);
    try {
      const [h, j, jr, r, n, e, o] = await Promise.all([
        fetchJson<any>(`/api/automation/health${querySuffix}`),
        fetchJson<any>(`/api/automation/jobs${querySuffix}`),
        fetchJson<any>(`/api/automation/jobs/runs${querySuffix}&limit=30`),
        fetchJson<any>(`/api/automation/notification-rules${querySuffix}`),
        fetchJson<any>(`/api/automation/notifications${querySuffix}&limit=40`),
        fetchJson<any>(`/api/automation/endpoints${querySuffix}`),
        fetchJson<any>(
          `/api/automation/outbox${querySuffix}${outboxStatusFilter !== 'ALL' ? `&status=${outboxStatusFilter}` : ''}`
        ),
      ]);
      setHealth(h);
      setJobs(j.jobs || []);
      setJobRuns(jr.runs || []);
      setRules(r.rules || []);
      setInbox({ unread_count: n.unread_count || 0, items: n.items || [] });
      setEndpoints(e.endpoints || []);
      setOutboxEvents(o.events || []);
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load automation & integration data.' });
    } finally {
      setLoading(false);
    }
  }, [effectiveCompanyId, querySuffix, outboxStatusFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const loadAttempts = async (outboxId: number) => {
    if (!effectiveCompanyId) return;
    setSelectedOutboxId(outboxId);
    try {
      const res = await fetchJson<any>(`/api/automation/outbox/${outboxId}/attempts${querySuffix}`);
      setDeliveryAttempts(res.attempts || []);
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to load delivery attempts.' });
    }
  };

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveCompanyId) return;
    setBusyAction('create-rule');
    setBanner(null);
    try {
      await fetchJson<any>('/api/automation/notification-rules', {
        method: 'POST',
        body: JSON.stringify({
          company_id: effectiveCompanyId,
          name: ruleName,
          event_type: ruleEventType,
          severity_min: ruleSeverity,
          channel_type: ruleChannel,
          recipient_roles: ruleRoles
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          recipient_emails: ruleEmails
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          webhook_endpoint_id: ruleEndpointId ? Number(ruleEndpointId) : null,
          throttle_minutes: Number(ruleThrottle) || 0,
        }),
      });
      setRuleName('');
      setRuleEmails('');
      setShowRuleForm(false);
      setBanner({ type: 'ok', text: 'Notification routing rule created.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to create notification rule.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleRule = async (rule: any) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`rule-${rule.id}`);
    try {
      await fetchJson<any>(`/api/automation/notification-rules/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify({ company_id: effectiveCompanyId, is_enabled: !rule.is_enabled }),
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to update rule.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteRule = async (ruleId: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`del-rule-${ruleId}`);
    try {
      await fetchJson<any>(`/api/automation/notification-rules/${ruleId}${querySuffix}`, {
        method: 'DELETE',
      });
      setBanner({ type: 'ok', text: 'Notification rule deleted.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to delete rule.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleMarkRead = async (notificationId?: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(notificationId ? `read-${notificationId}` : 'read-all');
    try {
      const url = notificationId
        ? `/api/automation/notifications/${notificationId}/read`
        : '/api/automation/notifications/read-all';
      await fetchJson<any>(url, {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId }),
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to update notification state.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateEndpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveCompanyId) return;
    setBusyAction('create-ep');
    setBanner(null);
    try {
      await fetchJson<any>('/api/automation/endpoints', {
        method: 'POST',
        body: JSON.stringify({
          company_id: effectiveCompanyId,
          code: epCode,
          name: epName,
          connector_type: epConnector,
          target_url: epUrl,
          auth_mode: epAuthMode,
          secret_value: epSecret.trim() || undefined,
          event_types: epEvents
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          max_retries: Number(epMaxRetries) || 3,
        }),
      });
      setEpCode('');
      setEpName('');
      setEpUrl('https://');
      setEpSecret('');
      setShowEndpointForm(false);
      setBanner({ type: 'ok', text: 'Outbound integration endpoint created with encrypted credentials.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to create integration endpoint.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestEndpoint = async (endpointId: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`test-ep-${endpointId}`);
    setBanner(null);
    try {
      const res = await fetchJson<any>(`/api/automation/endpoints/${endpointId}/test`, {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId, dispatch_now: true }),
      });
      const st = res?.delivery?.status || 'QUEUED';
      setBanner({
        type: st === 'DELIVERED' ? 'ok' : 'err',
        text: `Test event processed (${st})${res?.delivery?.last_error ? `: ${res.delivery.last_error}` : ''}`,
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Test dispatch failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetCircuit = async (endpointId: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`reset-ep-${endpointId}`);
    try {
      await fetchJson<any>(`/api/automation/endpoints/${endpointId}/reset-circuit`, {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId }),
      });
      setBanner({ type: 'ok', text: 'Endpoint circuit breaker reset to CLOSED.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to reset circuit breaker.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteEndpoint = async (endpointId: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`del-ep-${endpointId}`);
    try {
      await fetchJson<any>(`/api/automation/endpoints/${endpointId}${querySuffix}`, {
        method: 'DELETE',
      });
      setBanner({ type: 'ok', text: 'Integration endpoint removed.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to remove endpoint.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDispatchOutbox = async () => {
    if (!effectiveCompanyId) return;
    setBusyAction('dispatch-outbox');
    setBanner(null);
    try {
      const res = await fetchJson<any>('/api/automation/outbox/dispatch', {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId, ignore_schedule_time: true }),
      });
      setBanner({
        type: 'ok',
        text: `Outbox sweep complete: ${res.processed} processed (${res.delivered} delivered, ${res.retry_scheduled} retry scheduled, ${res.dead_lettered} dead-lettered).`,
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Outbox dispatch failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReplayOutbox = async (outboxId: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`replay-${outboxId}`);
    setBanner(null);
    try {
      const res = await fetchJson<any>(`/api/automation/outbox/${outboxId}/replay`, {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId, dispatch_now: true }),
      });
      setBanner({
        type: res?.event?.status === 'DELIVERED' ? 'ok' : 'err',
        text: `Event #${outboxId} replayed — status: ${res?.event?.status || 'PENDING'}.`,
      });
      await loadAll();
      if (selectedOutboxId === outboxId) await loadAttempts(outboxId);
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to replay dead-letter event.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunJobNow = async (jobId: number) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`run-job-${jobId}`);
    setBanner(null);
    try {
      const res = await fetchJson<any>(`/api/automation/jobs/${jobId}/run`, {
        method: 'POST',
        body: JSON.stringify({ company_id: effectiveCompanyId }),
      });
      const status = res?.run?.status || 'COMPLETED';
      setBanner({
        type: status === 'COMPLETED' ? 'ok' : 'err',
        text: `Job execution ${status}: ${res?.run?.summary_text || res?.run?.error_message || 'Done.'}`,
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to run scheduled automation job.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleJob = async (job: any) => {
    if (!effectiveCompanyId) return;
    setBusyAction(`toggle-job-${job.id}`);
    try {
      await fetchJson<any>(`/api/automation/jobs/${job.id}`, {
        method: 'PUT',
        body: JSON.stringify({ company_id: effectiveCompanyId, is_enabled: !job.is_enabled }),
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err?.message || 'Failed to update job schedule.' });
    } finally {
      setBusyAction(null);
    }
  };

  if (!effectiveCompanyId) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-900">
        Select an operating company to manage notifications, webhook/ERP integrations, and scheduled automation jobs.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header & Reliability Summary */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
              <Zap className="w-5 h-5 text-indigo-600" />
              Notifications, Integrations & Scheduled Automation
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Event-driven alerts, HMAC-signed webhook & ERP connectors, transactional outbox with Dead-Letter Queue replay, and lease-locked background automation.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {banner && (
          <div
            className={`mt-4 rounded-lg border px-3.5 py-2.5 text-xs font-medium ${
              banner.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {banner.text}
          </div>
        )}

        {health && (
          <div className="mt-4 grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] uppercase tracking-wide text-slate-500">Automation Health</div>
              <div className="mt-1 text-sm font-semibold text-slate-900">{health.overall_status}</div>
              <div className="text-[11px] text-slate-500">{health.jobs_enabled}/{health.jobs_total} jobs active</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] uppercase tracking-wide text-slate-500">Notification Rules</div>
              <div className="mt-1 text-sm font-semibold text-slate-900">
                {health.rules_enabled} active
              </div>
              <div className="text-[11px] text-slate-500">{inbox.unread_count} unread in inbox</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] uppercase tracking-wide text-slate-500">ERP / Webhooks</div>
              <div className="mt-1 text-sm font-semibold text-slate-900">
                {health.endpoints_enabled}/{health.endpoints_total} active
              </div>
              <div className="text-[11px] text-slate-500">{health.open_circuits} open circuit(s)</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] uppercase tracking-wide text-slate-500">Outbox Delivered</div>
              <div className="mt-1 text-sm font-semibold text-emerald-700">
                {health.outbox?.DELIVERED ?? 0}
              </div>
              <div className="text-[11px] text-slate-500">
                {(health.outbox?.PENDING ?? 0) + (health.outbox?.RETRY_SCHEDULED ?? 0)} queued/retrying
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="text-[11px] uppercase tracking-wide text-slate-500">Dead-Letter Queue</div>
              <div
                className={`mt-1 text-sm font-semibold ${
                  (health.outbox?.DEAD_LETTERED ?? 0) > 0 ? 'text-rose-700' : 'text-slate-900'
                }`}
              >
                {health.outbox?.DEAD_LETTERED ?? 0}
              </div>
              <div className="text-[11px] text-slate-500">{health.job_failures_24h} job fail(s) 24h</div>
            </div>
          </div>
        )}

        {/* Sub-tab navigation */}
        <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-100 pt-4">
          {[
            { id: 'jobs' as SubTab, label: 'Scheduled Automation', icon: Clock },
            { id: 'rules' as SubTab, label: `Notification Rules & Inbox (${inbox.unread_count})`, icon: Bell },
            { id: 'endpoints' as SubTab, label: 'Webhooks & ERP Hooks', icon: Webhook },
            { id: 'outbox' as SubTab, label: `Outbox & DLQ (${health?.outbox?.DEAD_LETTERED ?? 0})`, icon: Activity },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* TAB 1: SCHEDULED AUTOMATION JOBS & EXECUTION HISTORY */}
      {subTab === 'jobs' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900 mb-3">
              Lease-Locked Automation Schedules
            </h3>
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-3">Job</th>
                    <th className="py-2 px-3">Type</th>
                    <th className="py-2 px-3">Interval</th>
                    <th className="py-2 px-3">Last Run</th>
                    <th className="py-2 px-3">Status</th>
                    <th className="py-2 pl-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <td className="py-2.5 pr-3">
                        <div className="font-medium text-slate-900">{job.name}</div>
                        <div className="text-[11px] text-slate-500">{job.last_run_summary || job.job_key}</div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600">{job.job_type}</td>
                      <td className="py-2.5 px-3 text-slate-700">Every {job.interval_minutes}m</td>
                      <td className="py-2.5 px-3 text-slate-600">
                        {job.last_run_at ? String(job.last_run_at).slice(0, 19).replace('T', ' ') : 'Never'}
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex rounded px-2 py-0.5 text-[11px] font-medium ${
                            job.is_enabled
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-slate-100 text-slate-600 border border-slate-200'
                          }`}
                        >
                          {job.is_enabled ? (job.last_run_status || 'ENABLED') : 'PAUSED'}
                        </span>
                      </td>
                      <td className="py-2.5 pl-3 text-right space-x-2 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => void handleToggleJob(job)}
                          disabled={busyAction === `toggle-job-${job.id}`}
                          className="rounded border border-slate-300 px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                        >
                          {job.is_enabled ? 'Pause' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRunJobNow(job.id)}
                          disabled={busyAction === `run-job-${job.id}`}
                          className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          <Play className="w-3 h-3" />
                          Run Now
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900 mb-3">Recent Automation Executions</h3>
            {jobRuns.length === 0 ? (
              <p className="text-xs text-slate-500">No job executions recorded yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-2 pr-3">Started</th>
                      <th className="py-2 px-3">Job</th>
                      <th className="py-2 px-3">Trigger</th>
                      <th className="py-2 px-3">Status</th>
                      <th className="py-2 px-3">Items</th>
                      <th className="py-2 pl-3">Summary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {jobRuns.map((run) => (
                      <tr key={run.id}>
                        <td className="py-2 pr-3 text-slate-600 whitespace-nowrap">
                          {String(run.started_at || '').slice(0, 19).replace('T', ' ')}
                        </td>
                        <td className="py-2 px-3 font-medium text-slate-900">{run.job_name || run.job_type}</td>
                        <td className="py-2 px-3 text-slate-600">{run.trigger_type}</td>
                        <td className="py-2 px-3">
                          <span
                            className={`inline-flex rounded px-2 py-0.5 text-[11px] font-medium ${
                              run.status === 'COMPLETED'
                                ? 'bg-emerald-50 text-emerald-700'
                                : run.status === 'FAILED'
                                  ? 'bg-rose-50 text-rose-700'
                                  : 'bg-amber-50 text-amber-700'
                            }`}
                          >
                            {run.status}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-700">{run.items_processed}</td>
                        <td className="py-2 pl-3 text-slate-600">
                          {run.summary_text || run.error_message || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: NOTIFICATION RULES & USER INBOX */}
      {subTab === 'rules' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">Event-Driven Notification Routing Rules</h3>
              <button
                type="button"
                onClick={() => setShowRuleForm((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Rule
              </button>
            </div>

            {showRuleForm && (
              <form onSubmit={handleCreateRule} className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Rule Name</label>
                    <input
                      type="text"
                      required
                      value={ruleName}
                      onChange={(e) => setRuleName(e.target.value)}
                      placeholder="Critical Warranty & AMC Alert"
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Event Type</label>
                    <select
                      value={ruleEventType}
                      onChange={(e) => setRuleEventType(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    >
                      {DEFAULT_EVENTS.map((ev) => (
                        <option key={ev} value={ev}>{ev}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Minimum Severity</label>
                    <select
                      value={ruleSeverity}
                      onChange={(e) => setRuleSeverity(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    >
                      {SEVERITIES.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Channel</label>
                    <select
                      value={ruleChannel}
                      onChange={(e) => setRuleChannel(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    >
                      {CHANNEL_TYPES.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Recipient Roles (CSV)</label>
                    <input
                      type="text"
                      value={ruleRoles}
                      onChange={(e) => setRuleRoles(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Throttle Window (min)</label>
                    <input
                      type="number"
                      min={0}
                      max={10080}
                      value={ruleThrottle}
                      onChange={(e) => setRuleThrottle(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  {ruleChannel === 'EMAIL_DIGEST' && (
                    <div className="md:col-span-2">
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Recipient Emails (CSV)</label>
                      <input
                        type="text"
                        value={ruleEmails}
                        onChange={(e) => setRuleEmails(e.target.value)}
                        placeholder="finance@company.com, ops@company.com"
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                      />
                    </div>
                  )}
                  {(ruleChannel === 'WEBHOOK' || ruleChannel === 'ERP_SYNC') && (
                    <div className="md:col-span-2">
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Target Connector</label>
                      <select
                        required
                        value={ruleEndpointId}
                        onChange={(e) => setRuleEndpointId(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                      >
                        <option value="">Select endpoint…</option>
                        {endpoints.map((ep) => (
                          <option key={ep.id} value={ep.id}>
                            {ep.code} — {ep.name} ({ep.connector_type})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowRuleForm(false)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyAction === 'create-rule'}
                    className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                  >
                    Save Rule
                  </button>
                </div>
              </form>
            )}

            {rules.length === 0 ? (
              <p className="text-xs text-slate-500">No notification routing rules configured yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-2 pr-3">Rule</th>
                      <th className="py-2 px-3">Event</th>
                      <th className="py-2 px-3">Min Severity</th>
                      <th className="py-2 px-3">Channel</th>
                      <th className="py-2 px-3">Throttle</th>
                      <th className="py-2 pl-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rules.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 pr-3 font-medium text-slate-900">{r.name}</td>
                        <td className="py-2 px-3 font-mono text-[11px] text-slate-600">{r.event_type}</td>
                        <td className="py-2 px-3 text-slate-700">{r.severity_min}</td>
                        <td className="py-2 px-3 text-slate-700">
                          {r.channel_type}
                          {r.endpoint_code ? ` (${r.endpoint_code})` : ''}
                        </td>
                        <td className="py-2 px-3 text-slate-600">{r.throttle_minutes}m</td>
                        <td className="py-2 pl-3 text-right space-x-2">
                          <button
                            type="button"
                            onClick={() => void handleToggleRule(r)}
                            className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50"
                          >
                            {r.is_enabled ? 'Disable' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteRule(r.id)}
                            className="inline-flex items-center rounded border border-rose-200 p-1 text-rose-600 hover:bg-rose-50"
                            title="Delete rule"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-900">
                My In-App Notification Inbox ({inbox.unread_count} unread)
              </h3>
              {inbox.unread_count > 0 && (
                <button
                  type="button"
                  onClick={() => void handleMarkRead()}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Mark All Read
                </button>
              )}
            </div>
            {inbox.items.length === 0 ? (
              <p className="text-xs text-slate-500">No in-app notifications received yet.</p>
            ) : (
              <div className="space-y-2">
                {inbox.items.map((item) => (
                  <div
                    key={item.id}
                    className={`flex items-start justify-between gap-3 rounded-lg border p-3 text-xs ${
                      item.is_read
                        ? 'border-slate-100 bg-slate-50/50 text-slate-600'
                        : 'border-indigo-200 bg-indigo-50/40 text-slate-900'
                    }`}
                  >
                    <div>
                      <div className="font-semibold">
                        [{item.severity}] {item.title}
                      </div>
                      <div className="mt-0.5 text-slate-600">{item.message}</div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        {item.event_type} · {String(item.created_at || '').slice(0, 19).replace('T', ' ')}
                      </div>
                    </div>
                    {!item.is_read && (
                      <button
                        type="button"
                        onClick={() => void handleMarkRead(item.id)}
                        className="shrink-0 rounded border border-indigo-300 bg-white px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50"
                      >
                        Mark Read
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: WEBHOOK & ERP INTEGRATION CONNECTORS */}
      {subTab === 'endpoints' && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Webhook & ERP Integration Connectors</h3>
              <p className="text-[11px] text-slate-500">
                Outbound URLs block loopback, private network, and cloud metadata destinations. Secrets are encrypted at rest and signed via HMAC-SHA256.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowEndpointForm((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Connector
            </button>
          </div>

          {showEndpointForm && (
            <form onSubmit={handleCreateEndpoint} className="mb-4 rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Code</label>
                  <input
                    type="text"
                    required
                    value={epCode}
                    onChange={(e) => setEpCode(e.target.value)}
                    placeholder="SAP_FI_HOOK"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Connector Name</label>
                  <input
                    type="text"
                    required
                    value={epName}
                    onChange={(e) => setEpName(e.target.value)}
                    placeholder="SAP S/4HANA Asset Ledger Hook"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Connector Type</label>
                  <select
                    value={epConnector}
                    onChange={(e) => setEpConnector(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  >
                    {CONNECTOR_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Target HTTPS URL</label>
                  <input
                    type="url"
                    required
                    value={epUrl}
                    onChange={(e) => setEpUrl(e.target.value)}
                    placeholder="https://erp-gateway.example.com/webhooks/assetplus"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Auth Mode</label>
                  <select
                    value={epAuthMode}
                    onChange={(e) => setEpAuthMode(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  >
                    {AUTH_MODES.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">
                    Signing Secret / Token (blank = auto-generate)
                  </label>
                  <input
                    type="password"
                    value={epSecret}
                    onChange={(e) => setEpSecret(e.target.value)}
                    placeholder="Optional 8+ char secret"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Subscribed Events (CSV)</label>
                  <input
                    type="text"
                    value={epEvents}
                    onChange={(e) => setEpEvents(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Max Retries</label>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    value={epMaxRetries}
                    onChange={(e) => setEpMaxRetries(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowEndpointForm(false)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyAction === 'create-ep'}
                  className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
                >
                  Save Connector
                </button>
              </div>
            </form>
          )}

          {endpoints.length === 0 ? (
            <p className="text-xs text-slate-500">No webhook or ERP connectors registered yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-3">Connector</th>
                    <th className="py-2 px-3">Destination</th>
                    <th className="py-2 px-3">Auth</th>
                    <th className="py-2 px-3">Circuit</th>
                    <th className="py-2 pl-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {endpoints.map((ep) => (
                    <tr key={ep.id}>
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold text-slate-900">{ep.name}</div>
                        <div className="text-[11px] text-slate-500">
                          {ep.code} · {ep.connector_type}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600 max-w-xs truncate">
                        {ep.target_url}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        {ep.auth_mode}
                        {ep.secret_masked ? ` (${ep.secret_masked})` : ''}
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                            ep.circuit_state === 'OPEN'
                              ? 'bg-rose-50 text-rose-700 border border-rose-200'
                              : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          }`}
                        >
                          {ep.circuit_state === 'OPEN' && <ShieldAlert className="w-3 h-3" />}
                          {ep.circuit_state} ({ep.consecutive_failures} fail)
                        </span>
                      </td>
                      <td className="py-2.5 pl-3 text-right space-x-2 whitespace-nowrap">
                        {ep.circuit_state === 'OPEN' && (
                          <button
                            type="button"
                            onClick={() => void handleResetCircuit(ep.id)}
                            className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800"
                          >
                            Reset Circuit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleTestEndpoint(ep.id)}
                          disabled={busyAction === `test-ep-${ep.id}`}
                          className="inline-flex items-center gap-1 rounded border border-indigo-300 bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100"
                        >
                          <Send className="w-3 h-3" />
                          Test
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteEndpoint(ep.id)}
                          className="inline-flex items-center rounded border border-rose-200 p-1 text-rose-600 hover:bg-rose-50"
                          title="Delete connector"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: TRANSACTIONAL OUTBOX & DEAD-LETTER QUEUE */}
      {subTab === 'outbox' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">Transactional Outbox & DLQ</h3>
                <select
                  value={outboxStatusFilter}
                  onChange={(e) => setOutboxStatusFilter(e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs"
                >
                  <option value="ALL">All Statuses</option>
                  <option value="PENDING">PENDING</option>
                  <option value="RETRY_SCHEDULED">RETRY_SCHEDULED</option>
                  <option value="DELIVERED">DELIVERED</option>
                  <option value="DEAD_LETTERED">DEAD_LETTERED (DLQ)</option>
                </select>
              </div>
              <button
                type="button"
                onClick={() => void handleDispatchOutbox()}
                disabled={busyAction === 'dispatch-outbox'}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                Dispatch Due Queue
              </button>
            </div>

            {outboxEvents.length === 0 ? (
              <p className="text-xs text-slate-500">No outbox events match the selected filter.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-2 pr-3">Event</th>
                      <th className="py-2 px-3">Channel / Target</th>
                      <th className="py-2 px-3">Status</th>
                      <th className="py-2 px-3">Attempts</th>
                      <th className="py-2 px-3">Last Error</th>
                      <th className="py-2 pl-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {outboxEvents.map((ev) => (
                      <tr key={ev.id}>
                        <td className="py-2 pr-3">
                          <div className="font-mono text-[11px] font-semibold text-slate-900">{ev.event_type}</div>
                          <div className="text-[11px] text-slate-500">
                            #{ev.id} · {String(ev.created_at || '').slice(0, 19).replace('T', ' ')}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-slate-700">
                          {ev.channel_type} · {ev.endpoint_code || ev.recipient_summary || '—'}
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className={`inline-flex rounded px-2 py-0.5 text-[11px] font-medium ${
                              ev.status === 'DELIVERED'
                                ? 'bg-emerald-50 text-emerald-700'
                                : ev.status === 'DEAD_LETTERED'
                                  ? 'bg-rose-50 text-rose-700'
                                  : 'bg-amber-50 text-amber-700'
                            }`}
                          >
                            {ev.status}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-700">
                          {ev.attempt_count}/{ev.max_retries + 1}
                        </td>
                        <td className="py-2 px-3 text-slate-600 max-w-xs truncate">
                          {ev.last_error || (ev.last_http_status ? `HTTP ${ev.last_http_status}` : '—')}
                        </td>
                        <td className="py-2 pl-3 text-right space-x-2 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => void loadAttempts(ev.id)}
                            className="rounded border border-slate-300 px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                          >
                            Attempts
                          </button>
                          {ev.status !== 'DELIVERED' && (
                            <button
                              type="button"
                              onClick={() => void handleReplayOutbox(ev.id)}
                              disabled={busyAction === `replay-${ev.id}`}
                              className="inline-flex items-center gap-1 rounded bg-amber-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Replay
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {selectedOutboxId !== null && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-semibold text-slate-900">
                  Delivery Attempt Audit Trail — Outbox Event #{selectedOutboxId}
                </h4>
                <button
                  type="button"
                  onClick={() => setSelectedOutboxId(null)}
                  className="text-xs text-slate-500 hover:text-slate-700"
                >
                  Close
                </button>
              </div>
              {deliveryAttempts.length === 0 ? (
                <p className="text-xs text-slate-500">No delivery attempts recorded yet.</p>
              ) : (
                <div className="space-y-1.5 text-xs">
                  {deliveryAttempts.map((att) => (
                    <div
                      key={att.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-100 bg-slate-50 px-3 py-2"
                    >
                      <span className="font-medium text-slate-800">
                        Attempt #{att.attempt_number} — {att.status}
                        {att.http_status ? ` (HTTP ${att.http_status})` : ''}
                        {att.signature_header_present ? ' · HMAC-SHA256' : ''}
                      </span>
                      <span className="text-slate-500">
                        {att.duration_ms}ms · {String(att.attempted_at || '').slice(0, 19).replace('T', ' ')}
                      </span>
                      {(att.error_message || att.response_excerpt) && (
                        <div className="w-full text-[11px] text-slate-600">
                          {att.error_message || att.response_excerpt}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
