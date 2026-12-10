import React, { useCallback, useEffect, useState } from 'react';
import { User } from '../../types/inasset.ts';
import { fetchJson } from '../../lib/api.ts';
import { appToast } from '../ui/FeedbackProvider.tsx';
import {
  ShieldCheck,
  KeyRound,
  Server,
  Cloud,
  Building2,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  RefreshCw,
  Copy,
  Link2,
  Unlink,
  Clock,
  Lock,
  Plus,
  FlaskConical,
  Save,
  UserCheck,
  Ban,
  Wand2,
} from 'lucide-react';
import { IisWindowsAuthWizardModal } from './IisWindowsAuthWizardModal.tsx';

type EnterpriseAuthProviderId =
  | 'LOCAL_AUTH'
  | 'IIS_WINDOWS_AUTH'
  | 'MICROSOFT_ENTRA_OIDC'
  | 'ADFS_OIDC';

type AuthProviderConfigStatus =
  | 'DISABLED'
  | 'CONFIGURED'
  | 'VALIDATED'
  | 'CONNECTION_TESTED'
  | 'LIVE_VERIFIED'
  | 'UNAVAILABLE'
  | 'INFRASTRUCTURE_BLOCKED';

interface SanitizedProvider {
  providerId: EnterpriseAuthProviderId;
  displayName: string;
  protocol: 'LOCAL_SCRYPT' | 'WINDOWS_INTEGRATED' | 'OIDC';
  enabled: boolean;
  isDefault: boolean;
  configStatus: AuthProviderConfigStatus;
  config: Record<string, any>;
  secretRefId: string | null;
  hasSecretConfigured: boolean;
  lastValidatedAt: string | null;
  lastTestedAt: string | null;
  lastLiveVerifiedAt: string | null;
  lastDiagnosticStatus: string | null;
  lastDiagnosticMessage: string | null;
  updatedAt: string;
  linkedIdentityCount: number;
  infrastructureNote: string | null;
}

interface GlobalAdminSummary {
  id: number;
  username: string;
  displayName: string;
  isEmergencyAdmin: boolean;
}

interface ExternalIdentityItem {
  id: number;
  userId: number;
  username?: string;
  userDisplayName?: string;
  userIsActive?: boolean;
  providerId: Exclude<EnterpriseAuthProviderId, 'LOCAL_AUTH'>;
  issuerOrTenant: string;
  externalSubject: string;
  externalUsername: string | null;
  externalEmail: string | null;
  displayName: string | null;
  status: 'ACTIVE' | 'REVOKED';
  linkedAt: string;
  lastLoginAt: string | null;
}

interface PendingIdentityItem {
  id: number;
  providerId: Exclude<EnterpriseAuthProviderId, 'LOCAL_AUTH'>;
  issuerOrTenant: string;
  externalSubject: string;
  externalUsername: string | null;
  externalEmail: string | null;
  displayName: string | null;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  firstSeenAt: string;
  lastSeenAt: string;
  attemptCount: number;
}

interface EnterpriseAuthAdminPanelProps {
  currentUser: User | null;
  onRefreshMasterData?: () => Promise<void>;
}

const STATUS_META: Record<
  AuthProviderConfigStatus,
  { label: string; toneClass: string }
