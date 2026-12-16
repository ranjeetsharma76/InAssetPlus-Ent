import React, { useState, useEffect } from 'react';
import { User, Company, Employee, RoleCode, InAssetAppId, Site, RbacRoleItem } from '../types/inasset.ts';
import { fetchJson } from '../lib/api.ts';
import { exportToCsv } from '../lib/exportService.ts';
import { HUB_APPS, HUB_APP_MAP, getDefaultAppAccessForRole } from '../lib/hubApps.ts';
import { canManageUsers, isGlobalAdminUser } from '../lib/rbacClient.ts';
import {
  ShieldCheck,
  UserPlus,
  Edit,
  Download,
  CheckCircle2,
  Lock,
  Building2,
  Users,
  X,
  Network,
  KeyRound,
  Eye,
  EyeOff,
  Mail,
  Layers,
} from 'lucide-react';

interface RbacManagementTabProps {
  currentUser: User | null;
  companies: Company[];
  sites?: Site[];
  employees: Employee[];
  rbacRoles?: RbacRoleItem[];
  onRefreshMasterData: () => Promise<void>;
  onOpenScopedRoles?: (user: any) => void;
  activeSection?: 'all' | 'users' | 'matrix';
}

const RBAC_MATRIX: Array<{
  hubApp: InAssetAppId;
  module: string;
  capability: string;
  Administrator: string;
  Finance: string;
  AssetManager: string;
  Viewer: string;
}> = [
  {
    hubApp: 'itam',
    module: 'ITAM — Hardware (HAM) & Software (SAM)',
    capability: 'OS/firmware/IP/MAC inventory, license seat compliance, reclamation, onboarding/offboarding & IT tickets',
    Administrator: 'FULL',
    Finance: 'BY APP ACCESS',
    AssetManager: 'FULL',
    Viewer: 'READ',
  },
  {
    hubApp: 'eam',
    module: 'EAM — Facilities, Machinery, PM & Spare Parts',
    capability: 'Parent-child asset hierarchy, PM work orders, technician dispatch, meter readings, spare parts & RMA/recalls',
    Administrator: 'FULL',
    Finance: 'BY APP ACCESS',
    AssetManager: 'FULL',
    Viewer: 'READ',
  },
  {
    hubApp: 'operations',
    module: 'Operations Dashboard & Analytics',
    capability: 'Fleet KPIs, category & lifecycle charts, urgency alerts & exports',
    Administrator: 'FULL',
    Finance: 'BY APP ACCESS',
    AssetManager: 'FULL',
    Viewer: 'READ',
  },
  {
    hubApp: 'operations',
    module: 'Asset Register & Catalog',
    capability: 'Register assets, bulk CSV import, approved catalog models, QR cards',
    Administrator: 'FULL',
    Finance: 'READ (Valuation)',
    AssetManager: 'FULL',
    Viewer: 'READ',
  },
  {
    hubApp: 'operations',
    module: 'Custody, Maintenance & Physical Audits',
    capability: 'Issue/transfer/return custody, workshop servicing, EOL alerts & verification campaigns',
    Administrator: 'FULL',
    Finance: 'BY APP ACCESS',
    AssetManager: 'FULL',
    Viewer: 'READ',
  },
  {
    hubApp: 'finance',
    module: 'Finance Dashboard & Four-Way Gate',
    capability: 'Capitalization analytics, SLM vs WDV breakdown & statutory reconciliation gate',
    Administrator: 'FULL',
    Finance: 'FULL',
    AssetManager: 'BY APP ACCESS',
    Viewer: 'READ',
  },
  {
    hubApp: 'finance',
    module: 'Book Schedules (SLM/WDV) & Income Tax (Sec 32)',
    capability: 'Configure depreciation profiles, period schedules & block-of-assets tax WDV',
    Administrator: 'FULL',
    Finance: 'FULL',
    AssetManager: 'RESTRICTED',
    Viewer: 'READ',
  },
  {
    hubApp: 'finance',
    module: 'Financial Year Close (Maker-Checker)',
    capability: 'Initiate close, post audit adjustments, submit & approve immutable period locks',
    Administrator: 'FULL (Maker/Checker)',
    Finance: 'FULL (Maker/Checker)',
    AssetManager: 'RESTRICTED',
    Viewer: 'READ',
  },
  {
    hubApp: 'finance',
    module: 'Disposal P&L & Employee IT Buyback',
    capability: 'Derecognition gain/loss postings, scrap proceeds & IT buyback settlement',
    Administrator: 'FULL',
    Finance: 'FULL (Sign-Off)',
    AssetManager: 'INITIATE',
    Viewer: 'READ',
  },
  {
    hubApp: 'admin',
    module: 'Users, Roles & Hub App Entitlements',
    capability: 'Provision accounts, configure AD/SSO & grant/revoke per-user Hub apps',
    Administrator: 'FULL',
    Finance: 'RESTRICTED',
    AssetManager: 'RESTRICTED',
    Viewer: 'RESTRICTED',
  },
  {
    hubApp: 'admin',
    module: 'Master Data & Legal Entities',
    capability: 'Manage legal entities, sites, departments, employees, categories & vendors',
    Administrator: 'FULL (Global)',
    Finance: 'RESTRICTED',
    AssetManager: 'RESTRICTED',
    Viewer: 'RESTRICTED',
  },
  {
    hubApp: 'admin',
    module: 'Security, Audit Ledger & Backup Recovery',
    capability: 'Verify Merkle chain, terminate sessions, lockout & WAL snapshot backup/restore',
    Administrator: 'FULL (Elevated)',
    Finance: 'RESTRICTED',
    AssetManager: 'RESTRICTED',
    Viewer: 'RESTRICTED',
  },
  {
    hubApp: 'portal',
    module: 'Employee Self-Service Portal',
    capability: 'Self-confirm assigned assets during verification cycles & inspect personal custody',
    Administrator: 'FULL',
    Finance: 'FULL (Self)',
    AssetManager: 'FULL (Self)',
    Viewer: 'FULL (Self)',
  },
];

