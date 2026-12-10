import React, { useState, useEffect, useCallback } from 'react';
import {
  User,
  Company,
  Site,
  Employee,
  RbacRoleItem,
  RbacPermissionItem,
} from '../types/inasset.ts';
import { RbacManagementTab } from '../components/RbacManagementTab.tsx';
import {
  UserScopedAssignmentsModal,
  RolesTemplatesPanel,
  PermissionMatrixPanel,
  AccessReviewPanel,
  WorkflowDelegationsPanel,
} from '../components/rbac/EnterpriseRbacPanels.tsx';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { EnterpriseAuthAdminPanel } from '../components/admin/EnterpriseAuthAdminPanel.tsx';
import { fetchJson } from '../lib/api.ts';
import { appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  Users,
  ShieldCheck,
  Network,
  CheckCircle2,
  RefreshCw,
  Server,
  KeyRound,
  AlertTriangle,
  Layers,
  ClipboardCheck,
  GitBranch,
  SlidersHorizontal,
} from 'lucide-react';

interface UsersAndAccessViewProps {
  currentUser: User | null;
  companies: Company[];
  sites?: Site[];
  employees: Employee[];
  onRefreshMasterData: () => Promise<void>;
}

interface DirectorySummary {
  totalUsers: number;
  activeUsers: number;
  localUsers: number;
  federatedUsers: number;
  ldapConfigured: boolean;
  ldapSecretName: string | null;
  ldapDomain: string | null;
  ldapUpdatedAt: string | null;
}