> = {
  LIVE_VERIFIED: {
    label: 'Live Authentication Verified',
    toneClass:
      'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
  },
  CONNECTION_TESTED: {
    label: 'Connection Tested',
    toneClass:
      'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800/70',
  },
  VALIDATED: {
    label: 'Configuration Validated',
    toneClass:
      'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/70',
  },
  CONFIGURED: {
    label: 'Configured (Incomplete)',
    toneClass:
      'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
  },
  INFRASTRUCTURE_BLOCKED: {
    label: 'Infrastructure-Blocked',
    toneClass:
      'bg-orange-50 dark:bg-orange-950/50 text-orange-700 dark:text-orange-300 border-orange-200 dark:border-orange-800/70',
  },
  UNAVAILABLE: {
    label: 'Unavailable',
    toneClass:
      'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70',
  },
  DISABLED: {
    label: 'Disabled',
    toneClass:
      'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  },
};

function providerIcon(id: EnterpriseAuthProviderId) {
  switch (id) {
    case 'LOCAL_AUTH':
      return KeyRound;
    case 'IIS_WINDOWS_AUTH':
      return Server;
    case 'MICROSOFT_ENTRA_OIDC':
      return Cloud;
    case 'ADFS_OIDC':
      return Building2;
  }
}

export const EnterpriseAuthAdminPanel: React.FC<EnterpriseAuthAdminPanelProps> = ({
  currentUser,
}) => {
  const [subTab, setSubTab] = useState<'providers' | 'identities' | 'pending'>('providers');
  const [loading, setLoading] = useState(true);
  const [providers, setProviders] = useState<SanitizedProvider[]>([]);
  const [globalAdmins, setGlobalAdmins] = useState<GlobalAdminSummary[]>([]);
  const [runtimeInfo, setRuntimeInfo] = useState<{
    platform: string;
    appBaseUrl: string;
    suggestedRedirectUris: Record<string, string>;
    iisRuntimeAvailable: boolean;
  } | null>(null);

  const [selectedProviderId, setSelectedProviderId] =
    useState<EnterpriseAuthProviderId>('LOCAL_AUTH');
  const [draftEnabled, setDraftEnabled] = useState(false);
  const [draftIsDefault, setDraftIsDefault] = useState(false);
  const [draftConfig, setDraftConfig] = useState<Record<string, any>>({});
  const [draftSecret, setDraftSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [iisWizardOpen, setIisWizardOpen] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    configStatus: string;
  } | null>(null);

  const [identities, setIdentities] = useState<ExternalIdentityItem[]>([]);
  const [pendingList, setPendingList] = useState<PendingIdentityItem[]>([]);
  const [allUsers, setAllUsers] = useState<Array<{ id: number; username: string; display_name: string; is_active: number }>>([]);
  const [showRevoked, setShowRevoked] = useState(false);

  // Manual identity linking form
  const [linkUserId, setLinkUserId] = useState('');
  const [linkProviderId, setLinkProviderId] = useState<Exclude<EnterpriseAuthProviderId, 'LOCAL_AUTH'>>(
    'MICROSOFT_ENTRA_OIDC'
  );
  const [linkIssuer, setLinkIssuer] = useState('');
  const [linkSubject, setLinkSubject] = useState('');
  const [linkUsername, setLinkUsername] = useState('');
  const [linkEmail, setLinkEmail] = useState('');
  const [linking, setLinking] = useState(false);

  // Pending approval user selector map
  const [pendingTargetUser, setPendingTargetUser] = useState<Record<number, string>>({});

  const canModifyAuth = Boolean(
    currentUser?.authzSummary?.isGlobalAdmin ||
      currentUser?.authzSummary?.globalPermissions?.includes('platform.settings.update')
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [provRes, idRes, pendRes, usersRes] = await Promise.all([
        fetchJson<{
          providers: SanitizedProvider[];
          globalAdministrators: GlobalAdminSummary[];
          runtime: any;
        }>('/api/admin/auth/providers').catch(() => null),
        fetchJson<{ identities: ExternalIdentityItem[] }>(
          `/api/admin/auth/identities?include_revoked=${showRevoked ? 'true' : 'false'}`
        ).catch(() => ({ identities: [] })),
        fetchJson<{ pending: PendingIdentityItem[] }>('/api/admin/auth/pending-identities').catch(
          () => ({ pending: [] })
        ),
        fetchJson<any[]>('/api/master/users').catch(() => []),
      ]);

      if (provRes?.providers) {
        setProviders(provRes.providers);
        setGlobalAdmins(provRes.globalAdministrators || []);
        setRuntimeInfo(provRes.runtime || null);
      }
      setIdentities(idRes?.identities || []);
      setPendingList(pendRes?.pending || []);
      setAllUsers(Array.isArray(usersRes) ? usersRes : []);
    } finally {
      setLoading(false);
    }
  }, [showRevoked]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const selectedProvider =
    providers.find((p) => p.providerId === selectedProviderId) || providers[0] || null;

  useEffect(() => {
    if (!selectedProvider) return;
    setDraftEnabled(selectedProvider.enabled);
    setDraftIsDefault(selectedProvider.isDefault);
    setDraftConfig({ ...(selectedProvider.config || {}) });
    setDraftSecret('');
    setTestResult(null);
  }, [selectedProvider?.providerId, selectedProvider?.updatedAt]);

  const handleSaveProvider = async () => {
    if (!selectedProvider) return;
    setSaving(true);
    try {
      const res = await fetchJson<{
        success: boolean;
        provider: SanitizedProvider;
        validation: { valid: boolean; errors: string[]; warnings: string[] };
        revokedSessionsCount: number;
      }>(`/api/admin/auth/providers/${selectedProvider.providerId}`, {
        method: 'PUT',
        body: JSON.stringify({
          enabled: draftEnabled,
          isDefault: draftIsDefault,
          config: draftConfig,
          secretValue: draftSecret.trim() ? draftSecret.trim() : undefined,
        }),
      });
      setDraftSecret('');
      if (res.revokedSessionsCount > 0) {
        appToast.info(
          `${selectedProvider.displayName} saved. ${res.revokedSessionsCount} active session(s) from this provider were revoked.`
        );
      } else {
        appToast.success(`${selectedProvider.displayName} configuration saved securely.`);
      }
      if (res.validation?.warnings?.length) {
        appToast.info(res.validation.warnings[0]);
      }
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to save authentication provider configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestProvider = async () => {
    if (!selectedProvider) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetchJson<{
        ok: boolean;
        configStatus: string;
        message: string;
      }>(`/api/admin/auth/providers/${selectedProvider.providerId}/test`, {
        method: 'POST',
      });
      setTestResult(res);
      if (res.ok) {
        appToast.success(res.message);
      } else {
        appToast.info(res.message);
      }
      await loadAll();
    } catch (err: any) {
      const msg = err?.message || 'Connection / discovery test failed.';
      setTestResult({ ok: false, configStatus: 'UNAVAILABLE', message: msg });
      appToast.error(msg);
    } finally {
      setTesting(false);
    }
  };

  const handleToggleEmergencyAdmin = async (admin: GlobalAdminSummary) => {
    try {
      await fetchJson(`/api/admin/auth/emergency-admin/${admin.id}`, {
        method: 'POST',
        body: JSON.stringify({ isEmergencyAdmin: !admin.isEmergencyAdmin }),
      });
      appToast.success(
        `${admin.username} ${
          !admin.isEmergencyAdmin ? 'designated as' : 'removed from'
        } protected Local Emergency Administrator recovery.`
      );
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Unable to update emergency administrator status.');
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      appToast.success(`${label} copied to clipboard.`);
    } catch {
      appToast.info(`Copy manually: ${text}`);
    }
  };

  const handleLinkIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkUserId || !linkIssuer.trim() || !linkSubject.trim()) {
      appToast.error('Internal user, issuer/tenant/domain, and immutable external subject are required.');
      return;
    }
    setLinking(true);
    try {
      await fetchJson('/api/admin/auth/identities', {
        method: 'POST',
        body: JSON.stringify({
          userId: Number(linkUserId),
          providerId: linkProviderId,
          issuerOrTenant: linkIssuer.trim(),
          externalSubject: linkSubject.trim(),
          externalUsername: linkUsername.trim() || undefined,
          externalEmail: linkEmail.trim() || undefined,
        }),
      });
      appToast.success('External identity linked to internal AssetPlus account.');
      setLinkSubject('');
      setLinkUsername('');
      setLinkEmail('');
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to link external identity.');
    } finally {
      setLinking(false);
    }
  };

  const handleRevokeIdentity = async (id: number) => {
    try {
      const res = await fetchJson<{ revokedSessionsCount: number }>(
        `/api/admin/auth/identities/${id}/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: 'Revoked from Administration Workspace' }),
        }
      );
      appToast.success(
        `External identity link revoked (${res.revokedSessionsCount || 0} active session(s) invalidated).`
      );
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to revoke external identity.');
    }
  };

  const handleApprovePending = async (item: PendingIdentityItem) => {
    const chosenUserId = pendingTargetUser[item.id];
    if (!chosenUserId) {
      appToast.error('Select an active internal AssetPlus user account to link this identity to.');
      return;
    }
    try {
      await fetchJson('/api/admin/auth/identities', {
        method: 'POST',
        body: JSON.stringify({
          userId: Number(chosenUserId),
          providerId: item.providerId,
          issuerOrTenant: item.issuerOrTenant,
          externalSubject: item.externalSubject,
          externalUsername: item.externalUsername,
          externalEmail: item.externalEmail,
          displayName: item.displayName,
          pendingId: item.id,
        }),
      });
      appToast.success('Pending external identity approved and linked to internal account.');
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to approve pending identity.');
    }
  };

  const handleDenyPending = async (id: number) => {
    try {
      await fetchJson(`/api/admin/auth/pending-identities/${id}/deny`, {
        method: 'POST',
        body: JSON.stringify({ notes: 'Denied by administrator' }),
      });
      appToast.info('Pending external identity request denied.');
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to deny pending identity.');
    }
  };

  return (
    <div className="space-y-5">
      {/* Sub-navigation bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 ap-surface rounded-xl border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSubTab('providers')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'providers'
                ? 'ap-btn-primary shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Authentication Providers (4)</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('identities')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'identities'
                ? 'ap-btn-primary shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>External Identity Mappings ({identities.filter((i) => i.status === 'ACTIVE').length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('pending')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
              subTab === 'pending'
                ? 'ap-btn-primary shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Pending Access Review ({pendingList.length})</span>
          </button>
        </div>

        <button
          type="button"
          onClick={() => loadAll()}
          disabled={loading}
          className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* SUB-TAB 1: AUTHENTICATION PROVIDERS */}
      {subTab === 'providers' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Provider selector cards */}
          <div className="lg:col-span-4 space-y-2.5">
            {providers.map((prov) => {
              const Icon = providerIcon(prov.providerId);
              const meta = STATUS_META[prov.configStatus] || STATUS_META.DISABLED;
              const isSelected = prov.providerId === selectedProvider?.providerId;
              return (
                <button
                  key={prov.providerId}
                  type="button"
                  onClick={() => setSelectedProviderId(prov.providerId)}
                  className={`w-full text-left p-4 rounded-xl border transition cursor-pointer ${
                    isSelected
                      ? 'ap-surface border-indigo-500 ring-1 ring-indigo-500/30 shadow-sm'
                      : 'ap-surface border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                        <Icon className="w-4 h-4" />
                      </div>
                      <div>
                        <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                          {prov.displayName}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          {prov.protocol}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${
                        prov.enabled
                          ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {prov.enabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${meta.toneClass}`}>
                      {meta.label}
                    </span>
                    {prov.providerId !== 'LOCAL_AUTH' && (
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        {prov.linkedIdentityCount} linked
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Selected provider configuration editor */}
          <div className="lg:col-span-8">
            {selectedProvider && (
              <div className="ap-surface rounded-xl border p-5 space-y-5 shadow-xs">
                <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      {selectedProvider.displayName}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      {selectedProvider.lastDiagnosticMessage ||
                        'Configure provider settings. All secrets are stored encrypted in the Enterprise Secret Vault.'}
                    </p>
                  </div>
                  <span
                    className={`text-[11px] font-semibold px-2.5 py-1 rounded-md border ${
                      (STATUS_META[selectedProvider.configStatus] || STATUS_META.DISABLED).toneClass
                    }`}
                  >
                    {(STATUS_META[selectedProvider.configStatus] || STATUS_META.DISABLED).label}
                  </span>
                </div>

                {selectedProvider.infrastructureNote && (
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                    <span>{selectedProvider.infrastructureNote}</span>
                  </div>
                )}

                {/* Enablement & Default Controls */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700">
                  <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canModifyAuth}
                      checked={draftEnabled}
                      onChange={(e) => setDraftEnabled(e.target.checked)}
                    />
                    <span>Enable {selectedProvider.displayName} on Sign-In Screen</span>
                  </label>
                  <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canModifyAuth || !draftEnabled}
                      checked={draftIsDefault}
                      onChange={(e) => setDraftIsDefault(e.target.checked)}
                    />
                    <span>Set as Primary Default Sign-In Option</span>
                  </label>
                </div>

                {/* LOCAL_AUTH SPECIFIC SETTINGS */}
                {selectedProvider.providerId === 'LOCAL_AUTH' && (
                  <div className="space-y-4">
                    <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-700 space-y-2">
                      <label className="flex items-center gap-2.5 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          disabled={!canModifyAuth}
                          checked={draftConfig.allowEmergencyAdminLogin !== false}
                          onChange={(e) =>
                            setDraftConfig((prev) => ({
                              ...prev,
                              allowEmergencyAdminLogin: e.target.checked,
                            }))
                          }
                        />
                        <span>Allow Protected Local Emergency Administrator Recovery Sign-In</span>
                      </label>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 pl-6">
                        Protects against external IdP outages without bypassing passwords, lockout policy, or Enterprise RBAC. Automatic fallback from failed external IdPs is always disabled.
                      </p>
                    </div>

                    <div className="space-y-2">
                      <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                        <Lock className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Designated Local Emergency Administrators</span>
                      </h4>
                      <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                        {globalAdmins.map((admin) => (
                          <div
                            key={admin.id}
                            className="px-3.5 py-2.5 flex items-center justify-between text-xs bg-white dark:bg-slate-900/60"
                          >
                            <div>
                              <span className="font-semibold text-slate-900 dark:text-slate-100">
                                {admin.displayName}
                              </span>{' '}
                              <span className="font-mono text-slate-500">({admin.username})</span>
                            </div>
                            <button
                              type="button"
                              disabled={!canModifyAuth}
                              onClick={() => handleToggleEmergencyAdmin(admin)}
                              className={`px-2.5 py-1 rounded text-[11px] font-semibold border cursor-pointer disabled:opacity-50 ${
                                admin.isEmergencyAdmin
                                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                  : 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                              }`}
                            >
                              {admin.isEmergencyAdmin ? 'Emergency Admin Active' : 'Designate Emergency Admin'}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* IIS WINDOWS AUTH SPECIFIC SETTINGS */}
                {selectedProvider.providerId === 'IIS_WINDOWS_AUTH' && (
                  <div className="space-y-4">
                    <div className="p-3.5 rounded-lg border border-indigo-200 dark:border-indigo-800/70 bg-indigo-50/75 dark:bg-indigo-950/35 flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-indigo-950 dark:text-indigo-100 flex items-center gap-1.5">
                          <Wand2 className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                          <span>Guided IIS Windows Authentication Setup Wizard</span>
                        </div>
                        <p className="text-[11px] text-indigo-800/85 dark:text-indigo-300/85 mt-0.5">
                          Auto-generates Vault proxy secret, downloads an elevated PowerShell + <code className="font-mono">web.config</code> IIS installer, and probes live headers.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setIisWizardOpen(true)}
                        className="px-3.5 py-2 rounded-lg ap-btn-primary text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 shadow-xs"
                      >
                        <Wand2 className="w-3.5 h-3.5" />
                        <span>Launch IIS Setup Wizard</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Trusted Identity Header Name
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.identityHeaderName || ''}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, identityHeaderName: e.target.value }))
                        }
                        placeholder="x-iis-logon-user"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Proxy Channel Authentication Mode
                      </label>
                      <select
                        disabled={!canModifyAuth}
                        value={draftConfig.proxyAuthMode || 'hmac_sha256'}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, proxyAuthMode: e.target.value }))
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      >
                        <option value="hmac_sha256">HMAC-SHA256 + Timestamp Anti-Replay (Recommended)</option>
                        <option value="shared_secret">Shared Proxy Channel Secret (Timing-Safe)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Proxy Proof Header Name
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.proxyTokenHeaderName || ''}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, proxyTokenHeaderName: e.target.value }))
                        }
                        placeholder="x-assetplus-iis-proxy-token"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Trusted Proxy IPs (comma-separated)
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={
                          Array.isArray(draftConfig.trustedProxyIps)
                            ? draftConfig.trustedProxyIps.join(', ')
                            : ''
                        }
                        onChange={(e) =>
                          setDraftConfig((p) => ({
                            ...p,
                            trustedProxyIps: e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          }))
                        }
                        placeholder="127.0.0.1, ::1"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Allowed Active Directory Domains (optional, comma-separated)
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={
                          Array.isArray(draftConfig.allowedDomains)
                            ? draftConfig.allowedDomains.join(', ')
                            : ''
                        }
                        onChange={(e) =>
                          setDraftConfig((p) => ({
                            ...p,
                            allowedDomains: e.target.value
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean),
                          }))
                        }
                        placeholder="CORP, EMEA.CONTOSO.LOCAL"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Trusted Proxy Shared Secret (Stored Encrypted in Secret Vault)
                        {selectedProvider.hasSecretConfigured && (
                          <span className="ml-2 text-emerald-600 dark:text-emerald-400 font-normal">
                            Saved in Secret Vault (leave blank to keep existing)
                          </span>
                        )}
                      </label>
                      <input
                        type="password"
                        disabled={!canModifyAuth}
                        value={draftSecret}
                        onChange={(e) => setDraftSecret(e.target.value)}
                        placeholder={
                          selectedProvider.hasSecretConfigured
                            ? '•••••••••••••••• (stored in Secret Vault)'
                            : 'Enter 12+ character high-entropy IIS proxy channel secret'
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canModifyAuth}
                        checked={draftConfig.requireDomainQualification !== false}
                        onChange={(e) =>
                          setDraftConfig((p) => ({
                            ...p,
                            requireDomainQualification: e.target.checked,
                          }))
                        }
                      />
                      <span>Require Domain-Qualified Usernames (DOMAIN\user)</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canModifyAuth}
                        checked={draftConfig.recordUnmappedAsPending !== false}
                        onChange={(e) =>
                          setDraftConfig((p) => ({
                            ...p,
                            recordUnmappedAsPending: e.target.checked,
                          }))
                        }
                      />
                      <span>Queue Unmapped Windows Identities for Review</span>
                    </label>
                    </div>
                  </div>
                )}

                {/* MICROSOFT ENTRA ID (OIDC) SETTINGS */}
                {selectedProvider.providerId === 'MICROSOFT_ENTRA_OIDC' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Authorized Organizational Tenant ID (GUID)
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.tenantId || ''}
                        onChange={(e) => {
                          const tid = e.target.value.trim();
                          setDraftConfig((p) => ({
                            ...p,
                            tenantId: e.target.value,
                            issuerUrl: tid
                              ? `https://login.microsoftonline.com/${tid}/v2.0`
                              : p.issuerUrl,
                            discoveryUrl: tid
                              ? `https://login.microsoftonline.com/${tid}/v2.0/.well-known/openid-configuration`
                              : p.discoveryUrl,
                          }));
                        }}
                        placeholder="00000000-0000-0000-0000-000000000000"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Application (Client) ID
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.clientId || ''}
                        onChange={(e) => setDraftConfig((p) => ({ ...p, clientId: e.target.value }))}
                        placeholder="Entra App Registration Client ID"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Trusted Issuer URL
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.issuerUrl || ''}
                        onChange={(e) => setDraftConfig((p) => ({ ...p, issuerUrl: e.target.value }))}
                        placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Registered Redirect URI (Configure in Microsoft Entra App Registration)
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          disabled={!canModifyAuth}
                          value={
                            draftConfig.redirectUri ||
                            runtimeInfo?.suggestedRedirectUris?.MICROSOFT_ENTRA_OIDC ||
                            ''
                          }
                          onChange={(e) =>
                            setDraftConfig((p) => ({ ...p, redirectUri: e.target.value }))
                          }
                          className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            handleCopyText(
                              draftConfig.redirectUri ||
                                runtimeInfo?.suggestedRedirectUris?.MICROSOFT_ENTRA_OIDC ||
                                '',
                              'Entra Redirect URI'
                            )
                          }
                          className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1 cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" /> Copy
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Client Authentication Method
                      </label>
                      <select
                        disabled={!canModifyAuth}
                        value={draftConfig.clientAuthMethod || 'client_secret_post'}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, clientAuthMethod: e.target.value }))
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      >
                        <option value="client_secret_post">Confidential Client Secret (POST)</option>
                        <option value="client_secret_basic">Confidential Client Secret (Basic)</option>
                        <option value="none">Public Client (PKCE Only)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Client Secret (Secret Vault)
                        {selectedProvider.hasSecretConfigured && (
                          <span className="ml-1.5 text-emerald-600 dark:text-emerald-400 font-normal">
                            Saved
                          </span>
                        )}
                      </label>
                      <input
                        type="password"
                        disabled={!canModifyAuth || draftConfig.clientAuthMethod === 'none'}
                        value={draftSecret}
                        onChange={(e) => setDraftSecret(e.target.value)}
                        placeholder={
                          selectedProvider.hasSecretConfigured
                            ? '•••••••••••••••• (stored in Vault)'
                            : 'Enter Entra Client Secret'
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs disabled:opacity-50"
                      />
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canModifyAuth}
                        checked={draftConfig.pkceEnabled !== false}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, pkceEnabled: e.target.checked }))
                        }
                      />
                      <span>Enforce PKCE (S256)</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canModifyAuth}
                        checked={draftConfig.recordUnmappedAsPending !== false}
                        onChange={(e) =>
                          setDraftConfig((p) => ({
                            ...p,
                            recordUnmappedAsPending: e.target.checked,
                          }))
                        }
                      />
                      <span>Queue Unmapped Entra Identities for Review</span>
                    </label>
                  </div>
                )}

                {/* AD FS (OIDC) SETTINGS */}
                {selectedProvider.providerId === 'ADFS_OIDC' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                    <div className="sm:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Trusted AD FS Federation Server HTTPS URL
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.federationServerUrl || ''}
                        onChange={(e) => {
                          const base = e.target.value.trim().replace(/\/+$/, '');
                          setDraftConfig((p) => ({
                            ...p,
                            federationServerUrl: e.target.value,
                            issuerUrl: base,
                            discoveryUrl: base ? `${base}/.well-known/openid-configuration` : '',
                          }));
                        }}
                        placeholder="https://adfs.corp.example.com/adfs"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        AD FS Application Group Client ID
                      </label>
                      <input
                        type="text"
                        disabled={!canModifyAuth}
                        value={draftConfig.clientId || ''}
                        onChange={(e) => setDraftConfig((p) => ({ ...p, clientId: e.target.value }))}
                        placeholder="AD FS Server Application Client ID"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Immutable Subject Claim
                      </label>
                      <select
                        disabled={!canModifyAuth}
                        value={draftConfig.subjectClaim || 'sub'}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, subjectClaim: e.target.value }))
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      >
                        <option value="sub">sub (Standard OIDC Subject)</option>
                        <option value="objectguid">objectguid (AD ObjectGUID)</option>
                        <option value="upn">upn (Active Directory UPN)</option>
                      </select>
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Registered Redirect URI (Configure in AD FS Application Group)
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          disabled={!canModifyAuth}
                          value={
                            draftConfig.redirectUri ||
                            runtimeInfo?.suggestedRedirectUris?.ADFS_OIDC ||
                            ''
                          }
                          onChange={(e) =>
                            setDraftConfig((p) => ({ ...p, redirectUri: e.target.value }))
                          }
                          className="flex-1 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            handleCopyText(
                              draftConfig.redirectUri ||
                                runtimeInfo?.suggestedRedirectUris?.ADFS_OIDC ||
                                '',
                              'AD FS Redirect URI'
                            )
                          }
                          className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1 cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" /> Copy
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        Client Authentication Method
                      </label>
                      <select
                        disabled={!canModifyAuth}
                        value={draftConfig.clientAuthMethod || 'client_secret_post'}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, clientAuthMethod: e.target.value }))
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      >
                        <option value="client_secret_post">Confidential Client Secret (POST)</option>
                        <option value="client_secret_basic">Confidential Client Secret (Basic)</option>
                        <option value="none">Native / Public Client</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                        AD FS Client Secret (Secret Vault)
                        {selectedProvider.hasSecretConfigured && (
                          <span className="ml-1.5 text-emerald-600 dark:text-emerald-400 font-normal">
                            Saved
                          </span>
                        )}
                      </label>
                      <input
                        type="password"
                        disabled={!canModifyAuth || draftConfig.clientAuthMethod === 'none'}
                        value={draftSecret}
                        onChange={(e) => setDraftSecret(e.target.value)}
                        placeholder={
                          selectedProvider.hasSecretConfigured
                            ? '•••••••••••••••• (stored in Vault)'
                            : 'Enter AD FS Client Secret'
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs disabled:opacity-50"
                      />
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canModifyAuth}
                        checked={draftConfig.pkceEnabled !== false}
                        onChange={(e) =>
                          setDraftConfig((p) => ({ ...p, pkceEnabled: e.target.checked }))
                        }
                      />
                      <span>Enable PKCE S256 (AD FS 2019/2022)</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!canModifyAuth}
                        checked={draftConfig.recordUnmappedAsPending !== false}
                        onChange={(e) =>
                          setDraftConfig((p) => ({
                            ...p,
                            recordUnmappedAsPending: e.target.checked,
                          }))
                        }
                      />
                      <span>Queue Unmapped AD FS Identities for Review</span>
                    </label>
                  </div>
                )}

                {testResult && (
                  <div
                    className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
                      testResult.ok
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                        : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                    }`}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="font-semibold">Status: {testResult.configStatus}</div>
                      <div className="mt-0.5">{testResult.message}</div>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {selectedProvider.lastLiveVerifiedAt
                      ? `Last live sign-in verified: ${selectedProvider.lastLiveVerifiedAt.slice(0, 19).replace('T', ' ')} UTC`
                      : selectedProvider.lastTestedAt
                      ? `Last tested: ${selectedProvider.lastTestedAt.slice(0, 19).replace('T', ' ')} UTC`
                      : 'Not yet tested'}
                  </div>
                  <div className="flex items-center gap-2">
                    {canModifyAuth && (
                      <>
                        <button
                          type="button"
                          onClick={handleTestProvider}
                          disabled={testing || saving}
                          className="px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          <FlaskConical className="w-3.5 h-3.5" />
                          <span>{testing ? 'Testing...' : 'Test Discovery / Readiness'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleSaveProvider}
                          disabled={saving}
                          className="px-4 py-2 rounded-lg ap-btn-primary text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          <Save className="w-3.5 h-3.5" />
                          <span>{saving ? 'Saving...' : 'Save Configuration'}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: NORMALIZED EXTERNAL IDENTITY MAPPINGS */}
      {subTab === 'identities' && (
        <div className="space-y-5">
          {canModifyAuth && (
            <form
              onSubmit={handleLinkIdentity}
              className="ap-surface rounded-xl border p-5 space-y-4 shadow-xs"
            >
              <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-slate-100">
                <Plus className="w-4 h-4 text-indigo-500" />
                <span>Link External Identity to Existing AssetPlus Account</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Internal AssetPlus User
                  </label>
                  <select
                    required
                    value={linkUserId}
                    onChange={(e) => setLinkUserId(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  >
                    <option value="">Select active user...</option>
                    {allUsers
                      .filter((u) => u.is_active !== 0)
                      .map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_name} ({u.username})
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Authentication Provider
                  </label>
                  <select
                    value={linkProviderId}
                    onChange={(e) => setLinkProviderId(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  >
                    <option value="MICROSOFT_ENTRA_OIDC">Microsoft Entra ID (OIDC)</option>
                    <option value="ADFS_OIDC">AD FS (OIDC)</option>
                    <option value="IIS_WINDOWS_AUTH">IIS Windows Authentication</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Validated Issuer / Tenant ID / AD Domain
                  </label>
                  <input
                    type="text"
                    required
                    value={linkIssuer}
                    onChange={(e) => setLinkIssuer(e.target.value)}
                    placeholder={
                      linkProviderId === 'IIS_WINDOWS_AUTH'
                        ? 'CORP'
                        : linkProviderId === 'MICROSOFT_ENTRA_OIDC'
                        ? 'Tenant GUID'
                        : 'https://adfs.corp.example.com/adfs'
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Immutable External Subject (oid / sub / DOMAIN\user)
                  </label>
                  <input
                    type="text"
                    required
                    value={linkSubject}
                    onChange={(e) => setLinkSubject(e.target.value)}
                    placeholder={
                      linkProviderId === 'IIS_WINDOWS_AUTH' ? 'CORP\\jdoe' : 'Immutable oid or sub'
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    External UPN / Username (Informational)
                  </label>
                  <input
                    type="text"
                    value={linkUsername}
                    onChange={(e) => setLinkUsername(e.target.value)}
                    placeholder="jdoe@corp.example.com"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                </div>
                <div className="flex items-end">
                  <button
                    type="submit"
                    disabled={linking}
                    className="w-full py-2 px-4 rounded-lg ap-btn-primary text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Link2 className="w-3.5 h-3.5" />
                    <span>{linking ? 'Linking...' : 'Link External Identity'}</span>
                  </button>
                </div>
              </div>
            </form>
          )}

          <div className="ap-surface rounded-xl border overflow-hidden shadow-xs">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
                Linked External Identities ({identities.length})
              </div>
              <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showRevoked}
                  onChange={(e) => setShowRevoked(e.target.checked)}
                />
                <span>Include revoked links</span>
              </label>
            </div>

            {identities.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No external identities linked yet. All authorization remains governed by Enterprise RBAC on internal AssetPlus accounts.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">Internal Account</th>
                      <th className="px-4 py-2.5 font-semibold">Provider</th>
                      <th className="px-4 py-2.5 font-semibold">Issuer / Tenant / Domain</th>
                      <th className="px-4 py-2.5 font-semibold">Immutable Subject</th>
                      <th className="px-4 py-2.5 font-semibold">Status</th>
                      <th className="px-4 py-2.5 font-semibold text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {identities.map((row) => (
                      <tr key={row.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-2.5">
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            {row.userDisplayName || row.username}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500">{row.username}</div>
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px]">{row.providerId}</td>
                        <td className="px-4 py-2.5 font-mono text-[11px] max-w-[200px] truncate">
                          {row.issuerOrTenant}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px] max-w-[220px] truncate">
                          {row.externalSubject}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                              row.status === 'ACTIVE'
                                ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-500 border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {row.status === 'ACTIVE' && canModifyAuth && (
                            <button
                              type="button"
                              onClick={() => handleRevokeIdentity(row.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-[11px] font-semibold cursor-pointer"
                            >
                              <Unlink className="w-3 h-3" /> Revoke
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
        </div>
      )}

      {/* SUB-TAB 3: PENDING EXTERNAL IDENTITIES REVIEW QUEUE */}
      {subTab === 'pending' && (
        <div className="ap-surface rounded-xl border overflow-hidden shadow-xs">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
            <div className="text-xs font-bold text-slate-900 dark:text-slate-100">
              Pending External Identity Access Requests ({pendingList.length})
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Unmapped external users are denied access automatically. Review and explicitly link approved identities to an existing internal account with least-privilege RBAC roles.
            </p>
          </div>

          {pendingList.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No pending external identity requests awaiting review.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {pendingList.map((item) => (
                <div
                  key={item.id}
                  className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                        {item.providerId}
                      </span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {item.displayName || item.externalUsername || item.externalSubject}
                      </span>
                      <span className="text-[11px] text-slate-500">
                        ({item.attemptCount} attempt{item.attemptCount === 1 ? '' : 's'})
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Issuer/Tenant: {item.issuerOrTenant} · Subject: {item.externalSubject}
                    </div>
                  </div>
                  {canModifyAuth && (
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={pendingTargetUser[item.id] || ''}
                        onChange={(e) =>
                          setPendingTargetUser((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        className="px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      >
                        <option value="">Link to user...</option>
                        {allUsers
                          .filter((u) => u.is_active !== 0)
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.display_name} ({u.username})
                            </option>
                          ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => handleApprovePending(item)}
                        className="px-3 py-1.5 rounded-lg ap-btn-primary text-xs font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <UserCheck className="w-3.5 h-3.5" /> Approve &amp; Link
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDenyPending(item.id)}
                        className="px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Ban className="w-3.5 h-3.5" /> Deny
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {iisWizardOpen && (
        <IisWindowsAuthWizardModal
          isOpen={iisWizardOpen}
          onClose={() => setIisWizardOpen(false)}
          canModifyAuth={canModifyAuth}
          initialConfig={draftConfig}
          initialEnabled={draftEnabled}
          hasExistingSecret={Boolean(
            providers.find((p) => p.providerId === 'IIS_WINDOWS_AUTH')?.hasSecretConfigured
          )}
          onConfigSaved={loadAll}
          onNavigateToIdentities={() => {
            setSubTab('identities');
            setLinkProviderId('IIS_WINDOWS_AUTH');
          }}
        />
      )}
    </div>
  );
};

export default EnterpriseAuthAdminPanel;
