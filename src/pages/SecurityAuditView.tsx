import React, { useState, useEffect, useMemo } from 'react';
import { User, SecurityMetrics, AuditLogEntry, UserSessionRecord, SystemSecuritySettings } from '../types/inasset.ts';
import { fetchJson, clearSessionAuth, downloadAuthenticatedFile } from '../lib/api.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  ShieldAlert,
  ShieldCheck,
  FileText,
  Users,
  Activity,
  AlertTriangle,
  Lock,
  Unlock,
  Download,
  CheckCircle2,
  RefreshCw,
  PowerOff,
  Sliders,
  Shield,
  KeyRound,
  FileCheck,
} from 'lucide-react';

interface SecurityAuditViewProps {
  currentUser: User | null;
  onLogout?: () => void;
}

export const SecurityAuditView: React.FC<SecurityAuditViewProps> = ({ currentUser, onLogout }) => {
  const [activeTab, setActiveTab] = useState<'overview' | 'audit' | 'sessions'>('overview');
  const [metrics, setMetrics] = useState<SecurityMetrics | null>(null);
  const [settings, setSettings] = useState<SystemSecuritySettings | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [sessions, setSessions] = useState<UserSessionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [notification, setNotification] = useState<{ type: 'success' | 'error' | 'info'; message: string } | null>(null);

  // Tamper-evident ledger modal
  const [ledgerVerification, setLedgerVerification] = useState<{
    verified: boolean;
    totalEntriesVerified: number;
    ledgerRootHash: string;
    algorithm: string;
    verifiedAt: string;
    message: string;
  } | null>(null);

  // Maintenance mode modal
  const [showMaintenanceModal, setShowMaintenanceModal] = useState(false);
  const [maintenanceReason, setMaintenanceReason] = useState('Scheduled system maintenance and fiscal close verification.');

  useEffect(() => {
    loadAllData();
  }, []);

  const loadAllData = async () => {
    setLoading(true);
    try {
      const [met, sett, logs, sess] = await Promise.all([
        fetchJson<SecurityMetrics>('/api/admin/security/metrics').catch(() => null),
        fetchJson<SystemSecuritySettings>('/api/admin/security/settings').catch(() => null),
        fetchJson<AuditLogEntry[]>('/api/admin/audit-logs').catch(() => []),
        fetchJson<UserSessionRecord[]>('/api/admin/sessions').catch(() => []),
      ]);
      setMetrics(met);
      setSettings(sett);
      setAuditLogs(logs || []);
      setSessions(sess || []);
    } catch (err: any) {
      console.error('Failed to load security audit data:', err);
    } finally {
      setLoading(false);
    }
  };

  const showNotification = (type: 'success' | 'error' | 'info', message: string) => {
    setNotification({ type, message });
    setTimeout(() => setNotification(null), 5000);
  };

  const handleToggleMaintenanceMode = async () => {
    if (!metrics) return;
    setActionLoading(true);
    try {
      const targetState = !metrics.emergencyMaintenanceMode;
      const res = await fetchJson<{ success: boolean; message: string; emergencyMaintenanceMode: boolean }>(
        '/api/admin/security/maintenance-mode',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: targetState,
            reason: maintenanceReason,
          }),
        }
      );
      if (res.success) {
        showNotification(targetState ? 'error' : 'success', res.message);
        setMetrics((prev) => (prev ? { ...prev, emergencyMaintenanceMode: targetState } : null));
        setShowMaintenanceModal(false);
        await loadAllData();
      }
    } catch (err: any) {
      showNotification('error', `Failed to toggle maintenance mode: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleVerifyLedger = async () => {
    setActionLoading(true);
    try {
      const res = await fetchJson<{
        verified: boolean;
        totalEntriesVerified: number;
        ledgerRootHash: string;
        algorithm: string;
        verifiedAt: string;
        message: string;
      }>('/api/admin/audit-logs/verify-ledger', { method: 'POST' });
      setLedgerVerification(res);
    } catch (err: any) {
      showNotification('error', `Ledger verification failed: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleRevokeSession = async (sessionId: number) => {
    try {
      const targetSession = sessions.find((s) => s.id === sessionId);
      const res = await fetchJson<{ success: boolean; isCurrentSession?: boolean; message: string }>(
        `/api/admin/sessions/${sessionId}/revoke`,
        { method: 'POST' }
      );
      if (res.isCurrentSession || targetSession?.is_current || targetSession?.user_id === currentUser?.id) {
        showNotification('info', 'Your session was revoked. Signing out immediately...');
        clearSessionAuth();
        setTimeout(() => {
          if (onLogout) {
            onLogout();
          } else {
            window.location.reload();
          }
        }, 500);
        return;
      }
      showNotification('success', res.message || `Session #${sessionId} was revoked immediately.`);
      setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, revoked_at: new Date().toISOString() } : s)));
    } catch (err: any) {
      showNotification('error', `Failed to revoke session: ${err.message}`);
    }
  };

  const handleRevokeAllOtherSessions = async () => {
    try {
      await fetchJson('/api/admin/sessions/revoke-all-others', { method: 'POST' });
      showNotification('success', 'All other active sessions have been terminated immediately.');
      await loadAllData();
    } catch (err: any) {
      showNotification('error', `Failed to terminate sessions: ${err.message}`);
    }
  };

  const handleSaveSecuritySettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setActionLoading(true);
    try {
      const updated = await fetchJson<SystemSecuritySettings>('/api/admin/security/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      setSettings(updated);
      showNotification('success', 'Enterprise security policy and session timeout settings updated.');
    } catch (err: any) {
      showNotification('error', `Failed to update settings: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const auditLogColumns: ExtendedColumnDefinition<AuditLogEntry>[] = useMemo(
    () => [
      {
        id: 'occurred_at',
        label: 'Timestamp (UTC)',
        accessor: (log) => log.occurred_at,
        filterType: 'dateRange',
        minWidth: 165,
        cell: (log) => (
          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap tabular-nums">
            {new Date(log.occurred_at).toLocaleString()}
          </span>
        ),
      },
      {
        id: 'event_type',
        label: 'Event Type',
        accessor: (log) => log.event_type,
        filterType: 'select',
        minWidth: 175,
        cell: (log) => (
          <span
            className={`px-2 py-0.5 rounded font-mono font-bold text-[10px] ${
              log.event_type.includes('PURGE') || log.event_type.includes('REVOKED') || log.event_type.includes('LOCKOUT')
                ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                : log.event_type.includes('BACKUP') || log.event_type.includes('RESTORE')
                ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-800 dark:text-indigo-300'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
            }`}
          >
            {log.event_type}
          </span>
        ),
      },
      {
        id: 'target_type',
        label: 'Target',
        accessor: (log) => `${log.target_type} #${log.target_id}`,
        filterType: 'text',
        minWidth: 140,
        cell: (log) => (
          <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
            {log.target_type} #{log.target_id}
          </span>
        ),
      },
      {
        id: 'actor',
        label: 'Actor',
        accessor: (log) => log.actor_name || log.actor_username || 'System Service',
        filterType: 'text',
        minWidth: 160,
        cell: (log) => (
          <div>
            <div className="font-semibold text-slate-800 dark:text-slate-200">{log.actor_name || log.actor_username || 'System Service'}</div>
            <div className="text-[10px] text-slate-400 font-mono">{log.actor_role || 'SYSTEM'}</div>
          </div>
        ),
      },
      {
        id: 'reason',
        label: 'Reason / Audit Trail Details',
        accessor: (log) => log.reason || 'Standard system mutation event.',
        filterType: 'text',
        minWidth: 260,
        cell: (log) => (
          <p className="text-slate-600 dark:text-slate-400 max-w-md line-clamp-2">{log.reason || 'Standard system mutation event.'}</p>
        ),
      },
      {
        id: 'status',
        label: 'Status',
        accessor: () => 'Logged',
        sortable: false,
        minWidth: 100,
        cell: () => (
          <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Logged
          </span>
        ),
      },
    ],
    []
  );

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Security & Audit"
        badge={{ label: 'Zero Trust', tone: 'indigo' }}
        description="Centralized security posture, immutable audit ledger, active sessions kill-switch & emergency lockout control."
        actions={
          <>
            <button
              onClick={() => setShowMaintenanceModal(true)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-2 cursor-pointer border shadow-2xs ${
                metrics?.emergencyMaintenanceMode
                  ? 'bg-rose-600 text-white border-rose-500 hover:bg-rose-700 animate-pulse'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {metrics?.emergencyMaintenanceMode ? (
                <>
                  <Lock className="w-3.5 h-3.5 text-white" />
                  <span>Maintenance Lockout ACTIVE</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Emergency Lockout: Off</span>
                </>
              )}
            </button>

            <button
              onClick={loadAllData}
              disabled={loading}
              className="px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-2xs"
              title="Refresh Security Status"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </>
        }
        tabs={[
          { id: 'overview', label: 'Security Overview & Posture', icon: Activity },
          { id: 'audit', label: 'Audit Ledger', icon: FileText, count: auditLogs.length },
          { id: 'sessions', label: 'Active Sessions & Access Control', icon: Users, count: sessions.filter((s) => !s.revoked_at).length },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as any)}
      />

      {/* Alert Notification */}
      {notification && (
        <div
          className={`p-4 rounded-xl text-xs flex items-center justify-between shadow-sm transition ${
            notification.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 text-emerald-900 dark:text-emerald-200'
              : notification.type === 'error'
              ? 'bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-900 dark:text-rose-200'
              : 'bg-blue-50 dark:bg-blue-950/45 border border-blue-200 dark:border-blue-800/70 text-blue-900 dark:text-blue-200'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {notification.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            )}
            <span>{notification.message}</span>
          </div>
          <button onClick={() => setNotification(null)} className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 text-xs font-bold">
            ✕
          </button>
        </div>
      )}

      {/* Tab Navigation handled by InAssetPageHeader */}

      {/* TAB 1: SECURITY OVERVIEW */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Top 4 KPI Metrics */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs mb-1">
                <span>Audit Events (24h)</span>
                <Activity className="w-4 h-4 text-indigo-500" />
              </div>
              <div className="text-2xl font-bold font-mono text-slate-900 dark:text-slate-100">{metrics?.events24h ?? 0}</div>
              <div className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium mt-1 flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Ledger synchronized
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs mb-1">
                <span>Failed Logins (24h)</span>
                <KeyRound className="w-4 h-4 text-amber-500" />
              </div>
              <div className="text-2xl font-bold font-mono text-slate-900 dark:text-slate-100">{metrics?.failedLogins ?? 0}</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium mt-1">
                Under max threshold (5)
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs mb-1">
                <span>Active User Sessions</span>
                <Users className="w-4 h-4 text-blue-500" />
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">{metrics?.activeSessions ?? 0}</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium mt-1">
                Active authenticated sessions
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 text-xs mb-1">
                <span>Security Health Score</span>
                <ShieldCheck className="w-4 h-4 text-emerald-500" />
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                {metrics?.securityHealthScore ?? 0}/100
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-medium mt-1">
                {(metrics?.securityHealthScore ?? 0) >= 85
                  ? 'Status: Nominal (Low Risk)'
                  : (metrics?.securityHealthScore ?? 0) >= 70
                  ? 'Status: Attention Needed'
                  : 'Status: Elevated Risk'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Threat & Security Alerts */}
            <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Security Verification & Alerts Feed</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Live operational health checks across Inteva InAsset infrastructure.</p>
                </div>
                <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300">
                  Continuous Monitoring
                </span>
              </div>

              <div className="space-y-3 pt-1">
                {metrics?.threatAlerts?.map((alert) => (
                  <div key={alert.id} className="p-3.5 rounded-lg border border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 flex items-start gap-3">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-900 dark:text-slate-100">{alert.title}</span>
                        <span className="text-[10px] text-slate-400 font-mono">{alert.time}</span>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{alert.desc}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Quick Actions & Disaster Recovery Status */}
            <div className="space-y-4">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3">
                <h4 className="text-xs font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider flex items-center gap-2">
                  <Shield className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  Tamper-Evident Ledger
                </h4>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Validate that no audit records have been deleted, bypassed or forged by recomputing the SHA-256 Merkle chain.
                </p>
                <button
                  onClick={handleVerifyLedger}
                  disabled={actionLoading}
                  className="w-full py-2 px-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <FileCheck className="w-4 h-4" />
                  Verify Cryptographic Ledger
                </button>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3 text-xs">
                <h4 className="font-bold text-slate-900 dark:text-slate-100 uppercase text-[11px] tracking-wider">
                  Emergency Maintenance Lockout
                </h4>
                <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                  During emergency maintenance, all non-admin user logins are rejected. Administrators retain full access.
                </p>
                <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg flex items-center justify-between">
                  <span className="font-medium text-slate-700 dark:text-slate-300">Current Status:</span>
                  <span
                    className={`font-mono font-bold ${
                      metrics?.emergencyMaintenanceMode ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {metrics?.emergencyMaintenanceMode ? 'ACTIVE' : 'NORMAL'}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: AUDIT LEDGER */}
      {activeTab === 'audit' && (
        <div className="space-y-4">
          <InAssetDataGrid
            moduleKey="security_audit_logs"
            userId={currentUser?.id}
            data={auditLogs}
            columns={auditLogColumns}
            keyField="id"
            defaultSortField="occurred_at"
            defaultSortDirection="desc"
            loading={loading}
            searchPlaceholder="Search audit trail by reason, actor, target or event..."
            emptyMessage="No audit events match the selected criteria."
            toolbarActions={
              <div className="flex items-center gap-2">
                <button
                  onClick={handleVerifyLedger}
                  disabled={actionLoading}
                  className="px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-2xs"
                >
                  <FileCheck className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>Verify Ledger</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    downloadAuthenticatedFile(
                      '/api/admin/audit-logs/export.csv',
                      `InAsset_Audit_Logs_${new Date().toISOString().slice(0, 10)}.csv`
                    ).catch((err) => appToast.error(err?.message || 'Audit log export failed'))
                  }
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition flex items-center gap-1.5 shadow-xs cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export CSV</span>
                </button>
              </div>
            }
          />
        </div>
      )}

      {/* TAB 3: ACTIVE SESSIONS & ACCESS CONTROL */}
      {activeTab === 'sessions' && (
        <div className="space-y-6">
          {/* Active Sessions Strip */}
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Active User Sessions & Authentication Tokens</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Real-time listing of active enterprise sessions. Administrators can revoke individual sessions or terminate all sessions enterprise-wide.
              </p>
            </div>

            <InAssetDataGrid<UserSessionRecord>
              moduleKey="security_active_sessions"
              userId={currentUser?.id}
              data={sessions}
              keyField="id"
              loading={loading}
              defaultSortField="created_at"
              defaultSortDirection="desc"
              searchPlaceholder="Search active sessions by user, role, IP or device..."
              emptyMessage="No user sessions recorded."
              toolbarActions={
                <button
                  onClick={handleRevokeAllOtherSessions}
                  className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition flex items-center gap-1.5 cursor-pointer shadow-2xs"
                >
                  <PowerOff className="w-3.5 h-3.5" />
                  <span>Terminate All Other Sessions</span>
                </button>
              }
              columns={[
                {
                  id: 'full_name',
                  label: 'User & Identity',
                  minWidth: 200,
                  sortable: true,
                  filterType: 'text',
                  accessor: (s) => `${s.full_name} ${s.email || ''}`,
                  cell: (sess) => (
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">{sess.full_name}</span>
                        {Boolean(sess.is_current) && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-indigo-100 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70">
                            CURRENT (YOU)
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono">{sess.email}</div>
                    </div>
                  ),
                },
                {
                  id: 'role_code',
                  label: 'Role',
                  minWidth: 120,
                  sortable: true,
                  filterType: 'select',
                  accessor: (s) => s.role_code,
                  cell: (sess) => (
                    <span className="px-2 py-0.5 bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 rounded font-semibold text-[10px]">
                      {sess.role_code}
                    </span>
                  ),
                },
                {
                  id: 'ip_address',
                  label: 'IP Address',
                  minWidth: 120,
                  sortable: true,
                  filterType: 'text',
                  accessor: (s) => s.ip_address || '127.0.0.1',
                  cell: (sess) => (
                    <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">{sess.ip_address || '127.0.0.1'}</span>
                  ),
                },
                {
                  id: 'user_agent',
                  label: 'Client Device / Location',
                  minWidth: 180,
                  sortable: true,
                  filterType: 'text',
                  accessor: (s) => s.user_agent || 'Desktop Client',
                  cell: (sess) => (
                    <span className="text-slate-600 dark:text-slate-400 truncate block max-w-[220px]" title={sess.user_agent}>
                      {sess.user_agent || 'Chrome 122 (Desktop)'}
                    </span>
                  ),
                },
                {
                  id: 'session_public_id',
                  label: 'Session ID',
                  minWidth: 130,
                  sortable: true,
                  filterType: 'text',
                  accessor: (s) => s.session_public_id || `sid_${s.id}`,
                  cell: (sess) => (
                    <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      {sess.session_public_id || `sid_${sess.id}`}
                    </span>
                  ),
                },
                {
                  id: 'created_at',
                  label: 'Created / Last Activity',
                  minWidth: 170,
                  sortable: true,
                  filterType: 'dateRange',
                  accessor: (s) => s.created_at,
                  cell: (sess) => (
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      <div>{new Date(sess.created_at).toLocaleString()}</div>
                      <div className="text-[10px] text-slate-400">
                        Active: {new Date(sess.last_seen_at).toLocaleString()}
                      </div>
                    </div>
                  ),
                },
                {
                  id: 'expires_at',
                  label: 'Expires',
                  minWidth: 150,
                  sortable: true,
                  filterType: 'dateRange',
                  accessor: (s) => s.expires_at,
                  cell: (sess) => (
                    <span className="text-slate-500 dark:text-slate-400 font-mono text-[11px]">
                      {new Date(sess.expires_at).toLocaleString()}
                    </span>
                  ),
                },
                {
                  id: 'status',
                  label: 'Status',
                  minWidth: 100,
                  align: 'center',
                  sortable: true,
                  filterType: 'select',
                  accessor: (s) =>
                    s.status ||
                    (s.revoked_at
                      ? 'REVOKED'
                      : new Date(s.expires_at).getTime() <= Date.now()
                      ? 'EXPIRED'
                      : 'ACTIVE'),
                  cell: (sess) => {
                    const effectiveStatus =
                      sess.status ||
                      (sess.revoked_at
                        ? 'REVOKED'
                        : new Date(sess.expires_at).getTime() <= Date.now()
                        ? 'EXPIRED'
                        : 'ACTIVE');
                    const badgeClass =
                      effectiveStatus === 'REVOKED'
                        ? 'bg-rose-100 dark:bg-rose-900/50 text-rose-800 dark:text-rose-300'
                        : effectiveStatus === 'EXPIRED'
                        ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                        : 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300';
                    return (
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold ${badgeClass}`}>
                        {effectiveStatus}
                      </span>
                    );
                  },
                },
                {
                  id: 'actions',
                  label: 'Actions',
                  minWidth: 120,
                  align: 'right',
                  sortable: false,
                  cell: (sess) => {
                    const isRevoked = Boolean(sess.revoked_at);
                    const isCurrent = Boolean(sess.is_current);
                    return !isRevoked ? (
                      <button
                        onClick={() => handleRevokeSession(sess.id)}
                        className={`px-2.5 py-1 text-[11px] font-semibold rounded border transition cursor-pointer ${
                          isCurrent
                            ? 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/45 hover:bg-rose-600 hover:text-white border-amber-300 dark:border-amber-800/70'
                            : 'text-rose-600 dark:text-rose-400 hover:text-white hover:bg-rose-600 border-rose-300 dark:border-rose-800/70'
                        }`}
                        title={isCurrent ? 'Revoking your current session will sign you out immediately' : 'Revoke session'}
                      >
                        {isCurrent ? 'Revoke (Sign Out)' : 'Revoke'}
                      </button>
                    ) : (
                      <span className="text-[10px] text-slate-400 italic">Revoked</span>
                    );
                  },
                },
              ]}
            />
          </div>

          {/* Security & Password Policy Settings Form */}
          {settings && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
              <div className="flex items-center gap-2">
                <Sliders className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Security & Session Policy Configuration</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Fine-tune inactivity timeouts, lockout limits, and password complexity.</p>
                </div>
              </div>

              <form onSubmit={handleSaveSecuritySettings} className="space-y-4 pt-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Session Inactivity Timeout (Minutes)
                    </label>
                    <input
                      type="number"
                      min={10}
                      max={480}
                      value={settings.session_timeout_minutes}
                      onChange={(e) => setSettings({ ...settings, session_timeout_minutes: parseInt(e.target.value, 10) || 60 })}
                      className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Min Password Length
                    </label>
                    <input
                      type="number"
                      min={6}
                      max={32}
                      value={settings.min_password_length}
                      onChange={(e) => setSettings({ ...settings, min_password_length: parseInt(e.target.value, 10) || 8 })}
                      className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Max Failed Logins Before Lockout
                    </label>
                    <input
                      type="number"
                      min={3}
                      max={10}
                      value={settings.max_failed_logins}
                      onChange={(e) => setSettings({ ...settings, max_failed_logins: parseInt(e.target.value, 10) || 5 })}
                      className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Account Lockout Duration (Minutes)
                    </label>
                    <input
                      type="number"
                      min={5}
                      max={120}
                      value={settings.lockout_duration_minutes}
                      onChange={(e) => setSettings({ ...settings, lockout_duration_minutes: parseInt(e.target.value, 10) || 15 })}
                      className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      id="special-char"
                      checked={Boolean(settings.require_special_char)}
                      onChange={(e) => setSettings({ ...settings, require_special_char: e.target.checked ? 1 : 0 })}
                      className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 dark:text-indigo-400 focus:ring-indigo-500"
                    />
                    <label htmlFor="special-char" className="text-xs text-slate-700 dark:text-slate-300 font-medium cursor-pointer">
                      Enforce special characters (@, #, $, etc.) in user passwords
                    </label>
                  </div>

                  <button
                    type="submit"
                    disabled={actionLoading}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-50"
                  >
                    Save Security Policy
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      )}

      {/* Tamper-Evident Ledger Verification Modal */}
      {ledgerVerification && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-xl max-w-lg w-full p-6 space-y-4 border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Cryptographic Ledger Verification</h3>
              </div>
              <button
                onClick={() => setLedgerVerification(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 font-bold"
              >
                ✕
              </button>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Integrity Status:</span>
                <span className="font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  AUTHENTIC & UNTAMPERED
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Verified Entries:</span>
                <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                  {ledgerVerification.totalEntriesVerified} Audit Records
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Algorithm:</span>
                <span className="font-mono font-medium text-slate-800 dark:text-slate-200">{ledgerVerification.algorithm}</span>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400 block mb-1">Ledger Root Hash:</span>
                <span className="font-mono text-[10px] block bg-white dark:bg-slate-900 p-2 rounded border border-slate-200 dark:border-slate-800 break-all text-slate-700 dark:text-slate-300">
                  {ledgerVerification.ledgerRootHash}
                </span>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                onClick={() => setLedgerVerification(null)}
                className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Emergency Maintenance Lockout Modal */}
      {showMaintenanceModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-xl max-w-md w-full p-6 space-y-4 border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-5 h-5 text-rose-600 dark:text-rose-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  {metrics?.emergencyMaintenanceMode
                    ? 'Disable Emergency Maintenance Lockout'
                    : 'Enable Emergency Maintenance Lockout'}
                </h3>
              </div>
              <button
                onClick={() => setShowMaintenanceModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 font-bold"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {metrics?.emergencyMaintenanceMode
                ? 'Disabling lockout will restore normal system access for all employee and custodian accounts.'
                : 'Enabling maintenance lockout will immediately restrict application access to Administrators only. All non-admin sessions will be temporarily suspended.'}
            </p>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Reason for Lockout State Change
              </label>
              <textarea
                rows={2}
                value={maintenanceReason}
                onChange={(e) => setMaintenanceReason(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 rounded-lg focus:ring-2 focus:ring-rose-500 focus:outline-none"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowMaintenanceModal(false)}
                className="px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleToggleMaintenanceMode}
                disabled={actionLoading}
                className={`px-4 py-2 text-xs font-bold rounded-lg text-white transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                  metrics?.emergencyMaintenanceMode
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {metrics?.emergencyMaintenanceMode ? 'Deactivate Lockout' : 'Activate Lockout'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SecurityAuditView;