export const UsersAndAccessView: React.FC<UsersAndAccessViewProps> = ({
  currentUser,
  companies,
  sites = [],
  employees,
  onRefreshMasterData,
}) => {
  const [activeTab, setActiveTab] = useState<
    'users' | 'roles' | 'matrix' | 'access-review' | 'delegations' | 'ad-federation'
  >('users');
  const [isRefreshingDir, setIsRefreshingDir] = useState(false);
  const [dirSummary, setDirSummary] = useState<DirectorySummary | null>(null);
  const [rbacRoles, setRbacRoles] = useState<RbacRoleItem[]>([]);
  const [rbacPermissions, setRbacPermissions] = useState<RbacPermissionItem[]>([]);
  const [matrixRoleId, setMatrixRoleId] = useState<number | null>(null);
  const [scopedRolesUser, setScopedRolesUser] = useState<any | null>(null);
  const [usersRefreshTick, setUsersRefreshTick] = useState(0);

  const loadRbacCatalogue = useCallback(async () => {
    try {
      const [rolesRes, permsRes] = await Promise.all([
        fetchJson<RbacRoleItem[]>('/api/rbac/roles').catch(() => []),
        fetchJson<{ permissions: RbacPermissionItem[] }>('/api/rbac/permissions').catch(() => ({
          permissions: [],
        })),
      ]);
      setRbacRoles(Array.isArray(rolesRes) ? rolesRes : []);
      setRbacPermissions(Array.isArray(permsRes?.permissions) ? permsRes.permissions : []);
    } catch {
      // Non-blocking if user only has read-only access
    }
  }, []);

  const loadDirectorySummary = useCallback(async () => {
    try {
      const [usersRes, secretsRes] = await Promise.all([
        fetchJson<any[]>('/api/master/users').catch(() => []),
        fetchJson<{ entries?: any[] }>('/api/admin/secrets/entries').catch(() => ({ entries: [] })),
      ]);
      const usersList = Array.isArray(usersRes) ? usersRes : [];
      const activeUsers = usersList.filter((u) => u.is_active !== 0).length;
      const federatedUsers = usersList.filter(
        (u) => String(u.auth_provider || 'LOCAL').toUpperCase() !== 'LOCAL'
      ).length;
      const localUsers = usersList.length - federatedUsers;

      const entries = Array.isArray(secretsRes?.entries) ? secretsRes.entries : [];
      const ldapEntry = entries.find(
        (e: any) =>
          String(e.category || '').toUpperCase().includes('LDAP') ||
          String(e.category || '').toUpperCase().includes('AD') ||
          String(e.name || '').toLowerCase().includes('ldap') ||
          String(e.name || '').toLowerCase().includes('active directory')
      );

      setDirSummary({
        totalUsers: usersList.length,
        activeUsers,
        localUsers,
        federatedUsers,
        ldapConfigured: Boolean(ldapEntry),
        ldapSecretName: ldapEntry?.name || null,
        ldapDomain: ldapEntry?.metadata?.domain || ldapEntry?.metadata?.serverUrl || null,
        ldapUpdatedAt: ldapEntry?.updatedAt || ldapEntry?.updated_at || null,
      });
    } catch {
      // Non-blocking
    }
  }, []);

  useEffect(() => {
    loadDirectorySummary();
    loadRbacCatalogue();
  }, [loadDirectorySummary, loadRbacCatalogue]);

  const handleRefreshDirectory = async () => {
    setIsRefreshingDir(true);
    try {
      await Promise.all([onRefreshMasterData(), loadDirectorySummary(), loadRbacCatalogue()]);
      appToast.success('User directory and Enterprise RBAC governance refreshed from live database.');
    } catch (err: any) {
      appToast.error(err?.message || 'Unable to refresh directory status.');
    } finally {
      setIsRefreshingDir(false);
    }
  };

  return (
    <div className="space-y-6">
      <InAssetPageHeader
        title="Users & Enterprise Access Governance"
        badge={{ label: 'Enterprise RBAC', tone: 'indigo' }}
        description="Centralized deny-by-default authorization, multi-company & site-level role assignments, customizable permission matrix, access reviews, and Maker-Checker delegations."
        actions={
          <>
            <div className="px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 text-xs font-semibold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>{rbacRoles.length} Roles · {rbacPermissions.length} Permissions</span>
            </div>
            <div
              className={`px-3 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 ${
                dirSummary?.ldapConfigured
                  ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-200 dark:border-indigo-800/70 text-indigo-800 dark:text-indigo-300'
                  : 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
              }`}
            >
              <Network className="w-3.5 h-3.5" />
              <span>{dirSummary?.ldapConfigured ? 'LDAP Vault Configured' : 'Local Auth Active'}</span>
            </div>
          </>
        }
        tabs={[
          { id: 'users', label: 'Users & Scoped Access', icon: Users },
          { id: 'roles', label: 'Roles & Templates', icon: Layers },
          { id: 'matrix', label: 'Permission Matrix', icon: SlidersHorizontal },
          { id: 'access-review', label: 'Access Review', icon: ClipboardCheck },
          { id: 'delegations', label: 'Workflow Delegations', icon: GitBranch },
          { id: 'ad-federation', label: 'Directory & SSO Federation', icon: Network },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as any)}
      />

      {/* Tab 1: Users Directory & Scoped Multi-Role Access */}
      {activeTab === 'users' && (
        <RbacManagementTab
          key={usersRefreshTick}
          currentUser={currentUser}
          companies={companies}
          sites={sites}
          employees={employees}
          rbacRoles={rbacRoles}
          onRefreshMasterData={async () => {
            await onRefreshMasterData();
            await loadRbacCatalogue();
          }}
          onOpenScopedRoles={(u) => setScopedRolesUser(u)}
          activeSection="users"
        />
      )}

      {/* Tab 2: Enterprise Role Templates & Custom Roles */}
      {activeTab === 'roles' && (
        <RolesTemplatesPanel
          currentUser={currentUser}
          roles={rbacRoles}
          onRefreshRoles={loadRbacCatalogue}
          onInspectInMatrix={(roleId) => {
            setMatrixRoleId(roleId);
            setActiveTab('matrix');
          }}
        />
      )}

      {/* Tab 3: Interactive Module-Grouped Permission Matrix */}
      {activeTab === 'matrix' && (
        <PermissionMatrixPanel
          currentUser={currentUser}
          roles={rbacRoles}
          permissions={rbacPermissions}
          initialRoleId={matrixRoleId}
          onRefreshRoles={loadRbacCatalogue}
        />
      )}

      {/* Tab 4: Access Review & RBAC Audit Log */}
      {activeTab === 'access-review' && <AccessReviewPanel />}

      {/* Tab 5: Maker-Checker Workflow Delegations */}
      {activeTab === 'delegations' && (
        <WorkflowDelegationsPanel
          currentUser={currentUser}
          companies={companies}
          sites={sites}
          permissions={rbacPermissions}
        />
      )}

      {/* Scoped Multi-Role Assignment Modal */}
      {scopedRolesUser && (
        <UserScopedAssignmentsModal
          targetUser={scopedRolesUser}
          currentUser={currentUser}
          companies={companies}
          sites={sites}
          roles={rbacRoles}
          onClose={() => setScopedRolesUser(null)}
          onChanged={async () => {
            await loadRbacCatalogue();
            await onRefreshMasterData();
            setUsersRefreshTick((t) => t + 1);
          }}
        />
      )}

      {/* Tab 6 Content: Wave 4 Enterprise Authentication Providers & Identity Mapping */}
      {activeTab === 'ad-federation' && (
        <EnterpriseAuthAdminPanel
          currentUser={currentUser}
          onRefreshMasterData={onRefreshMasterData}
        />
      )}
    </div>
  );
};

export default UsersAndAccessView;