export const RbacManagementTab: React.FC<RbacManagementTabProps> = ({
  currentUser,
  companies,
  sites = [],
  employees,
  rbacRoles = [],
  onRefreshMasterData,
  onOpenScopedRoles,
  activeSection = 'all',
}) => {
  const [users, setUsers] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<any | null>(null);
  // A-03: administrator reset of a user's two-step verification (lost phone)
  const [mfaResetStage, setMfaResetStage] = useState<'idle' | 'confirm' | 'busy'>('idle');
  const [mfaResetMessage, setMfaResetMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [resetCodeBusy, setResetCodeBusy] = useState(false);
  const [resetCodeAlsoMfa, setResetCodeAlsoMfa] = useState(false);
  const [resetCodeResult, setResetCodeResult] = useState<{ ok: boolean; code?: string; expiresAt?: string; text?: string } | null>(null);

  // Form state
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [roleCode, setRoleCode] = useState<RoleCode>('AssetManager');
  const [rbacRoleCode, setRbacRoleCode] = useState<string>('ASSET_MANAGER');
  const [rbacScopeType, setRbacScopeType] = useState<'GLOBAL' | 'COMPANY' | 'SITE'>('COMPANY');
  const [rbacSiteId, setRbacSiteId] = useState<number>(0);
  const [subRole, setSubRole] = useState('Manager');
  const [companyId, setCompanyId] = useState<number>(companies[0]?.id || 1);
  const [employeeId, setEmployeeId] = useState<string>('');
  const [password, setPassword] = useState('');
  const [mustChangePassword, setMustChangePassword] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [connectToAd, setConnectToAd] = useState(false);
  const [adDomain, setAdDomain] = useState('CORP.ASSETPLUS.LOCAL');
  const [adUpn, setAdUpn] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [appAccess, setAppAccess] = useState<InAssetAppId[]>(['itam', 'eam', 'operations', 'portal']);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const isAdmin = canManageUsers(currentUser);
  const isGlobalAdmin = isGlobalAdminUser(currentUser);

  const loadUsers = async () => {
    try {
      setLoading(true);
      const data = await fetchJson<any[]>('/api/master/users');
      setUsers(data || []);
    } catch (err) {
      console.error('Failed to load users', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUsers();
  }, []);

  const handleOpenAdd = () => {
    setEditingUser(null);
    setUsername('');
    setDisplayName('');
    setEmail('');
    setRoleCode('AssetManager');
    setRbacRoleCode('ASSET_MANAGER');
    setRbacScopeType('COMPANY');
    setRbacSiteId(0);
    setSubRole('Manager');
    setCompanyId(companies[0]?.id || 1);
    setEmployeeId('');
    setPassword('');
    setMustChangePassword(true);
    setConnectToAd(false);
    setAdDomain('CORP.ASSETPLUS.LOCAL');
    setAdUpn('');
    setIsActive(true);
    setAppAccess(getDefaultAppAccessForRole('AssetManager'));
    setFormError(null);
    setIsModalOpen(true);
  };

  const handleOpenEdit = (u: any) => {
    setEditingUser(u);
    setMfaResetStage('idle');
    setMfaResetMessage(null);
    setResetCodeResult(null);
    setResetCodeAlsoMfa(false);
    setUsername(u.username);
    setDisplayName(u.display_name);
    setEmail(u.email || '');
    setRoleCode(u.role_code);
    setSubRole(u.sub_role || (u.role_code === 'Finance' ? (u.username.includes('checker') ? 'Checker' : 'Maker') : ''));
    setCompanyId(u.company_id || companies[0]?.id || 1);
    setEmployeeId(u.employee_id ? String(u.employee_id) : '');
    setPassword(''); // leave blank to keep unchanged
    setMustChangePassword(Boolean(u.must_change_password));
    setConnectToAd(u.auth_provider === 'ACTIVE_DIRECTORY' || Boolean(u.ad_upn));
    setAdDomain(u.ad_domain || 'CORP.INTEVAPRODUCTS.COM');
    setAdUpn(u.ad_upn || '');
    setIsActive(u.is_active !== 0);
    setAppAccess(
      Array.isArray(u.app_access) && u.app_access.length > 0
        ? u.app_access
        : getDefaultAppAccessForRole(u.role_code)
    );
    setFormError(null);
    setIsModalOpen(true);
  };

  const handleRoleChange = (newRole: RoleCode) => {
    setRoleCode(newRole);
    setAppAccess(getDefaultAppAccessForRole(newRole));
    if (newRole === 'Finance') {
      setSubRole('Maker');
    } else if (newRole === 'Administrator') {
      setSubRole('SuperAdmin');
    } else if (newRole === 'AssetManager') {
      setSubRole('Manager');
    } else {
      setSubRole('Auditor');
    }
  };

  const handleToggleAppAccess = (appId: InAssetAppId) => {
    if (roleCode === 'Administrator' && appId === 'admin') return;
    setAppAccess((prev) => {
      const exists = prev.includes(appId);
      if (exists) {
        const next = prev.filter((id) => id !== appId);
        return next.length > 0 ? next : prev;
      }
      return [...prev, appId];
    });
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!editingUser && !password.trim()) {
      setFormError('Please provide an initial account password');
      return;
    }

    try {
      setSaving(true);
      const payload: any = {
        display_name: displayName.trim(),
        role_code: roleCode,
        sub_role: subRole || null,
        company_id: (editingUser ? roleCode === 'Administrator' : rbacScopeType === 'GLOBAL') ? null : companyId,
        employee_id: employeeId ? Number(employeeId) : null,
        email: email.trim() || undefined,
        auth_provider: connectToAd ? 'ACTIVE_DIRECTORY' : 'LOCAL',
        ad_domain: connectToAd ? adDomain.trim() : null,
        ad_upn: connectToAd ? (adUpn.trim() || `${username.trim().toLowerCase()}@corp.assetplus.local`) : null,
        is_active: isActive ? 1 : 0,
        app_access: appAccess,
      };

      if (!editingUser && rbacRoleCode) {
        payload.rbac_role_code = rbacRoleCode;
        payload.rbac_scope_type = rbacScopeType;
        payload.rbac_site_id = rbacScopeType === 'SITE' && rbacSiteId ? rbacSiteId : null;
      }

      if (password.trim()) {
        payload.password = password.trim();
        payload.must_change_password = mustChangePassword;
      } else if (!editingUser) {
        payload.must_change_password = mustChangePassword;
      } else if (!connectToAd) {
        payload.must_change_password = mustChangePassword;
      }

      if (editingUser) {
        await fetchJson(`/api/master/users/${editingUser.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        payload.username = username.trim().toLowerCase();
        await fetchJson('/api/master/users', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }

      setIsModalOpen(false);
      await loadUsers();
      await onRefreshMasterData();
    } catch (err: any) {
      setFormError(err.message || 'Failed to save application user');
    } finally {
      setSaving(false);
    }
  };

  const renderBadge = (val: string) => {
    if (val.startsWith('FULL')) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/70">
          <CheckCircle2 className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
          {val}
        </span>
      );
    }
    if (val.startsWith('WRITE') || val.startsWith('INITIATE') || val.startsWith('UPLOAD')) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70">
          <CheckCircle2 className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
          {val}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-800">
        <Lock className="w-2.5 h-2.5 text-slate-400" />
        {val}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Section 1: System Users Directory */}
      {(activeSection === 'all' || activeSection === 'users') && (
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/70 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <Users className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Application Management Users & RBAC Directory ({users.length})</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Provision administrative accounts, assign passwords, configure Active Directory / SSO connections, and set operational scopes.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                exportToCsv(
                  'InAsset_Application_Management_Users',
                  [
                    { header: 'User ID', accessor: (u: any) => u.id },
                    { header: 'Username', accessor: (u: any) => u.username },
                    { header: 'Display Name', accessor: (u: any) => u.display_name },
                    { header: 'Email', accessor: (u: any) => u.email || '' },
                    { header: 'RBAC Role', accessor: (u: any) => u.role_code },
                    { header: 'Sub-Role', accessor: (u: any) => u.sub_role || '' },
                    {
                      header: 'Hub Applications',
                      accessor: (u: any) =>
                        (Array.isArray(u.app_access) && u.app_access.length > 0
                          ? u.app_access
                          : getDefaultAppAccessForRole(u.role_code)
                        ).join(', '),
                    },
                    { header: 'Auth Provider', accessor: (u: any) => u.auth_provider || 'LOCAL' },
                    { header: 'AD Domain', accessor: (u: any) => u.ad_domain || '' },
                    { header: 'Assigned Company', accessor: (u: any) => u.company_name || 'Global' },
                    { header: 'Status', accessor: (u: any) => (u.is_active === 0 ? 'INACTIVE' : 'ACTIVE') },
                  ],
                  users
                );
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-lg text-xs font-semibold shadow-2xs cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Export Users (CSV)</span>
            </button>

            {isAdmin && (
              <button
                onClick={handleOpenAdd}
                className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 text-white hover:bg-indigo-700 rounded-lg text-xs font-semibold shadow-xs cursor-pointer"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Add Management User</span>
              </button>
            )}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">
                <th className="py-3 px-4">User & Username</th>
                <th className="py-3 px-4">Role & Sub-Role</th>
                <th className="py-3 px-4">Hub App Entitlements</th>
                <th className="py-3 px-4">Authentication / Directory</th>
                <th className="py-3 px-4">Assigned Entity</th>
                <th className="py-3 px-4">Linked Custodian</th>
                <th className="py-3 px-4 text-center">Status</th>
                {isAdmin && <th className="py-3 px-4 text-center">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    Loading application management users...
                  </td>
                </tr>
              ) : (
                users.map((u) => {
                  const isAd = u.auth_provider === 'ACTIVE_DIRECTORY' || Boolean(u.ad_upn);
                  return (
                    <tr key={u.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/70 transition">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{u.display_name}</div>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className="font-mono text-indigo-600 dark:text-indigo-400 font-bold text-[11px]">@{u.username}</span>
                          {u.email && (
                            <span className="text-slate-400 text-[11px] flex items-center gap-1">
                              <Mail className="w-3 h-3 text-slate-400" />
                              {u.email}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {Array.isArray(u.rbac_assignments) && u.rbac_assignments.length > 0 ? (
                            u.rbac_assignments.slice(0, 3).map((ra: any) => (
                              <span
                                key={ra.id}
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                                  ra.scope_type === 'GLOBAL'
                                    ? 'bg-purple-50 dark:bg-purple-950/45 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800/70'
                                    : ra.scope_type === 'SITE'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70'
                                    : 'bg-indigo-50 dark:bg-indigo-950/45 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70'
                                }`}
                              >
                                {ra.role_name}
                                {ra.scope_type === 'GLOBAL'
                                  ? ' (Global)'
                                  : ra.site_code
                                  ? ` · ${ra.site_code}`
                                  : ra.company_code
                                  ? ` · ${ra.company_code}`
                                  : ''}
                              </span>
                            ))
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                              Unassigned (Deny-All)
                            </span>
                          )}
                          {Array.isArray(u.rbac_assignments) && u.rbac_assignments.length > 3 && (
                            <span className="text-[10px] font-mono text-slate-500">
                              +{u.rbac_assignments.length - 3} more
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex flex-wrap gap-x-2.5 gap-y-1 text-[11px] font-semibold">
                          {(Array.isArray(u.app_access) && u.app_access.length > 0
                            ? (u.app_access as InAssetAppId[])
                            : getDefaultAppAccessForRole(u.role_code)
                          ).map((appId) => {
                            const appDef = HUB_APP_MAP[appId];
                            if (!appDef) return null;
                            return (
                              <span key={appId} className={`${appDef.accentText} whitespace-nowrap`}>
                                {appDef.shortName}
                              </span>
                            );
                          })}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {isAd ? (
                          <div className="flex items-center gap-1.5 text-indigo-700 dark:text-indigo-300 bg-indigo-50/80 dark:bg-indigo-950/45 border border-indigo-200 dark:border-indigo-800/70 px-2 py-0.5 rounded text-[11px] font-medium w-fit">
                            <Network className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
                            <span>Active Directory</span>
                            <span className="text-[10px] text-indigo-500 font-mono">({u.ad_domain || 'AD'})</span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 px-2 py-0.5 rounded text-[11px] font-medium w-fit">
                            <KeyRound className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
                            <span>Local Password</span>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-1.5 font-medium text-slate-800 dark:text-slate-200">
                          <Building2 className="w-3.5 h-3.5 text-slate-400" />
                          <span>{u.company_code ? `${u.company_code} — ${u.company_name}` : 'All Entities (Global)'}</span>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-slate-500 dark:text-slate-400 font-mono">
                        {u.employee_number || <span className="font-sans italic text-slate-400">Not Linked</span>}
                      </td>
                      <td className="py-3 px-4 text-center">
                        {u.is_active !== 0 ? (
                          <div className="inline-flex flex-col items-center gap-1">
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 px-2 py-0.5 rounded-full">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                              Active
                            </span>
                            {u.password_reset_requested_at && (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 px-2 py-0.5 rounded-full"
                                title={`Reset requested at ${u.password_reset_requested_at}`}
                              >
                                Reset Requested
                              </span>
                            )}
                            {u.must_change_password && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 px-2 py-0.5 rounded-full">
                                Change on Login
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-800 px-2 py-0.5 rounded-full">
                            <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                            Inactive
                          </span>
                        )}
                      </td>
                      {isAdmin && (
                        <td className="py-3 px-4 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            {onOpenScopedRoles && (
                              <button
                                type="button"
                                onClick={() => onOpenScopedRoles(u)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-indigo-200 dark:border-indigo-800 bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 text-[11px] font-semibold cursor-pointer"
                                title="Manage Scoped Multi-Role Assignments & Effective Permissions"
                              >
                                <Layers className="w-3.5 h-3.5" />
                                <span>Scoped Roles</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleOpenEdit(u)}
                              className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-slate-600 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition cursor-pointer"
                              title="Edit User, Password & AD Federation"
                            >
                              <Edit className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Section 2: Enterprise RBAC Permission Matrix */}
      {(activeSection === 'all' || activeSection === 'matrix') && (
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">AssetPlus Hub Role & Application Access Matrix</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Enforced across UI workspaces and backend API app-entitlement middleware with Segregation of Duties
              </p>
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400 tracking-wider">
                <th className="py-3 px-4">Hub App</th>
                <th className="py-3 px-4">Application Module</th>
                <th className="py-3 px-4">Operational & Financial Scope</th>
                <th className="py-3 px-4 text-center">Administrator</th>
                <th className="py-3 px-4 text-center">Finance</th>
                <th className="py-3 px-4 text-center">AssetManager</th>
                <th className="py-3 px-4 text-center">Viewer</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {RBAC_MATRIX.map((row, idx) => {
                const appDef = HUB_APP_MAP[row.hubApp];
                return (
                  <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-4 whitespace-nowrap">
                      <span className={`font-bold text-[11px] ${appDef?.accentText || 'text-slate-600'}`}>
                        {appDef?.shortName || row.hubApp}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-bold text-slate-900 dark:text-slate-100">{row.module}</td>
                    <td className="py-3 px-4 text-slate-600 dark:text-slate-400">{row.capability}</td>
                    <td className="py-3 px-4 text-center">{renderBadge(row.Administrator)}</td>
                    <td className="py-3 px-4 text-center">{renderBadge(row.Finance)}</td>
                    <td className="py-3 px-4 text-center">{renderBadge(row.AssetManager)}</td>
                    <td className="py-3 px-4 text-center">{renderBadge(row.Viewer)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Provision / Edit User Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 text-xs my-8">
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                  {editingUser ? `Edit Application User — @${editingUser.username}` : 'Provision Application Management User'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Configure account credentials, RBAC security roles, and Active Directory federation.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {formError && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/45 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs">
                {formError}
              </div>
            )}

            <form onSubmit={handleSaveUser} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Username */}
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Username *</label>
                  <input
                    type="text"
                    disabled={Boolean(editingUser)}
                    placeholder="e.g. fin_maker_mgr"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg font-mono disabled:bg-slate-100 disabled:text-slate-500"
                    required
                  />
                </div>

                {/* Email */}
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Corporate Email</label>
                  <input
                    type="email"
                    placeholder="user@intevaproducts.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                </div>
              </div>

              {/* Display Name */}
              <div>
                <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Display Name & Title *</label>
                <input
                  type="text"
                  placeholder="e.g. Ramesh Kumar (Finance Manager)"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg"
                  required
                />
              </div>

              {!editingUser && rbacRoles.length > 0 ? (
                <div className="p-3 rounded-xl bg-indigo-50/50 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800/70 space-y-2.5">
                  <div className="font-bold text-indigo-900 dark:text-indigo-200">
                    Initial Enterprise RBAC Role &amp; Scope
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Enterprise Role Template *</label>
                      <select
                        value={rbacRoleCode}
                        onChange={(e) => {
                          const code = e.target.value;
                          setRbacRoleCode(code);
                          const chosen = rbacRoles.find((r) => r.code === code);
                          if (chosen?.scope_level === 'GLOBAL' && isGlobalAdmin) setRbacScopeType('GLOBAL');
                          else if (chosen?.scope_level === 'SITE') setRbacScopeType('SITE');
                          else setRbacScopeType('COMPANY');
                        }}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                      >
                        {rbacRoles
                          .filter((r) => r.is_active && (isGlobalAdmin || r.scope_level !== 'GLOBAL'))
                          .map((r) => (
                            <option key={r.id} value={r.code}>
                              {r.name} ({r.scope_level})
                            </option>
                          ))}
                      </select>
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Scope Level *</label>
                      <select
                        value={rbacScopeType}
                        onChange={(e) => setRbacScopeType(e.target.value as 'GLOBAL' | 'COMPANY' | 'SITE')}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                      >
                        {isGlobalAdmin && <option value="GLOBAL">GLOBAL (All Legal Entities)</option>}
                        <option value="COMPANY">COMPANY (Single Legal Entity)</option>
                        <option value="SITE">SITE (Specific Plant / Site)</option>
                      </select>
                    </div>
                  </div>
                  {rbacScopeType === 'SITE' && (
                    <div>
                      <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Assigned Site *</label>
                      <select
                        value={rbacSiteId}
                        onChange={(e) => setRbacSiteId(Number(e.target.value))}
                        className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                      >
                        <option value={0}>-- Select Site --</option>
                        {sites
                          .filter((s) => Number(s.company_id) === Number(companyId))
                          .map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.code} — {s.name}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Display Profile Category</label>
                    <select
                      value={roleCode}
                      onChange={(e) => handleRoleChange(e.target.value as RoleCode)}
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-semibold"
                    >
                      {isGlobalAdmin && <option value="Administrator">Administrator</option>}
                      <option value="Finance">Finance</option>
                      <option value="AssetManager">AssetManager</option>
                      <option value="Viewer">Viewer</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Workflow Sub-Role Label</label>
                    <input
                      type="text"
                      value={subRole}
                      onChange={(e) => setSubRole(e.target.value)}
                      placeholder="e.g. Maker, Checker, Site Lead"
                      className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                    />
                  </div>
                </div>
              )}

              {/* InAsset Hub Application Entitlements */}
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-800 dark:text-slate-200">
                    AssetPlus Hub Application Access
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">
                    Controls apps visible in Hub & App Switcher
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {HUB_APPS.map((hubApp) => {
                    const checked = appAccess.includes(hubApp.id);
                    const lockedAdmin = roleCode === 'Administrator' && hubApp.id === 'admin';
                    return (
                      <label
                        key={hubApp.id}
                        className={`flex items-start gap-2.5 p-2 rounded-lg border transition ${
                          checked
                            ? 'bg-white dark:bg-slate-900 border-indigo-300 dark:border-indigo-700'
                            : 'bg-slate-100/60 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800'
                        } ${lockedAdmin ? 'opacity-80 cursor-not-allowed' : 'cursor-pointer'}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={lockedAdmin}
                          onChange={() => handleToggleAppAccess(hubApp.id)}
                          className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 dark:text-slate-100 leading-tight">
                            {hubApp.name}
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                            {hubApp.tagline}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Legal Entity Scope */}
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Assigned Legal Entity *</label>
                  <select
                    value={companyId}
                    onChange={(e) => setCompanyId(Number(e.target.value))}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.code} — {c.name} ({c.base_currency_code})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Linked Custodian Employee */}
                <div>
                  <label className="font-semibold text-slate-700 dark:text-slate-300 block mb-1">Linked Employee (Optional)</label>
                  <select
                    value={employeeId}
                    onChange={(e) => setEmployeeId(e.target.value)}
                    className="w-full p-2 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900"
                  >
                    <option value="">-- Not Linked --</option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.employee_number} — {emp.display_name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Password Management */}
              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                    <span>{editingUser ? 'Reset Password (Leave blank to keep current)' : 'Account Password *'}</span>
                  </label>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">
                    Default demo: InAsset@2026
                  </span>
                </div>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    placeholder={editingUser ? 'Enter new password to change...' : 'Set secure user password'}
                    value={password}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPassword(val);
                      if (editingUser && val.trim().length > 0 && !password.trim()) {
                        setMustChangePassword(true);
                      }
                    }}
                    className="w-full p-2 pr-10 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 font-mono text-xs"
                    required={!editingUser}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {!connectToAd && (
                  <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300 pt-1 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={mustChangePassword}
                      onChange={(e) => setMustChangePassword(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>Force password change on next login (recommended for new / temporary passwords)</span>
                  </label>
                )}
                {editingUser && !connectToAd && (
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">
                      Two-step verification — reset if the user lost their phone. They set it up again at next sign-in.
                    </span>
                    <button
                      type="button"
                      disabled={mfaResetStage === 'busy'}
                      onClick={async () => {
                        if (mfaResetStage === 'idle') {
                          setMfaResetStage('confirm');
                          setMfaResetMessage(null);
                          return;
                        }
                        setMfaResetStage('busy');
                        try {
                          const res = await fetchJson<{ hadMfa: boolean }>(
                            `/api/master/users/${editingUser.id}/mfa/reset`,
                            { method: 'POST', body: '{}' }
                          );
                          setMfaResetMessage({
                            ok: true,
                            text: res.hadMfa
                              ? 'Two-step verification was reset.'
                              : 'This user had not set up two-step verification.',
                          });
                        } catch (err: any) {
                          setMfaResetMessage({ ok: false, text: err?.message || 'Reset failed.' });
                        } finally {
                          setMfaResetStage('idle');
                        }
                      }}
                      className="shrink-0 px-2.5 py-1 border border-slate-300 dark:border-slate-700 rounded-md text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-900 cursor-pointer disabled:opacity-50"
                    >
                      {mfaResetStage === 'confirm' ? 'Confirm reset' : mfaResetStage === 'busy' ? 'Resetting…' : 'Reset 2-step'}
                    </button>
                  </div>
                )}
                {editingUser && mfaResetMessage && (
                  <p
                    role="status"
                    className={`text-[11px] ${mfaResetMessage.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}
                  >
                    {mfaResetMessage.text}
                  </p>
                )}
                {editingUser && !connectToAd && (
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">
                        One-time reset code — give it to the user in person or by phone; they choose their own new password on the sign-in page.
                      </span>
                      <button
                        type="button"
                        disabled={resetCodeBusy}
                        onClick={async () => {
                          setResetCodeBusy(true);
                          setResetCodeResult(null);
                          try {
                            const res = await fetchJson<{ code: string; expiresAt: string }>(
                              `/api/master/users/${editingUser.id}/password-reset-code`,
                              { method: 'POST', body: JSON.stringify({ resetMfa: resetCodeAlsoMfa }) }
                            );
                            setResetCodeResult({ ok: true, code: res.code, expiresAt: res.expiresAt });
                          } catch (err: any) {
                            setResetCodeResult({ ok: false, text: err?.message || 'Could not generate a reset code.' });
                          } finally {
                            setResetCodeBusy(false);
                          }
                        }}
                        className="shrink-0 px-2.5 py-1 border border-slate-300 dark:border-slate-700 rounded-md text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-900 cursor-pointer disabled:opacity-50"
                      >
                        {resetCodeBusy ? 'Generating…' : 'Generate reset code'}
                      </button>
                    </div>
                    <label className="flex items-center gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={resetCodeAlsoMfa}
                        onChange={(e) => setResetCodeAlsoMfa(e.target.checked)}
                        className="rounded border-slate-300 dark:border-slate-700 text-indigo-600 focus:ring-indigo-500"
                      />
                      <span>Also reset two-step verification when the code is used</span>
                    </label>
                    {resetCodeResult && (
                      <div
                        role="status"
                        className={`text-[11px] ${resetCodeResult.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}
                      >
                        {resetCodeResult.ok ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="px-2 py-1 rounded-md bg-slate-100 dark:bg-slate-800 font-mono text-xs tracking-wider text-slate-900 dark:text-slate-100 select-all">
                              {resetCodeResult.code}
                            </code>
                            <button
                              type="button"
                              onClick={() => void navigator.clipboard?.writeText(resetCodeResult.code || '')}
                              className="px-2 py-0.5 border border-slate-300 dark:border-slate-700 rounded-md font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                            >
                              Copy
                            </button>
                            <span>
                              Shown once. Valid until {new Date(resetCodeResult.expiresAt || '').toLocaleString()}, single use.
                            </span>
                          </div>
                        ) : (
                          resetCodeResult.text
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Active Directory / LDAP Federation Connection Option */}
              <div className="p-3 bg-indigo-50/50 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-800/70 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Network className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Active Directory / Corporate SSO Federation
                    </span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={connectToAd}
                      onChange={(e) => setConnectToAd(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
                  </label>
                </div>

                {connectToAd && (
                  <div className="space-y-2 pt-2 border-t border-indigo-100 dark:border-indigo-800/70">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400 block mb-0.5">AD Domain</label>
                        <input
                          type="text"
                          value={adDomain}
                          onChange={(e) => setAdDomain(e.target.value)}
                          placeholder="CORP.INTEVAPRODUCTS.COM"
                          className="w-full p-1.5 border border-slate-300 dark:border-slate-700 rounded font-mono text-xs bg-white dark:bg-slate-900"
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400 block mb-0.5">AD User Principal Name (UPN)</label>
                        <input
                          type="text"
                          value={adUpn}
                          onChange={(e) => setAdUpn(e.target.value)}
                          placeholder={`${username || 'user'}@corp.intevaproducts.com`}
                          className="w-full p-1.5 border border-slate-300 dark:border-slate-700 rounded font-mono text-xs bg-white dark:bg-slate-900"
                        />
                      </div>
                    </div>
                    <p className="text-[10px] text-indigo-700 dark:text-indigo-300 bg-white dark:bg-slate-900 p-2 rounded border border-indigo-100 dark:border-indigo-800/70">
                      When enabled, this account is mapped to Inteva Corporate Active Directory / Azure AD. The user can authenticate using either their corporate domain password or application password.
                    </p>
                  </div>
                )}
              </div>

              {/* Account Status Toggle (Active vs Inactive) */}
              <div className="flex items-center justify-between p-2">
                <div>
                  <span className="font-semibold text-slate-700 dark:text-slate-300 block">Account Status</span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">Enable or suspend account login access</span>
                </div>
                <label className="relative inline-flex items-center cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isActive}
                    onChange={(e) => setIsActive(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-9 h-5 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-600"></div>
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 font-bold cursor-pointer disabled:opacity-50"
                >
                  {saving ? 'Saving...' : editingUser ? 'Update Management User' : 'Provision User'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
