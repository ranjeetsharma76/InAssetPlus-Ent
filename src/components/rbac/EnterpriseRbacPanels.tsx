import { TableLoadingPlaceholder } from '../ui/TableSkeleton.tsx';
/**
 * Enterprise RBAC Administration Panels (Wave 2C / 2D / 2E)
 *
 * Modular governance panels integrated inside the Administration Workspace:
 * - UserScopedAssignmentsModal: Multi-role / multi-company / site assignment & history
 * - RolesTemplatesPanel: System templates & custom role CRUD / cloning
 * - PermissionMatrixPanel: Interactive module-grouped 142-permission matrix
 * - AccessReviewPanel: Access review, privileged & anomaly alerts, RBAC audit ledger
 * - WorkflowDelegationsPanel: Time-limited, scope-limited Maker-Checker delegations
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  User,
  Company,
  Site,
  RbacRoleItem,
  RbacPermissionItem,
  RbacUserAssignmentItem,
  RbacWorkflowDelegationItem,
  RbacAuditEventItem,
  RbacScopeLevel,
  RbacAssignmentScopeType,
} from '../../types/inasset.ts';
import { fetchJson } from '../../lib/api.ts';
import { exportToCsv } from '../../lib/exportService.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  canManageRoles,
  hasAnyPermission,
  hasPermission,
  isGlobalAdminUser,
} from '../../lib/rbacClient.ts';
import {
  ShieldCheck,
  ShieldAlert,
  Lock,
  Plus,
  Copy,
  Trash2,
  Search,
  RefreshCw,
  CheckCircle2,
  X,
  Building2,
  MapPin,
  Clock,
  Users,
  Download,
  History,
  GitBranch,
  AlertTriangle,
  Save,
  SlidersHorizontal,
} from 'lucide-react';

// ============================================================================
// Shared Helpers
// ============================================================================

const SENSITIVITY_BADGE: Record<string, string> = {
  STANDARD:
    'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  ELEVATED:
    'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
  CRITICAL:
    'bg-rose-50 dark:bg-rose-950/50 text-rose-800 dark:text-rose-300 border-rose-200 dark:border-rose-800/70',
};

const SCOPE_BADGE: Record<string, string> = {
  GLOBAL:
    'bg-purple-50 dark:bg-purple-950/50 text-purple-800 dark:text-purple-300 border-purple-200 dark:border-purple-800/70',
  COMPANY:
    'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-800 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70',
  SITE:
    'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
  SELF:
    'bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800/70',
};

function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  return String(iso).replace('T', ' ').slice(0, 16);
}

// ============================================================================
// 1. User Scoped Role Assignments & History Modal
// ============================================================================

interface UserScopedAssignmentsModalProps {
  targetUser: { id: number; username: string; display_name: string; company_id?: number | null };
  currentUser: User | null;
  companies: Company[];
  sites: Site[];
  roles: RbacRoleItem[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}

export const UserScopedAssignmentsModal: React.FC<UserScopedAssignmentsModalProps> = ({
  targetUser,
  currentUser,
  companies,
  sites,
  roles,
  onClose,
  onChanged,
}) => {
  const [assignments, setAssignments] = useState<RbacUserAssignmentItem[]>([]);
  const [history, setHistory] = useState<RbacAuditEventItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const isGlobal = isGlobalAdminUser(currentUser);
  const canAssign = hasPermission(currentUser, 'roles.assign');
  const canRevoke = hasPermission(currentUser, 'roles.revoke');

  const activeRoles = useMemo(() => roles.filter((r) => r.is_active), [roles]);

  const [selectedRoleId, setSelectedRoleId] = useState<number>(activeRoles[0]?.id || 0);
  const [scopeType, setScopeType] = useState<RbacAssignmentScopeType>(isGlobal ? 'COMPANY' : 'COMPANY');
  const [companyId, setCompanyId] = useState<number>(targetUser.company_id || companies[0]?.id || 0);
  const [siteId, setSiteId] = useState<number>(0);
  const [effectiveUntil, setEffectiveUntil] = useState<string>('');
  const [reason, setReason] = useState<string>('Assigned via Enterprise RBAC Governance');

  const companySites = useMemo(
    () => sites.filter((s) => Number(s.company_id) === Number(companyId)),
    [sites, companyId]
  );

  useEffect(() => {
    if (scopeType === 'SITE' && companySites.length > 0 && !companySites.some((s) => s.id === siteId)) {
      setSiteId(companySites[0].id);
    }
  }, [scopeType, companySites, siteId]);

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const data = await fetchJson<{
        assignments: RbacUserAssignmentItem[];
        history: RbacAuditEventItem[];
      }>(`/api/rbac/users/${targetUser.id}/assignments`);
      setAssignments(data.assignments || []);
      setHistory(data.history || []);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to load user RBAC assignments');
    } finally {
      setLoading(false);
    }
  }, [targetUser.id]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRoleId) {
      appToast.error('Select a role template to assign.');
      return;
    }
    try {
      setSubmitting(true);
      await fetchJson('/api/rbac/assignments', {
        method: 'POST',
        body: JSON.stringify({
          user_id: targetUser.id,
          role_id: selectedRoleId,
          scope_type: scopeType,
          company_id: scopeType === 'GLOBAL' ? null : companyId || null,
          site_id: scopeType === 'SITE' ? siteId || null : null,
          effective_until: effectiveUntil ? new Date(effectiveUntil).toISOString() : null,
          reason: reason.trim() || 'Assigned via Enterprise RBAC',
        }),
      });
      appToast.success('Scoped RBAC role assignment created.');
      await loadData();
      await onChanged();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to assign role');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (assignmentId: number) => {
    try {
      setSubmitting(true);
      await fetchJson(`/api/rbac/assignments/${assignmentId}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Revoked via Enterprise RBAC Governance UI' }),
      });
      appToast.success('Role assignment revoked immediately.');
      await loadData();
      await onChanged();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to revoke assignment');
    } finally {
      setSubmitting(false);
    }
  };

  const activeAssignments = assignments.filter((a) => a.is_active && !a.revoked_at);
  const inactiveAssignments = assignments.filter((a) => !a.is_active || a.revoked_at);

  return (
    <div className="fixed inset-0 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center z-50 p-4 overflow-y-auto">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 max-w-4xl w-full p-6 shadow-2xl space-y-5 text-xs my-8">
        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
          <div>
            <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Scoped Multi-Role Access — {targetUser.display_name} (@{targetUser.username})</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Assign multiple roles across legal entities or sites. Permissions are strictly evaluated per scope and never mixed across companies.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Assign New Scoped Role Form */}
        {canAssign && (
          <form
            onSubmit={handleAssign}
            className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 space-y-3"
          >
            <div className="font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5 text-indigo-600" />
              <span>Grant Additional Scoped Role</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block font-semibold text-slate-600 dark:text-slate-400 mb-1">Role Template</label>
                <select
                  value={selectedRoleId}
                  onChange={(e) => {
                    const id = Number(e.target.value);
                    setSelectedRoleId(id);
                    const picked = activeRoles.find((r) => r.id === id);
                    if (picked?.scope_level === 'GLOBAL' && isGlobal) setScopeType('GLOBAL');
                    else if (picked?.scope_level === 'SITE') setScopeType('SITE');
                    else if (scopeType === 'GLOBAL' && picked?.scope_level !== 'GLOBAL') setScopeType('COMPANY');
                  }}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  {activeRoles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.scope_level})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-600 dark:text-slate-400 mb-1">Scope Boundary</label>
                <select
                  value={scopeType}
                  onChange={(e) => setScopeType(e.target.value as RbacAssignmentScopeType)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  {isGlobal && <option value="GLOBAL">GLOBAL (All Legal Entities)</option>}
                  <option value="COMPANY">COMPANY (Single Legal Entity)</option>
                  <option value="SITE">SITE (Specific Plant / Site)</option>
                </select>
              </div>

              {scopeType !== 'GLOBAL' && (
                <div>
                  <label className="block font-semibold text-slate-600 dark:text-slate-400 mb-1">Legal Entity</label>
                  <select
                    value={companyId}
                    onChange={(e) => setCompanyId(Number(e.target.value))}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {scopeType === 'SITE' && (
                <div>
                  <label className="block font-semibold text-slate-600 dark:text-slate-400 mb-1">Plant / Site</label>
                  <select
                    value={siteId}
                    onChange={(e) => setSiteId(Number(e.target.value))}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    {companySites.length === 0 ? (
                      <option value={0}>No sites in company</option>
                    ) : (
                      companySites.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.code} — {s.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  Expires At (Optional)
                </label>
                <input
                  type="datetime-local"
                  value={effectiveUntil}
                  onChange={(e) => setEffectiveUntil(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  Assignment Justification
                </label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Business reason for role grant"
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Assigning...' : 'Assign Scoped Role'}
              </button>
            </div>
          </form>
        )}

        {/* Active Role Assignments */}
        <div className="space-y-2">
          <h4 className="font-bold text-slate-800 dark:text-slate-200">
            Active Role Assignments ({activeAssignments.length})
          </h4>
          {loading ? (
            <TableLoadingPlaceholder label="Loading role assignments..." />
          ) : activeAssignments.length === 0 ? (
            <div className="p-4 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300">
              No active Enterprise RBAC assignments. Under deny-by-default enforcement, this user cannot access protected modules until assigned a scoped role.
            </div>
          ) : (
            <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden ap-table-scroll">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 text-[10px] font-bold uppercase text-slate-500">
                    <th className="py-2.5 px-3">Role</th>
                    <th className="py-2.5 px-3">Scope</th>
                    <th className="py-2.5 px-3">Entity / Site</th>
                    <th className="py-2.5 px-3">Validity</th>
                    <th className="py-2.5 px-3">Granted By</th>
                    {canRevoke && <th className="py-2.5 px-3 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {activeAssignments.map((a) => (
                    <tr key={a.id}>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{a.role_name}</div>
                        <div className="font-mono text-[10px] text-slate-500">{a.role_code}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${SCOPE_BADGE[a.scope_type] || ''}`}>
                          {a.scope_type}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        {a.scope_type === 'GLOBAL' ? (
                          <span className="text-purple-700 dark:text-purple-300 font-medium">All Entities</span>
                        ) : (
                          <div>
                            <div className="font-medium text-slate-800 dark:text-slate-200">
                              {a.company_code ? `${a.company_code} — ${a.company_name}` : `Company #${a.company_id}`}
                            </div>
                            {a.site_id && (
                              <div className="text-[11px] text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                                <MapPin className="w-3 h-3" />
                                {a.site_code ? `${a.site_code} — ${a.site_name}` : `Site #${a.site_id}`}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        {a.effective_until ? `Until ${formatDateTime(a.effective_until)}` : 'Standing'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                        {a.assigned_by_name || 'System'}
                      </td>
                      {canRevoke && (
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => handleRevoke(a.id)}
                            className="px-2.5 py-1 rounded border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 font-semibold cursor-pointer"
                          >
                            Revoke
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Revoked / Historical Assignments & Audit Trail */}
        {(inactiveAssignments.length > 0 || history.length > 0) && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div>
              <h5 className="font-bold text-slate-700 dark:text-slate-300 mb-2 flex items-center gap-1.5">
                <History className="w-3.5 h-3.5 text-slate-400" />
                <span>Revoked Assignments ({inactiveAssignments.length})</span>
              </h5>
              <div className="space-y-1.5 max-h-36 overflow-y-auto">
                {inactiveAssignments.length === 0 ? (
                  <p className="text-slate-400 italic">No revoked assignments.</p>
                ) : (
                  inactiveAssignments.map((a) => (
                    <div key={a.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800">
                      <div className="flex justify-between font-medium">
                        <span>{a.role_name} ({a.scope_type})</span>
                        <span className="font-mono text-[10px] text-rose-500">Revoked {formatDateTime(a.revoked_at)}</span>
                      </div>
                      {a.revocation_reason && (
                        <div className="text-[10px] text-slate-500 mt-0.5">{a.revocation_reason}</div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
            <div>
              <h5 className="font-bold text-slate-700 dark:text-slate-300 mb-2 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-slate-400" />
                <span>Recent RBAC Audit Events ({history.length})</span>
              </h5>
              <div className="space-y-1.5 max-h-36 overflow-y-auto">
                {history.length === 0 ? (
                  <p className="text-slate-400 italic">No recorded events yet.</p>
                ) : (
                  history.slice(0, 10).map((ev) => (
                    <div key={ev.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800">
                      <div className="flex justify-between">
                        <span className="font-mono font-bold text-[10px] text-indigo-600 dark:text-indigo-400">{ev.event_type}</span>
                        <span className="font-mono text-[10px] text-slate-400">{formatDateTime(ev.occurred_at)}</span>
                      </div>
                      <div className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">{ev.reason}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 2. Role Management & Templates Panel
// ============================================================================

interface RolesTemplatesPanelProps {
  currentUser: User | null;
  roles: RbacRoleItem[];
  onRefreshRoles: () => Promise<void>;
  onInspectInMatrix: (roleId: number) => void;
}

export const RolesTemplatesPanel: React.FC<RolesTemplatesPanelProps> = ({
  currentUser,
  roles,
  onRefreshRoles,
  onInspectInMatrix,
}) => {
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<string>('ALL');
  const [createOpen, setCreateOpen] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newScope, setNewScope] = useState<RbacScopeLevel>('COMPANY');
  const [busyId, setBusyId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);

  const canCreateOrEdit = canManageRoles(currentUser);
  const isGlobal = isGlobalAdminUser(currentUser);

  const filteredRoles = useMemo(() => {
    const q = search.trim().toLowerCase();
    return roles.filter((r) => {
      if (scopeFilter !== 'ALL' && r.scope_level !== scopeFilter) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.code.toLowerCase().includes(q) ||
        (r.description || '').toLowerCase().includes(q)
      );
    });
  }, [roles, search, scopeFilter]);

  const handleCreateCustomRole = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setCreating(true);
      const created = await fetchJson<{ id: number }>('/api/rbac/roles', {
        method: 'POST',
        body: JSON.stringify({
          code: newCode.trim().toUpperCase(),
          name: newName.trim(),
          description: newDescription.trim(),
          scope_level: newScope,
          permissions: ['assets.read', 'reports.read'],
        }),
      });
      appToast.success(`Custom role '${newName.trim()}' created. Configure its permissions in the Permission Matrix.`);
      setCreateOpen(false);
      setNewCode('');
      setNewName('');
      setNewDescription('');
      await onRefreshRoles();
      if (created?.id) onInspectInMatrix(created.id);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to create custom role');
    } finally {
      setCreating(false);
    }
  };

  const handleClone = async (role: RbacRoleItem) => {
    try {
      setBusyId(role.id);
      const res = await fetchJson<{ id: number; name: string }>(`/api/rbac/roles/${role.id}/clone`, {
        method: 'POST',
        body: JSON.stringify({
          name: `${role.name} (Custom Copy)`,
        }),
      });
      appToast.success(`Cloned '${role.name}' to '${res.name}'.`);
      await onRefreshRoles();
      if (res?.id) onInspectInMatrix(res.id);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to clone role');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeactivate = async (role: RbacRoleItem) => {
    try {
      setBusyId(role.id);
      await fetchJson(`/api/rbac/roles/${role.id}`, { method: 'DELETE' });
      appToast.success(`Custom role '${role.name}' deactivated.`);
      await onRefreshRoles();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to deactivate role');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            Enterprise Role Templates &amp; Custom Roles ({filteredRoles.length})
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            15 built-in least-privilege enterprise role templates plus delegated custom role definitions with protected-role guardrails.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter roles..."
              className="pl-8 pr-3 py-1.5 text-xs border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 w-44"
            />
          </div>
          <select
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
          >
            <option value="ALL">All Scopes</option>
            <option value="GLOBAL">GLOBAL</option>
            <option value="COMPANY">COMPANY</option>
            <option value="SITE">SITE</option>
            <option value="SELF">SELF</option>
          </select>
          {canCreateOrEdit && (
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Create Custom Role</span>
            </button>
          )}
        </div>
      </div>

      <div className="ap-table-scroll">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold uppercase text-slate-500">
              <th className="py-3 px-4">Role Name &amp; Code</th>
              <th className="py-3 px-4">Scope Level</th>
              <th className="py-3 px-4">Governance Type</th>
              <th className="py-3 px-4 text-center">Permissions</th>
              <th className="py-3 px-4 text-center">Assigned Users</th>
              <th className="py-3 px-4 text-center">Status</th>
              <th className="py-3 px-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {filteredRoles.map((role) => (
              <tr key={role.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/50">
                <td className="py-3 px-4 max-w-md">
                  <div className="font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                    <span>{role.name}</span>
                    {role.is_protected && (
                      <span title="Protected system role">
                        <Lock className="w-3 h-3 text-amber-500" />
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400">{role.code}</div>
                  {role.description && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-2">
                      {role.description}
                    </div>
                  )}
                </td>
                <td className="py-3 px-4">
                  <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${SCOPE_BADGE[role.scope_level] || ''}`}>
                    {role.scope_level}
                  </span>
                </td>
                <td className="py-3 px-4">
                  {role.is_system ? (
                    <span className="text-slate-600 dark:text-slate-300 font-medium">
                      System Template {role.is_protected ? '(Protected)' : ''}
                    </span>
                  ) : (
                    <span className="text-indigo-600 dark:text-indigo-400 font-semibold">Custom Role</span>
                  )}
                </td>
                <td className="py-3 px-4 text-center font-mono font-bold text-slate-800 dark:text-slate-200">
                  {role.permissions.length}
                </td>
                <td className="py-3 px-4 text-center font-mono text-slate-700 dark:text-slate-300">
                  {role.assigned_user_count ?? 0}
                </td>
                <td className="py-3 px-4 text-center">
                  {role.is_active ? (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
                      Active
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-500 border border-slate-200 dark:border-slate-700">
                      Inactive
                    </span>
                  )}
                </td>
                <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                  <button
                    type="button"
                    onClick={() => onInspectInMatrix(role.id)}
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 font-semibold cursor-pointer"
                  >
                    Permissions
                  </button>
                  {canCreateOrEdit && (
                    <button
                      type="button"
                      disabled={busyId === role.id || (!isGlobal && role.scope_level === 'GLOBAL')}
                      onClick={() => handleClone(role)}
                      title="Clone as editable custom role"
                      className="p-1.5 rounded border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-indigo-600 cursor-pointer disabled:opacity-40"
                    >
                      <Copy className="w-3.5 h-3.5 inline" />
                    </button>
                  )}
                  {canCreateOrEdit && !role.is_system && !role.is_protected && role.is_active && (
                    <button
                      type="button"
                      disabled={busyId === role.id}
                      onClick={() => handleDeactivate(role)}
                      title="Deactivate custom role"
                      className="p-1.5 rounded border border-rose-200 dark:border-rose-800 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer disabled:opacity-40"
                    >
                      <Trash2 className="w-3.5 h-3.5 inline" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {createOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 max-w-md w-full p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">Create Custom Enterprise Role</h4>
              <button type="button" onClick={() => setCreateOpen(false)} className="text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateCustomRole} className="space-y-3">
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Role Code *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. REGIONAL_TAX_REVIEWER"
                  value={newCode}
                  onChange={(e) => setNewCode(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono uppercase bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Display Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Regional Tax Reviewer"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Default Scope Level</label>
                <select
                  value={newScope}
                  onChange={(e) => setNewScope(e.target.value as RbacScopeLevel)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  {isGlobal && <option value="GLOBAL">GLOBAL</option>}
                  <option value="COMPANY">COMPANY</option>
                  <option value="SITE">SITE</option>
                  <option value="SELF">SELF</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Description</label>
                <textarea
                  rows={2}
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Describe intended operational or governance responsibilities..."
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer disabled:opacity-50"
                >
                  {creating ? 'Creating...' : 'Create & Configure Permissions'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 3. Interactive Module-Grouped Permission Matrix Panel
// ============================================================================

interface PermissionMatrixPanelProps {
  currentUser: User | null;
  roles: RbacRoleItem[];
  permissions: RbacPermissionItem[];
  initialRoleId?: number | null;
  onRefreshRoles: () => Promise<void>;
}

export const PermissionMatrixPanel: React.FC<PermissionMatrixPanelProps> = ({
  currentUser,
  roles,
  permissions,
  initialRoleId,
  onRefreshRoles,
}) => {
  const [selectedRoleId, setSelectedRoleId] = useState<number>(initialRoleId || roles[0]?.id || 0);
  const [draftPerms, setDraftPerms] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [moduleFilter, setModuleFilter] = useState('ALL');
  const [sensitivityFilter, setSensitivityFilter] = useState('ALL');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (initialRoleId && roles.some((r) => r.id === initialRoleId)) {
      setSelectedRoleId(initialRoleId);
    } else if (!selectedRoleId && roles.length > 0) {
      setSelectedRoleId(roles[0].id);
    }
  }, [initialRoleId, roles, selectedRoleId]);

  const selectedRole = useMemo(
    () => roles.find((r) => r.id === selectedRoleId) || null,
    [roles, selectedRoleId]
  );

  useEffect(() => {
    if (selectedRole) {
      setDraftPerms(new Set(selectedRole.permissions));
    }
  }, [selectedRole]);

  const isGlobal = isGlobalAdminUser(currentUser);
  const canEditSelectedRole = Boolean(
    selectedRole &&
      canManageRoles(currentUser) &&
      (!selectedRole.is_protected || isGlobal)
  );

  const isDirty = useMemo(() => {
    if (!selectedRole) return false;
    if (draftPerms.size !== selectedRole.permissions.length) return true;
    return selectedRole.permissions.some((p) => !draftPerms.has(p));
  }, [selectedRole, draftPerms]);

  const modules = useMemo(
    () => Array.from(new Set(permissions.map((p) => p.module))).sort(),
    [permissions]
  );

  const groupedPermissions = useMemo(() => {
    const q = search.trim().toLowerCase();
    const groups = new Map<string, RbacPermissionItem[]>();
    for (const p of permissions) {
      if (moduleFilter !== 'ALL' && p.module !== moduleFilter) continue;
      if (sensitivityFilter !== 'ALL' && p.sensitivity !== sensitivityFilter) continue;
      if (
        q &&
        !p.code.toLowerCase().includes(q) &&
        !p.name.toLowerCase().includes(q) &&
        !p.module.toLowerCase().includes(q)
      ) {
        continue;
      }
      if (!groups.has(p.module)) groups.set(p.module, []);
      groups.get(p.module)!.push(p);
    }
    return Array.from(groups.entries());
  }, [permissions, search, moduleFilter, sensitivityFilter]);

  const togglePermission = (code: string) => {
    if (!canEditSelectedRole) return;
    setDraftPerms((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const handleSave = async () => {
    if (!selectedRole) return;
    try {
      setSaving(true);
      await fetchJson(`/api/rbac/roles/${selectedRole.id}`, {
        method: 'PUT',
        body: JSON.stringify({ permissions: Array.from(draftPerms).sort() }),
      });
      appToast.success(`Updated permissions for '${selectedRole.name}'. All active sessions refreshed.`);
      await onRefreshRoles();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to save role permissions');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs flex items-center justify-between gap-3 flex-wrap text-xs">
        <div className="flex items-center gap-3 flex-wrap">
          <div>
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Inspect / Configure Role</label>
            <select
              value={selectedRoleId}
              onChange={(e) => setSelectedRoleId(Number(e.target.value))}
              className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold min-w-[240px]"
            >
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} ({r.scope_level}) — {r.permissions.length} perms
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Module</label>
            <select
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
            >
              <option value="ALL">All Modules ({modules.length})</option>
              {modules.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Sensitivity</label>
            <select
              value={sensitivityFilter}
              onChange={(e) => setSensitivityFilter(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
            >
              <option value="ALL">All Tiers</option>
              <option value="STANDARD">STANDARD</option>
              <option value="ELEVATED">ELEVATED</option>
              <option value="CRITICAL">CRITICAL</option>
            </select>
          </div>
          <div>
            <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">Search</label>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="e.g. closes.approve"
              className="px-2.5 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 w-44"
            />
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 font-mono font-semibold text-slate-700 dark:text-slate-300">
            {draftPerms.size} / {permissions.length} Granted
          </span>
          {canEditSelectedRole && isDirty && (
            <button
              type="button"
              disabled={saving}
              onClick={handleSave}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-semibold cursor-pointer disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : 'Save Role Matrix'}</span>
            </button>
          )}
        </div>
      </div>

      {selectedRole?.is_protected && !isGlobal && (
        <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-amber-800 dark:text-amber-300 text-xs flex items-center gap-2">
          <Lock className="w-4 h-4 shrink-0" />
          <span>
            <strong>{selectedRole.name}</strong> is a protected system role. Clone it into a custom role to customize non-critical permissions within your delegated ceiling.
          </span>
        </div>
      )}

      <div className="space-y-4">
        {groupedPermissions.map(([moduleName, perms]) => {
          const grantedInModule = perms.filter((p) => draftPerms.has(p.code)).length;
          return (
            <div
              key={moduleName}
              className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-xs"
            >
              <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                <span className="font-bold text-slate-900 dark:text-slate-100">{moduleName}</span>
                <span className="font-mono text-[11px] text-slate-500">
                  {grantedInModule} / {perms.length} enabled
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:gap-px bg-slate-100 dark:bg-slate-800">
                {perms.map((p) => {
                  const checked = draftPerms.has(p.code);
                  const disabled = !canEditSelectedRole || (!isGlobal && !p.grantable_by_current_user);
                  return (
                    <label
                      key={p.code}
                      className={`flex items-start gap-3 p-3 bg-white dark:bg-slate-900 text-xs ${
                        disabled ? 'opacity-75 cursor-not-allowed' : 'cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => togglePermission(p.code)}
                        className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">{p.name}</span>
                          <span className={`px-1.5 py-0.2 rounded border text-[9px] font-bold ${SENSITIVITY_BADGE[p.sensitivity] || ''}`}>
                            {p.sensitivity}
                          </span>
                          {p.requires_maker_checker && (
                            <span className="px-1.5 py-0.2 rounded border text-[9px] font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70">
                              MAKER-CHECKER
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[10px] text-slate-500 mt-0.5">{p.code}</div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{p.description}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ============================================================================
// 4. Access Review & RBAC Audit Panel
// ============================================================================

export const AccessReviewPanel: React.FC = () => {
  const [review, setReview] = useState<any | null>(null);
  const [auditEvents, setAuditEvents] = useState<RbacAuditEventItem[]>([]);
  const [subView, setSubView] = useState<'all' | 'privileged' | 'anomalies' | 'audit'>('all');
  const [loading, setLoading] = useState(true);

  const loadReview = useCallback(async () => {
    try {
      setLoading(true);
      const [rev, events] = await Promise.all([
        fetchJson<any>('/api/rbac/access-review'),
        fetchJson<RbacAuditEventItem[]>('/api/rbac/audit-events?limit=150').catch(() => []),
      ]);
      setReview(rev);
      setAuditEvents(Array.isArray(events) ? events : []);
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to load access review');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadReview();
  }, [loadReview]);

  const rowsToDisplay = useMemo(() => {
    if (!review) return [];
    if (subView === 'privileged') return review.privilegedAssignments || [];
    if (subView === 'anomalies') return review.invalidOrInactiveAssignments || [];
    return (review.assignments || []).filter((a: any) => a.is_active && !a.revoked_at);
  }, [review, subView]);

  return (
    <div className="space-y-4 text-xs">
      {/* KPI Cards */}
      <div className="ap-kpi-grid gap-3">
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
          <div className="text-[10px] font-bold uppercase text-slate-500">Active Grants</div>
          <div className="text-xl font-bold text-slate-900 dark:text-slate-100 font-mono mt-1">
            {review?.summary?.activeAssignments ?? '—'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
          <div className="text-[10px] font-bold uppercase text-slate-500">Privileged Access</div>
          <div className="text-xl font-bold text-purple-700 dark:text-purple-400 font-mono mt-1">
            {review?.summary?.privilegedAssignments ?? '—'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
          <div className="text-[10px] font-bold uppercase text-slate-500">Inactive / Expired</div>
          <div className="text-xl font-bold text-amber-600 dark:text-amber-400 font-mono mt-1">
            {review?.summary?.invalidOrInactiveAssignments ?? '—'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
          <div className="text-[10px] font-bold uppercase text-slate-500">Unassigned Users</div>
          <div className="text-xl font-bold text-rose-600 dark:text-rose-400 font-mono mt-1">
            {review?.summary?.usersWithoutActiveRoles ?? '—'}
          </div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
          <div className="text-[10px] font-bold uppercase text-slate-500">RBAC Audit Events</div>
          <div className="text-xl font-bold text-indigo-600 dark:text-indigo-400 font-mono mt-1">
            {auditEvents.length}
          </div>
        </div>
      </div>

      {/* Sub-navigation & Export */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div className="p-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            {(['all', 'privileged', 'anomalies', 'audit'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setSubView(tab)}
                className={`px-3 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                  subView === tab
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                {tab === 'all' && 'Active Access Grants'}
                {tab === 'privileged' && 'Privileged Assignments'}
                {tab === 'anomalies' && 'Anomalies & Inactive'}
                {tab === 'audit' && 'RBAC Governance Audit Log'}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadReview}
              className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => {
                exportToCsv(
                  'AssetPlus_Enterprise_RBAC_Access_Review',
                  [
                    { header: 'Username', accessor: (r: any) => r.username },
                    { header: 'Display Name', accessor: (r: any) => r.display_name },
                    { header: 'Role Code', accessor: (r: any) => r.role_code },
                    { header: 'Role Name', accessor: (r: any) => r.role_name },
                    { header: 'Scope', accessor: (r: any) => r.scope_type },
                    { header: 'Company', accessor: (r: any) => r.company_name || 'GLOBAL' },
                    { header: 'Site', accessor: (r: any) => r.site_name || '' },
                    { header: 'Status', accessor: (r: any) => (r.is_active && !r.revoked_at ? 'ACTIVE' : 'INACTIVE') },
                  ],
                  review?.assignments || []
                );
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <Download className="w-3.5 h-3.5 text-emerald-600" />
              <span>Export Review CSV</span>
            </button>
          </div>
        </div>

        {subView === 'audit' ? (
          <div className="ap-table-scroll">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 text-[10px] font-bold uppercase text-slate-500">
                  <th className="py-2.5 px-4">Timestamp</th>
                  <th className="py-2.5 px-4">Event</th>
                  <th className="py-2.5 px-4">Actor</th>
                  <th className="py-2.5 px-4">Target / Role</th>
                  <th className="py-2.5 px-4">Decision</th>
                  <th className="py-2.5 px-4">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {auditEvents.map((ev) => (
                  <tr key={ev.id}>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                      {formatDateTime(ev.occurred_at)}
                    </td>
                    <td className="py-2.5 px-4 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                      {ev.event_type}
                    </td>
                    <td className="py-2.5 px-4">{ev.actor_name || ev.actor_username || 'System'}</td>
                    <td className="py-2.5 px-4">
                      {ev.target_user_name || ev.target_username || ''}
                      {ev.role_name ? ` · ${ev.role_name}` : ''}
                    </td>
                    <td className="py-2.5 px-4">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          ev.decision === 'DENY'
                            ? 'bg-rose-100 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300'
                            : ev.decision === 'OVERRIDE'
                            ? 'bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300'
                            : 'bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {ev.decision || 'CHANGE'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300 max-w-md">{ev.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="ap-table-scroll">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 text-[10px] font-bold uppercase text-slate-500">
                  <th className="py-2.5 px-4">User</th>
                  <th className="py-2.5 px-4">Assigned Role</th>
                  <th className="py-2.5 px-4">Scope</th>
                  <th className="py-2.5 px-4">Company / Site</th>
                  <th className="py-2.5 px-4">Expiry</th>
                  <th className="py-2.5 px-4 text-center">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {rowsToDisplay.map((r: any) => (
                  <tr key={r.id}>
                    <td className="py-2.5 px-4">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">{r.display_name}</div>
                      <div className="font-mono text-[10px] text-slate-500">@{r.username}</div>
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="font-semibold text-slate-800 dark:text-slate-200">{r.role_name}</div>
                      <div className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400">{r.role_code}</div>
                    </td>
                    <td className="py-2.5 px-4">
                      <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${SCOPE_BADGE[r.scope_type] || ''}`}>
                        {r.scope_type}
                      </span>
                    </td>
                    <td className="py-2.5 px-4">
                      {r.scope_type === 'GLOBAL'
                        ? 'All Legal Entities'
                        : `${r.company_code || r.company_id}${r.site_name ? ` / ${r.site_name}` : ''}`}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-500">
                      {r.effective_until ? formatDateTime(r.effective_until) : 'Standing'}
                    </td>
                    <td className="py-2.5 px-4 text-center">
                      {r.is_active && !r.revoked_at && !r.is_expired ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
                          Active
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                          {r.is_expired ? 'Expired' : 'Revoked / Inactive'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {subView === 'anomalies' && review?.usersWithoutActiveRoles?.length > 0 && (
          <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-amber-50/50 dark:bg-amber-950/20">
            <div className="font-bold text-amber-800 dark:text-amber-300 flex items-center gap-1.5 mb-2">
              <AlertTriangle className="w-4 h-4" />
              <span>Users Without Any Active Enterprise RBAC Role ({review.usersWithoutActiveRoles.length})</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {review.usersWithoutActiveRoles.map((u: any) => (
                <span
                  key={u.id}
                  className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800 font-mono text-[11px]"
                >
                  @{u.username} ({u.display_name})
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 5. Wave 2D Workflow Delegations Panel
// ============================================================================

interface WorkflowDelegationsPanelProps {
  currentUser: User | null;
  companies: Company[];
  sites: Site[];
  permissions: RbacPermissionItem[];
}

export const WorkflowDelegationsPanel: React.FC<WorkflowDelegationsPanelProps> = ({
  currentUser,
  companies,
  sites,
  permissions,
}) => {
  const [delegations, setDelegations] = useState<RbacWorkflowDelegationItem[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const makerCheckerPerms = useMemo(
    () => permissions.filter((p) => p.requires_maker_checker),
    [permissions]
  );

  const [delegateUserId, setDelegateUserId] = useState<number>(0);
  const [permCode, setPermCode] = useState<string>('closes.approve');
  const [scopeType, setScopeType] = useState<'COMPANY' | 'SITE'>('COMPANY');
  const [companyId, setCompanyId] = useState<number>(companies[0]?.id || 0);
  const [siteId, setSiteId] = useState<number>(0);
  const [validFrom, setValidFrom] = useState<string>(() => new Date().toISOString().slice(0, 16));
  const [validUntil, setValidUntil] = useState<string>(() =>
    new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16)
  );
  const [reason, setReason] = useState<string>('');

  const canManageDelegations = hasAnyPermission(currentUser, ['workflow.delegation.manage', 'roles.assign']);

  const companySites = useMemo(
    () => sites.filter((s) => Number(s.company_id) === Number(companyId)),
    [sites, companyId]
  );

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const [dels, userList] = await Promise.all([
        fetchJson<RbacWorkflowDelegationItem[]>('/api/rbac/workflow-delegations'),
        fetchJson<any[]>('/api/master/users').catch(() => []),
      ]);
      setDelegations(Array.isArray(dels) ? dels : []);
      const activeUsers = (Array.isArray(userList) ? userList : []).filter(
        (u) => u.is_active !== 0 && u.id !== currentUser?.id
      );
      setUsers(activeUsers);
      if (activeUsers.length > 0 && !delegateUserId) {
        setDelegateUserId(activeUsers[0].id);
      }
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to load workflow delegations');
    } finally {
      setLoading(false);
    }
  }, [currentUser?.id, delegateUserId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSubmitting(true);
      await fetchJson('/api/rbac/workflow-delegations', {
        method: 'POST',
        body: JSON.stringify({
          delegate_user_id: delegateUserId,
          permission_code: permCode,
          scope_type: scopeType,
          company_id: companyId,
          site_id: scopeType === 'SITE' ? siteId || null : null,
          valid_from: new Date(validFrom).toISOString(),
          valid_until: new Date(validUntil).toISOString(),
          reason: reason.trim(),
        }),
      });
      appToast.success('Time-limited workflow delegation created and audited.');
      setReason('');
      await loadData();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to create workflow delegation');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (id: number) => {
    try {
      setSubmitting(true);
      await fetchJson(`/api/rbac/workflow-delegations/${id}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Revoked via Enterprise RBAC Governance UI' }),
      });
      appToast.success('Workflow delegation revoked immediately.');
      await loadData();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to revoke delegation');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      {canManageDelegations && (
        <form
          onSubmit={handleCreate}
          className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs space-y-3"
        >
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>Create Time-Limited Approval Delegation (Maker-Checker Protected)</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Delegate an approval permission you directly hold for a bounded time window and company/site scope. Delegates still cannot self-approve records they initiated.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Delegate To User *</label>
              <select
                value={delegateUserId}
                onChange={(e) => setDelegateUserId(Number(e.target.value))}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              >
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.display_name} (@{u.username})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Approval Permission *</label>
              <select
                value={permCode}
                onChange={(e) => setPermCode(e.target.value)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono"
              >
                {makerCheckerPerms.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.code} — {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Company Scope *</label>
              <select
                value={companyId}
                onChange={(e) => setCompanyId(Number(e.target.value))}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              >
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.code} — {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Scope Boundary</label>
              <select
                value={scopeType}
                onChange={(e) => setScopeType(e.target.value as 'COMPANY' | 'SITE')}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              >
                <option value="COMPANY">COMPANY-WIDE</option>
                <option value="SITE">SITE-ONLY</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
            {scopeType === 'SITE' && (
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Target Site *</label>
                <select
                  value={siteId}
                  onChange={(e) => setSiteId(Number(e.target.value))}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                >
                  {companySites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Valid From *</label>
              <input
                type="datetime-local"
                required
                value={validFrom}
                onChange={(e) => setValidFrom(e.target.value)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              />
            </div>
            <div>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Valid Until *</label>
              <input
                type="datetime-local"
                required
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
                className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
              />
            </div>
            <div className={scopeType === 'SITE' ? '' : 'lg:col-span-2'}>
              <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Business Reason (min 10 chars) *
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  minLength={10}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Finance controller annual leave coverage"
                  className="flex-1 p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                />
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-semibold cursor-pointer whitespace-nowrap disabled:opacity-50"
                >
                  {submitting ? 'Saving...' : 'Grant Delegation'}
                </button>
              </div>
            </div>
          </div>
        </form>
      )}

      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            Workflow Delegations Register ({delegations.length})
          </h4>
          <button
            type="button"
            onClick={loadData}
            className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg font-semibold cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        <div className="ap-table-scroll">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-800/60 text-[10px] font-bold uppercase text-slate-500">
                <th className="py-2.5 px-4">Delegator → Delegate</th>
                <th className="py-2.5 px-4">Permission</th>
                <th className="py-2.5 px-4">Scope</th>
                <th className="py-2.5 px-4">Effective Window</th>
                <th className="py-2.5 px-4">Reason</th>
                <th className="py-2.5 px-4 text-center">Status</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {delegations.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">
                    No workflow approval delegations recorded.
                  </td>
                </tr>
              ) : (
                delegations.map((d) => {
                  const expired = Date.parse(d.valid_until) < Date.now();
                  const active = d.is_active && !d.revoked_at && !expired;
                  return (
                    <tr key={d.id}>
                      <td className="py-2.5 px-4">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {d.delegator_name || `@${d.delegator_username}`} → {d.delegate_name || `@${d.delegate_username}`}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                        {d.permission_code}
                      </td>
                      <td className="py-2.5 px-4">
                        <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${SCOPE_BADGE[d.scope_type] || ''}`}>
                          {d.company_code || d.company_id}{d.site_name ? ` / ${d.site_name}` : ''}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        {formatDateTime(d.valid_from)} → {formatDateTime(d.valid_until)}
                      </td>
                      <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300 max-w-xs">{d.reason}</td>
                      <td className="py-2.5 px-4 text-center">
                        {active ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
                            Active
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-500 border border-slate-200 dark:border-slate-700">
                            {d.revoked_at ? 'Revoked' : 'Expired'}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right">
                        {active && (
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => handleRevoke(d.id)}
                            className="px-2.5 py-1 rounded border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 font-semibold cursor-pointer"
                          >
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
