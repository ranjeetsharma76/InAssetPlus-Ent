import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Edit3,
  FileCheck2,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { InAssetPageHeader, InAssetPageTab } from '../components/layout/InAssetPageHeader.tsx';
import { appConfirm, appToast } from '../components/ui/FeedbackProvider.tsx';
import { SecretEntryModal } from '../components/admin/SecretEntryModal.tsx';
import {
  evaluatePassphraseStrength,
  formatTimestampCompact,
  getCategoryConfig,
  KeyAuditEventItem,
  KeyringMetadataResponse,
  RecoveryValidationResponse,
  SanitizedSecretSummary,
  SECRET_CATEGORIES,
  SecretCategory,
  SecretManagementStatusResponse,
  SelfTestResponse,
} from '../components/admin/SecretManagementTypes.ts';
import { downloadAuthenticatedFile, fetchJson } from '../lib/api.ts';
import { hasPermission, isGlobalAdminUser } from '../lib/rbacClient.ts';
import { User } from '../types/inasset.ts';

interface SecretManagementViewProps {
  currentUser: User | null;
  embedded?: boolean;
}

type SecretTabId = 'health' | 'vault' | 'rotation' | 'recovery' | 'audit';

function downloadJsonBlob(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

function formatStateLabel(raw?: string): string {
  if (!raw) return 'Unknown';
  return raw
    .split('_')
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join(' ');
}

export const SecretManagementView: React.FC<SecretManagementViewProps> = ({
  currentUser,
  embedded = false,
}) => {
  const [activeTab, setActiveTab] = useState<SecretTabId>('health');
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<SecretManagementStatusResponse | null>(null);
  const [entries, setEntries] = useState<SanitizedSecretSummary[]>([]);
  const [keyring, setKeyring] = useState<KeyringMetadataResponse | null>(null);
  const [auditEvents, setAuditEvents] = useState<KeyAuditEventItem[]>([]);
  const [auditChainValid, setAuditChainValid] = useState(true);

  // Self-test
  const [runningSelfTest, setRunningSelfTest] = useState(false);
  const [selfTestResult, setSelfTestResult] = useState<SelfTestResponse | null>(null);

  // Vault filter & modal
  const [categoryFilter, setCategoryFilter] = useState<SecretCategory | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<SanitizedSecretSummary | null>(null);
  const [savingSecret, setSavingSecret] = useState(false);

  // Key rotation
  const [rotationReason, setRotationReason] = useState('');
  const [rotatingDek, setRotatingDek] = useState(false);
  const [rotatingRmk, setRotatingRmk] = useState(false);

  // Backup export
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [backupPassphraseConfirm, setBackupPassphraseConfirm] = useState('');
  const [exportingBackup, setExportingBackup] = useState(false);

  // Validate & Restore recovery bundle
  const [bundleFileName, setBundleFileName] = useState('');
  const [bundlePayload, setBundlePayload] = useState<Record<string, unknown> | null>(null);
  const [recoveryPassphrase, setRecoveryPassphrase] = useState('');
  const [validatingBundle, setValidatingBundle] = useState(false);
  const [validationResult, setValidationResult] = useState<RecoveryValidationResponse | null>(null);
  const [restoreConfirmText, setRestoreConfirmText] = useState('');
  const [restoringBundle, setRestoringBundle] = useState(false);

  // Legacy transition actions
  const [runningLegacyAction, setRunningLegacyAction] = useState(false);

  // Audit filter
  const [auditSearch, setAuditSearch] = useState('');

  const isAdmin = useMemo(
    () =>
      Boolean(
        currentUser &&
          (isGlobalAdminUser(currentUser) ||
            hasPermission(currentUser, 'secrets.read') ||
            hasPermission(currentUser, 'secrets.manage'))
      ),
    [currentUser]
  );

  const loadAll = useCallback(async () => {
    if (!isAdmin) return;
    try {
      setLoading(true);
      const [statusData, entriesData, keysData, auditData] = await Promise.all([
        fetchJson<SecretManagementStatusResponse>('/api/admin/secrets/status'),
        fetchJson<{ entries: SanitizedSecretSummary[] }>('/api/admin/secrets/entries'),
        fetchJson<KeyringMetadataResponse>('/api/admin/secrets/keys'),
        fetchJson<{ integrity: { valid: boolean }; events: KeyAuditEventItem[] }>('/api/admin/secrets/audit'),
      ]);
      setStatus(statusData);
      setEntries(entriesData.entries || []);
      setKeyring(keysData);
      setAuditEvents(auditData.events || []);
      setAuditChainValid(auditData.integrity?.valid !== false);
    } catch (err: any) {
      appToast.error(err?.message || 'Unable to load Secret Management service status.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((e) => {
      if (categoryFilter !== 'all' && e.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        e.id.toLowerCase().includes(q) ||
        e.name.toLowerCase().includes(q) ||
        (e.description || '').toLowerCase().includes(q) ||
        JSON.stringify(e.metadata || {}).toLowerCase().includes(q)
      );
    });
  }, [entries, categoryFilter, searchQuery]);

  const filteredAudit = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return auditEvents;
    return auditEvents.filter(
      (ev) =>
        ev.action.toLowerCase().includes(q) ||
        ev.actor.toLowerCase().includes(q) ||
        ev.details.toLowerCase().includes(q) ||
        (ev.secretId || '').toLowerCase().includes(q)
    );
  }, [auditEvents, auditSearch]);

  const passphraseStrength = useMemo(
    () => evaluatePassphraseStrength(backupPassphrase),
    [backupPassphrase]
  );

  // Handlers
  const handleRunSelfTest = async () => {
    try {
      setRunningSelfTest(true);
      const res = await fetchJson<SelfTestResponse>('/api/admin/secrets/self-test', {
        method: 'POST',
      });
      setSelfTestResult(res);
      if (res.passed) {
        appToast.success(
          `Encryption self-test passed: RMK unseal, DEK unwrap, canary, AAD tamper check, and ${res.secretsVerifiedCount} secret(s) verified.`
        );
      } else {
        appToast.error(res.error || 'Encryption self-test reported failures.');
      }
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Self-test failed.');
    } finally {
      setRunningSelfTest(false);
    }
  };

  const handleSaveSecret = async (payload: {
    id: string;
    name: string;
    category: SecretCategory;
    description?: string;
    metadata: Record<string, string | number | boolean | null>;
    sensitiveValues: Record<string, string>;
    preserveExistingSensitiveFields: boolean;
  }) => {
    try {
      setSavingSecret(true);
      await fetchJson('/api/admin/secrets/entries', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      appToast.success(`Encrypted secret "${payload.id}" saved under active DEK.`);
      setModalOpen(false);
      setEditingEntry(null);
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to save encrypted secret.');
    } finally {
      setSavingSecret(false);
    }
  };

  const handleDeleteSecret = async (entry: SanitizedSecretSummary) => {
    const confirmed = await appConfirm({
      title: 'Delete Encrypted Secret',
      message: `Permanently delete "${entry.name}" (${entry.id}) from the encrypted secrets vault? Dependent integrations will stop authenticating until re-configured.`,
      confirmLabel: 'Delete Secret',
      variant: 'danger',
    });
    if (!confirmed) return;

    try {
      await fetchJson(`/api/admin/secrets/entries/${encodeURIComponent(entry.id)}`, {
        method: 'DELETE',
      });
      appToast.success(`Deleted secret "${entry.id}".`);
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Unable to delete secret.');
    }
  };

  const handleRotateDek = async () => {
    const confirmed = await appConfirm({
      title: 'Rotate Data Encryption Key (DEK)',
      message:
        'Generate a new 256-bit Data Encryption Key and re-encrypt all stored vault secrets with fresh IVs and verified parity? Existing secrets remain continuously accessible with zero downtime.',
      confirmLabel: 'Rotate DEK Now',
      variant: 'primary',
    });
    if (!confirmed) return;

    try {
      setRotatingDek(true);
      const res = await fetchJson<{
        previousDekVersion: number;
        newDekVersion: number;
        reencryptedSecrets: number;
      }>('/api/admin/secrets/rotate-dek', {
        method: 'POST',
        body: JSON.stringify({ reason: rotationReason.trim() || undefined }),
      });
      setRotationReason('');
      appToast.success(
        `Rotated DEK v${res.previousDekVersion} → v${res.newDekVersion} and re-encrypted ${res.reencryptedSecrets} secret(s). Export an updated Protected Key Backup.`
      );
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'DEK rotation failed.');
    } finally {
      setRotatingDek(false);
    }
  };

  const handleRotateRmk = async () => {
    const confirmed = await appConfirm({
      title: 'Rotate Root Master Key (RMK) & Rewrap DEKs',
      message:
        'Provision a new Root Master Key under the active platform protector and atomically rewrap all Data Encryption Keys? Remember to export a fresh Protected Key Backup afterward.',
      confirmLabel: 'Rotate RMK & Rewrap',
      variant: 'primary',
    });
    if (!confirmed) return;

    try {
      setRotatingRmk(true);
      const res = await fetchJson<{
        previousRmkVersion: number;
        newRmkVersion: number;
        newRmkFingerprint: string;
        rewrappedDekCount: number;
      }>('/api/admin/secrets/rotate-rmk', {
        method: 'POST',
        body: JSON.stringify({ reason: rotationReason.trim() || undefined }),
      });
      setRotationReason('');
      appToast.success(
        `Rotated RMK v${res.previousRmkVersion} → v${res.newRmkVersion} (${res.newRmkFingerprint}) and rewrapped ${res.rewrappedDekCount} DEK(s).`
      );
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'RMK rotation failed.');
    } finally {
      setRotatingRmk(false);
    }
  };

  const handleExportBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphraseStrength.valid) {
      appToast.warning(passphraseStrength.hint);
      return;
    }
    if (backupPassphrase !== backupPassphraseConfirm) {
      appToast.warning('Recovery passphrase confirmation does not match.');
      return;
    }

    try {
      setExportingBackup(true);
      const res = await fetchJson<{ filename: string; bundle: Record<string, unknown> }>(
        '/api/admin/secrets/backup/export',
        {
          method: 'POST',
          body: JSON.stringify({ passphrase: backupPassphrase }),
        }
      );
      downloadJsonBlob(res.filename, res.bundle);
      setBackupPassphrase('');
      setBackupPassphraseConfirm('');
      appToast.success(
        `Downloaded passphrase-protected recovery bundle (${res.filename}). Store the file and passphrase separately offline.`
      );
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Failed to export Protected Key Backup.');
    } finally {
      setExportingBackup(false);
    }
  };

  const handleUploadBundleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      setBundlePayload(parsed);
      setBundleFileName(file.name);
      setValidationResult(null);
      appToast.info(`Loaded recovery bundle "${file.name}". Enter passphrase to validate or restore.`);
    } catch {
      appToast.error('Selected file is not valid JSON.');
    }
  };

  const handleValidateBundle = async () => {
    if (!bundlePayload) {
      appToast.warning('Select a .json recovery bundle file first.');
      return;
    }
    if (!recoveryPassphrase) {
      appToast.warning('Enter the recovery passphrase to validate this bundle.');
      return;
    }
    try {
      setValidatingBundle(true);
      const res = await fetchJson<RecoveryValidationResponse>('/api/admin/secrets/backup/validate', {
        method: 'POST',
        body: JSON.stringify({ bundle: bundlePayload, passphrase: recoveryPassphrase }),
      });
      setValidationResult(res);
      if (res.valid) {
        appToast.success('Recovery bundle integrity, passphrase, and keyring unwrap verified cleanly.');
      } else {
        appToast.error(res.error || 'Recovery bundle validation failed.');
      }
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Validation failed.');
    } finally {
      setValidatingBundle(false);
    }
  };

  const handleRestoreBundle = async () => {
    if (!bundlePayload || !recoveryPassphrase) {
      appToast.warning('Upload a recovery bundle and enter its passphrase before restoring.');
      return;
    }
    if (restoreConfirmText.trim().toUpperCase() !== 'RESTORE') {
      appToast.warning('Type RESTORE in the confirmation field to authorize key recovery.');
      return;
    }

    try {
      setRestoringBundle(true);
      const res = await fetchJson<{
        rmkVersion: number;
        activeDekVersion: number;
        secretsVerified: number;
        protectorDisplayName: string;
      }>('/api/admin/secrets/recovery/restore', {
        method: 'POST',
        body: JSON.stringify({
          bundle: bundlePayload,
          passphrase: recoveryPassphrase,
          confirmPhrase: restoreConfirmText.trim(),
        }),
      });
      setRecoveryPassphrase('');
      setRestoreConfirmText('');
      setValidationResult(null);
      appToast.success(
        `Vault recovered and unlocked (RMK v${res.rmkVersion}, DEK v${res.activeDekVersion}, ${res.secretsVerified} secret(s) verified under ${res.protectorDisplayName}).`
      );
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Recovery restore failed.');
    } finally {
      setRestoringBundle(false);
    }
  };

  const handleTriggerLegacyMigration = async () => {
    try {
      setRunningLegacyAction(true);
      const res = await fetchJson<{ success: boolean; legacyMigration: { status: string; errorMessage?: string } }>(
        '/api/admin/secrets/legacy/migrate',
        { method: 'POST' }
      );
      if (res.success) {
        appToast.success(`Legacy vault migration status: ${formatStateLabel(res.legacyMigration.status)}.`);
      } else {
        appToast.error(res.legacyMigration.errorMessage || 'Legacy vault migration failed.');
      }
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Legacy migration failed.');
    } finally {
      setRunningLegacyAction(false);
    }
  };

  const handleRetireLegacyKeyfile = async () => {
    const confirmed = await appConfirm({
      title: 'Retire Legacy Colocated Keyfile',
      message:
        'Securely wipe and remove the legacy data/.inasset-config.key file? This is only permitted after verified migration to the two-level RMK/DEK hierarchy. Your pre-migration backup remains preserved.',
      confirmLabel: 'Wipe & Remove Legacy Keyfile',
      variant: 'danger',
    });
    if (!confirmed) return;

    try {
      setRunningLegacyAction(true);
      await fetchJson('/api/admin/secrets/legacy/retire-keyfile', { method: 'POST' });
      appToast.success('Legacy colocated keyfile securely wiped and removed.');
      await loadAll();
    } catch (err: any) {
      appToast.error(err?.message || 'Unable to retire legacy keyfile.');
    } finally {
      setRunningLegacyAction(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center">
        <ShieldAlert className="mx-auto mb-3 h-8 w-8 text-amber-600" />
        <h3 className="text-base font-semibold text-slate-900">Global Administrator Access Required</h3>
        <p className="mt-1 text-sm text-slate-500">
          Secret Management, key rotation, and disaster recovery controls are restricted exclusively to Global Administrators.
        </p>
      </div>
    );
  }

  const tabs: InAssetPageTab[] = [
    { id: 'health', label: 'Vault Health & Keys', icon: ShieldCheck },
    { id: 'vault', label: 'Managed Secrets', icon: Lock, count: status?.totalSecrets ?? 0 },
    { id: 'rotation', label: 'Key Rotation & Rewrap', icon: RotateCw },
    { id: 'recovery', label: 'Backup & Disaster Recovery', icon: Download },
    { id: 'audit', label: 'Key Audit Ledger', icon: FileCheck2, count: status?.auditEventCount ?? 0 },
  ];

  const isLocked = status?.vaultState === 'LOCKED_RECOVERY_REQUIRED';

  return (
    <div className={embedded ? 'space-y-6' : 'space-y-6 pb-10'}>
      {!embedded ? (
        <InAssetPageHeader
          title="Enterprise Secret Management"
          description="Automatic two-level RMK/DEK encryption hierarchy, cross-platform key protection, zero-loss rotation, and verifiable disaster recovery."
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={(id) => setActiveTab(id as SecretTabId)}
          actions={
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={loadAll}
                disabled={loading}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
              <button
                type="button"
                onClick={handleRunSelfTest}
                disabled={runningSelfTest || isLocked}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-violet-700 disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {runningSelfTest ? 'Testing...' : 'Run Encryption Self-Test'}
              </button>
            </div>
          }
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id as SecretTabId)}
                  className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {Icon && <Icon className="h-3.5 w-3.5" />}
                  <span>{tab.label}</span>
                  {typeof tab.count === 'number' && (
                    <span className="font-mono text-[11px] tabular-nums text-slate-400">
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadAll}
              disabled={loading}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={handleRunSelfTest}
              disabled={runningSelfTest || isLocked}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {runningSelfTest ? 'Testing...' : 'Run Self-Test'}
            </button>
          </div>
        </div>
      )}

      {/* Fail-Closed Locked Recovery or Missing Production Prerequisite Banner */}
      {(isLocked || status?.protector.prerequisiteMissing) && (
        <div className="flex flex-col gap-3 rounded-xl border border-red-200 bg-red-50 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
            <div>
              <h3 className="text-sm font-semibold text-red-900">
                {status?.protector.prerequisiteMissing
                  ? 'Production Key Protector Prerequisite Required (Fail-Safe Guard Active)'
                  : 'Vault Locked — Administrator Recovery Required (Fail-Closed Protection Active)'}
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-red-800">
                {status?.protector.prerequisiteInstructions ||
                  status?.lockedReason ||
                  'The Root Master Key could not be unsealed on this host. Keys are never silently regenerated to prevent permanent data loss. Upload a Protected Key Backup to unlock.'}
              </p>
            </div>
          </div>
          {!status?.protector.prerequisiteMissing && (
            <button
              type="button"
              onClick={() => setActiveTab('recovery')}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-red-600 px-4 py-2 text-xs font-medium text-white hover:bg-red-700"
            >
              <Upload className="h-3.5 w-3.5" />
              Open Recovery Restore
            </button>
          )}
        </div>
      )}

      {/* Non-Production Software Custody Advisory */}
      {!isLocked && status && !status.protector.prerequisiteMissing && !status.protector.productionGrade && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-5 py-3.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div className="text-xs leading-relaxed text-amber-900">
            <span className="font-semibold">Non-Production Key Custody Active:</span>{' '}
            This instance is using local persistent software sealing for development/preview. Before production deployment on Linux or containers, configure Azure Key Vault Managed Identity or an orchestrator-managed secret (<span className="font-mono">INDOZUKI_MASTER_KEY_FILE</span>).
          </div>
        </div>
      )}

      {/* TAB 1: VAULT HEALTH & KEY HIERARCHY */}
      {activeTab === 'health' && (
        <div className="space-y-6">
          {/* Required Enterprise Status Strip (Single-Elevation, Clean Unboxed Metadata) */}
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Key Management Status</div>
              <div className="mt-2 flex items-center gap-2">
                {status?.vaultState === 'HEALTHY' ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : (
                  <XCircle className="h-4 w-4 text-red-600" />
                )}
                <span
                  className={`text-base font-semibold ${
                    status?.vaultState === 'HEALTHY' ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {formatStateLabel(status?.vaultState)}
                </span>
              </div>
              <div className="mt-1.5 text-xs text-slate-500">
                Provisioning: {formatStateLabel(status?.provisioningStatus)}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Active Key Versions</div>
              <div className="mt-2 font-mono text-base font-semibold tabular-nums text-slate-900">
                RMK v{status?.activeRmkVersion || 0} / DEK v{status?.activeDekVersion || 0}
              </div>
              <div className="mt-1.5 font-mono text-xs tabular-nums text-slate-500">
                Fingerprint: {status?.activeRmkFingerprint || 'Unavailable'} · {status?.totalDekVersions || 0} DEK(s)
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Recovery Readiness</div>
              <div className="mt-2 flex items-center gap-2">
                {status?.recoveryReadiness === 'READY' ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : status?.recoveryReadiness === 'RECOVERY_REQUIRED' ? (
                  <XCircle className="h-4 w-4 text-red-600" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                )}
                <span
                  className={`text-base font-semibold ${
                    status?.recoveryReadiness === 'READY'
                      ? 'text-emerald-700'
                      : status?.recoveryReadiness === 'RECOVERY_REQUIRED'
                      ? 'text-red-700'
                      : 'text-amber-700'
                  }`}
                >
                  {formatStateLabel(status?.recoveryReadiness)}
                </span>
              </div>
              <div className="mt-1.5 font-mono text-xs tabular-nums text-slate-500">
                Last backup: {formatTimestampCompact(status?.lastBackupAt)}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-medium text-slate-500">Encryption Health & Rotation</div>
              <div className="mt-2 flex items-center gap-2">
                {status?.encryptionHealth === 'HEALTHY' ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                ) : status?.encryptionHealth === 'WARNING' ? (
                  <AlertTriangle className="h-4 w-4 text-amber-600" />
                ) : (
                  <XCircle className="h-4 w-4 text-red-600" />
                )}
                <span className="text-base font-semibold text-slate-900">
                  {formatStateLabel(status?.encryptionHealth)}
                </span>
              </div>
              <div className="mt-1.5 font-mono text-xs tabular-nums text-slate-500">
                Last rotation: {formatTimestampCompact(status?.lastRotationAt)}
              </div>
            </div>
          </div>

          {/* Two-Column Details: Platform Protection & Two-Level Hierarchy */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div className="rounded-xl border border-slate-200 bg-white p-6">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">Platform Protection Mechanism</h3>
                <span className="font-mono text-xs text-slate-500">
                  OS: {status?.protector.platform || 'unknown'}
                </span>
              </div>
              <div className="mt-4 space-y-3 text-sm">
                <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                  <span className="text-xs text-slate-500">Active RMK Protector</span>
                  <span className="text-right text-xs font-semibold text-slate-900">
                    {status?.protector.displayName || 'Detecting...'}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                  <span className="text-xs text-slate-500">Key Custody Boundary</span>
                  <span className="text-right font-mono text-xs text-slate-700">
                    {status?.protector.storageLocationLabel || 'Out-of-data OS keystore'}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                  <span className="text-xs text-slate-500">Custody Classification</span>
                  <span
                    className={`text-right text-xs font-semibold ${
                      status?.protector.productionGrade ? 'text-emerald-700' : 'text-amber-700'
                    }`}
                  >
                    {status?.protector.productionGrade
                      ? status?.protector.portableWrappedRmk
                        ? 'Production Grade · Portable Multi-Instance'
                        : 'Production Grade · Host-Bound'
                      : 'Non-Production Software Custody'}
                  </span>
                </div>
                {status?.protector.keyVaultKeyVersion && (
                  <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                    <span className="text-xs text-slate-500">Azure Key Vault Key Version</span>
                    <span className="text-right font-mono text-xs text-slate-700">
                      {status.protector.keyVaultKeyVersion}
                    </span>
                  </div>
                )}
                {status?.protector.dpapiScope && (
                  <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                    <span className="text-xs text-slate-500">Windows DPAPI Scope & ACLs</span>
                    <span className="text-right font-mono text-xs text-slate-700">
                      {status.protector.dpapiScope} · {status.protector.aclEnforced ? 'NTFS ACL Enforced' : 'Standard'}
                    </span>
                  </div>
                )}
                <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                  <span className="text-xs text-slate-500">Active Operational Database</span>
                  <span className="text-right font-mono text-xs font-medium text-slate-900">
                    {status?.activeDatabaseProvider === 'mssql' ? 'Microsoft SQL Server' : 'SQLite'}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
                  <span className="text-xs text-slate-500">Provisioned On</span>
                  <span className="text-right font-mono text-xs tabular-nums text-slate-700">
                    {formatTimestampCompact(status?.provisionedAt)}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-slate-500">Audit Chain Verification</span>
                  <span
                    className={`text-right text-xs font-medium ${
                      auditChainValid ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {auditChainValid
                      ? `SHA-256 Chain Verified (${status?.auditEventCount || 0} events)`
                      : 'Audit Chain Discrepancy Detected'}
                  </span>
                </div>
              </div>
              <p className="mt-4 border-t border-slate-100 pt-3 text-xs leading-relaxed text-slate-500">
                {status?.protector.scopeDescription}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-6">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">Two-Level Key Hierarchy & Recovery Posture</h3>
                <span className="font-mono text-xs text-slate-500">AES-256-GCM + AAD</span>
              </div>
              <div className="mt-4 space-y-3">
                <div className="flex items-start gap-3 border-b border-slate-100 pb-3">
                  <Server className="mt-0.5 h-4 w-4 shrink-0 text-violet-600" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900">
                        Level 1 — Root Master Key (RMK v{status?.activeRmkVersion || 0})
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-500">
                        {status?.activeRmkFingerprint || 'Locked'}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Protected outside the application data folder via platform custody; strictly wraps Data Encryption Keys.
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 border-b border-slate-100 pb-3">
                  <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-violet-600" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900">
                        Level 2 — Data Encryption Key (DEK v{status?.activeDekVersion || 0})
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-slate-500">
                        {status?.totalSecrets || 0} encrypted secret(s)
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      256-bit CSPRNG key encrypting all database, SMTP, LDAP, API, and custom secrets with per-record 96-bit IVs and AAD binding.
                    </p>
                  </div>
                </div>

                <div className="pt-1">
                  <div className="text-xs font-medium text-slate-700">Recovery Advisory</div>
                  <p className="mt-1 text-xs leading-relaxed text-slate-500">
                    {status?.recoveryReadinessReason}
                  </p>
                  {status?.recoveryReadiness !== 'READY' && !isLocked && (
                    <button
                      type="button"
                      onClick={() => setActiveTab('recovery')}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Export Protected Key Backup
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Live Cryptographic Self-Test Breakdown (when run) */}
          {selfTestResult && (
            <div className="rounded-xl border border-slate-200 bg-white p-6">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <h3 className="text-sm font-semibold text-slate-900">Latest Cryptographic Self-Test Report</h3>
                <span className="font-mono text-xs tabular-nums text-slate-500">
                  {formatTimestampCompact(selfTestResult.testedAt)}
                </span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-4 text-xs sm:grid-cols-3 lg:grid-cols-6">
                {[
                  { label: 'RMK Unseal', ok: selfTestResult.rmkUnsealOk },
                  { label: 'DEK Unwrap', ok: selfTestResult.dekUnwrapOk },
                  { label: 'Canary Integrity', ok: selfTestResult.canaryDecryptOk },
                  { label: 'AES-GCM Round-Trip', ok: selfTestResult.roundTripEncryptDecryptOk },
                  { label: 'AAD Tamper Reject', ok: selfTestResult.aadTamperRejectionOk },
                  {
                    label: `Secrets (${selfTestResult.secretsVerifiedCount} OK / ${selfTestResult.secretsFailedCount} Fail)`,
                    ok: selfTestResult.secretsFailedCount === 0,
                  },
                ].map((item) => (
                  <div key={item.label} className="flex items-center gap-2">
                    {item.ok ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                    ) : (
                      <XCircle className="h-4 w-4 shrink-0 text-red-600" />
                    )}
                    <span className="font-medium text-slate-700">{item.label}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Legacy INASSET_CONFIG_KEY Compatibility & Transition Panel */}
          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Legacy INASSET_CONFIG_KEY Vault Transition Status
                </h3>
                <p className="mt-1 text-xs text-slate-500">
                  Preserves existing encrypted SQL Server profiles during upgrade and verifies SHA-256 parity before allowing legacy keyfile retirement.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {status?.legacyMigration.status === 'PENDING' ||
                status?.legacyMigration.status === 'FAILED' ? (
                  <button
                    type="button"
                    onClick={handleTriggerLegacyMigration}
                    disabled={runningLegacyAction || isLocked}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
                  >
                    Migrate Legacy Vault Now
                  </button>
                ) : null}
                {status?.legacyMigration.legacyKeyfilePresent &&
                  status.legacyMigration.status !== 'PENDING' && (
                    <button
                      type="button"
                      onClick={handleRetireLegacyKeyfile}
                      disabled={runningLegacyAction || isLocked}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                    >
                      Retire Colocated Legacy Keyfile
                    </button>
                  )}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-100 pt-3 text-xs text-slate-600">
              <span>
                Status:{' '}
                <strong className="font-semibold text-slate-900">
                  {formatStateLabel(status?.legacyMigration.status)}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Legacy local keyfile:{' '}
                <strong className="font-medium text-slate-800">
                  {status?.legacyMigration.legacyKeyfilePresent ? 'Present on disk' : 'Not present / retired'}
                </strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                INASSET_CONFIG_KEY env var:{' '}
                <strong className="font-medium text-slate-800">
                  {status?.legacyMigration.legacyEnvVarPresent ? 'Set in environment' : 'Not set'}
                </strong>
              </span>
              {status?.legacyMigration.verifiedAt && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    Verified: {formatTimestampCompact(status.legacyMigration.verifiedAt)}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: CENTRALIZED MANAGED SECRETS VAULT */}
      {activeTab === 'vault' && (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
              <button
                type="button"
                onClick={() => setCategoryFilter('all')}
                className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  categoryFilter === 'all'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                All ({entries.length})
              </button>
              {SECRET_CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    categoryFilter === cat.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {cat.shortLabel} ({status?.secretCountsByCategory[cat.id] ?? 0})
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search secrets or hosts..."
                  className="w-56 rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
                />
              </div>
              <button
                type="button"
                disabled={isLocked}
                onClick={() => {
                  setEditingEntry(null);
                  setModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Secret
              </button>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            {filteredEntries.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <Lock className="mx-auto mb-3 h-7 w-7 text-slate-300" />
                <h4 className="text-sm font-semibold text-slate-900">No encrypted secrets in this view</h4>
                <p className="mt-1 text-xs text-slate-500">
                  Store SQL Server profiles, SMTP credentials, Active Directory bind accounts, API keys, or custom secrets under AES-256-GCM encryption.
                </p>
                {!isLocked && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingEntry(null);
                      setModalOpen(true);
                    }}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-medium text-white hover:bg-violet-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Store First Secret
                  </button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Secret Name & Identifier</th>
                      <th className="px-4 py-3 font-semibold">Category</th>
                      <th className="px-4 py-3 font-semibold">Public Metadata</th>
                      <th className="px-4 py-3 font-semibold">Encrypted Fields</th>
                      <th className="px-4 py-3 font-semibold">Key Version</th>
                      <th className="px-4 py-3 font-semibold">Updated</th>
                      <th className="px-4 py-3 text-right font-semibold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredEntries.map((entry) => {
                      const catCfg = getCategoryConfig(entry.category);
                      const metaSummary = Object.entries(entry.metadata || {})
                        .filter(([, v]) => v !== '' && v !== null && v !== undefined)
                        .slice(0, 3)
                        .map(([k, v]) => `${k}: ${String(v)}`)
                        .join(' · ');
                      return (
                        <tr key={entry.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3">
                            <div className="font-semibold text-slate-900">{entry.name}</div>
                            <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                              {entry.id} · v{entry.secretVersion}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-slate-700">{catCfg.shortLabel}</td>
                          <td className="max-w-xs truncate px-4 py-3 text-slate-600" title={metaSummary}>
                            {metaSummary || '—'}
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] text-emerald-700">
                            {entry.sensitiveFieldNames.length > 0
                              ? `${entry.sensitiveFieldNames.join(', ')} (••••••••)`
                              : 'Metadata only'}
                          </td>
                          <td className="px-4 py-3 font-mono tabular-nums text-slate-700">
                            DEK v{entry.dekVersion}
                          </td>
                          <td className="px-4 py-3 font-mono text-[11px] tabular-nums text-slate-500">
                            <div>{formatTimestampCompact(entry.updatedAt)}</div>
                            {entry.updatedBy && <div className="text-slate-400">{entry.updatedBy}</div>}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isLocked}
                                onClick={() => {
                                  setEditingEntry(entry);
                                  setModalOpen(true);
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                              >
                                <Edit3 className="h-3 w-3" />
                                Edit
                              </button>
                              <button
                                type="button"
                                disabled={isLocked}
                                onClick={() => handleDeleteSecret(entry)}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-40"
                              >
                                <Trash2 className="h-3 w-3" />
                                Delete
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: KEY ROTATION & RMK REWRAPPING */}
      {activeTab === 'rotation' && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <h3 className="text-sm font-semibold text-slate-900">Controlled Key Rotation Operations</h3>
            <p className="mt-1 text-xs text-slate-500">
              All rotation operations verify 100% decryption parity in memory before committing atomically to disk. Existing secrets remain accessible with zero manual re-entry.
            </p>

            <div className="mt-4">
              <label className="mb-1.5 block text-xs font-medium text-slate-700">
                Change Reason / Ticket Reference (Recorded in Audit Ledger)
              </label>
              <input
                type="text"
                value={rotationReason}
                onChange={(e) => setRotationReason(e.target.value)}
                placeholder="e.g. Quarterly key rotation policy CHG-2026-0412"
                className="w-full max-w-lg rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
              />
            </div>

            <div className="mt-5 grid grid-cols-1 gap-5 border-t border-slate-100 pt-5 md:grid-cols-2">
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-slate-900">
                  1. Rotate Data Encryption Key (DEK v{status?.activeDekVersion || 0} → v{(status?.activeDekVersion || 0) + 1})
                </div>
                <p className="text-xs leading-relaxed text-slate-500">
                  Mints a fresh 256-bit DEK, re-encrypts all {status?.totalSecrets || 0} vault secret(s) with new 96-bit IVs and AAD binding, verifies every secret decrypts identically, and retires the previous DEK version.
                </p>
                <button
                  type="button"
                  onClick={handleRotateDek}
                  disabled={rotatingDek || isLocked}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
                >
                  <RotateCw className={`h-3.5 w-3.5 ${rotatingDek ? 'animate-spin' : ''}`} />
                  {rotatingDek ? 'Rotating DEK...' : 'Rotate Data Encryption Key'}
                </button>
              </div>

              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-slate-900">
                  2. Rotate Root Master Key & Rewrap DEKs (RMK v{status?.activeRmkVersion || 0} → v{(status?.activeRmkVersion || 0) + 1})
                </div>
                <p className="text-xs leading-relaxed text-slate-500">
                  Generates a new Root Master Key sealed by {status?.protector.displayName} and atomically rewraps all {status?.totalDekVersions || 0} DEK version(s) without altering secret ciphertexts.
                </p>
                <button
                  type="button"
                  onClick={handleRotateRmk}
                  disabled={rotatingRmk || isLocked}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {rotatingRmk ? 'Rewrapping...' : 'Rotate RMK & Rewrap DEKs'}
                </button>
              </div>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Keyring Version Ledger</h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Fingerprints and wrapping metadata only — raw encryption keys are never exposed via API.
                </p>
              </div>
              <span className="font-mono text-xs tabular-nums text-slate-500">
                Active RMK v{keyring?.activeRmkVersion || 0} · {keyring?.activeRmkFingerprint || '—'}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">DEK Version</th>
                    <th className="px-4 py-3 font-semibold">Wrapping RMK</th>
                    <th className="px-4 py-3 font-semibold">RMK Fingerprint</th>
                    <th className="px-4 py-3 font-semibold">Cipher</th>
                    <th className="px-4 py-3 font-semibold">Status</th>
                    <th className="px-4 py-3 text-right font-semibold">Encrypted Secrets</th>
                    <th className="px-4 py-3 font-semibold">Created</th>
                    <th className="px-4 py-3 font-semibold">Retired</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(keyring?.keys || []).map((k) => (
                    <tr key={k.dekVersion} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-mono font-semibold tabular-nums text-slate-900">
                        DEK v{k.dekVersion}
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums text-slate-700">
                        RMK v{k.rmkVersion}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-600">
                        {k.rmkFingerprint}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] uppercase text-slate-600">
                        {k.algorithm}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`font-medium ${
                            k.status === 'ACTIVE' ? 'text-emerald-700' : 'text-slate-500'
                          }`}
                        >
                          {k.status === 'ACTIVE' ? 'Active' : 'Retired'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">
                        {k.secretCount}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] tabular-nums text-slate-500">
                        {formatTimestampCompact(k.createdAt)}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] tabular-nums text-slate-500">
                        {k.rotatedAt ? formatTimestampCompact(k.rotatedAt) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: BACKUP, RECOVERY & WINDOWS DPAPI GUIDANCE */}
      {activeTab === 'recovery' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Export Protected Recovery Bundle */}
            <form onSubmit={handleExportBackup} className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  1. Export Passphrase-Protected Key Backup
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">
                  Creates an offline recovery package encrypted with memory-hard scrypt + AES-256-GCM and a SHA-256 integrity checksum. Required for Windows Server DPAPI migration and disaster recovery.
                </p>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs font-medium text-slate-700">Recovery Passphrase</label>
                  <span
                    className={`text-xs font-medium ${
                      passphraseStrength.valid ? 'text-emerald-700' : 'text-amber-700'
                    }`}
                  >
                    {passphraseStrength.label}
                  </span>
                </div>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={backupPassphrase}
                  onChange={(e) => setBackupPassphrase(e.target.value)}
                  placeholder="Minimum 14 characters (upper, lower, digit, symbol)"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-500">{passphraseStrength.hint}</p>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  Confirm Recovery Passphrase
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={backupPassphraseConfirm}
                  onChange={(e) => setBackupPassphraseConfirm(e.target.value)}
                  placeholder="Re-enter recovery passphrase"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
                />
              </div>

              <div className="flex items-center justify-between border-t border-slate-100 pt-3">
                <span className="font-mono text-[11px] tabular-nums text-slate-500">
                  Last backup: {formatTimestampCompact(status?.lastBackupAt)}
                </span>
                <button
                  type="submit"
                  disabled={exportingBackup || isLocked || !passphraseStrength.valid}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {exportingBackup ? 'Encrypting Bundle...' : 'Export Key Backup'}
                </button>
              </div>
            </form>

            {/* Validate & Restore Recovery Bundle */}
            <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  2. Validate Backup or Restore Vault (Disaster Recovery)
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-500">
                  Verify any backup file non-destructively, or restore keys onto a replacement Windows/Linux server to unlock a Locked Recovery Mode vault.
                </p>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-700">
                  Select Protected Recovery Bundle (.json)
                </label>
                <div className="flex items-center gap-3">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100">
                    <Upload className="h-3.5 w-3.5" />
                    Choose Bundle File
                    <input
                      type="file"
                      accept=".json,application/json"
                      onChange={handleUploadBundleFile}
                      className="hidden"
                    />
                  </label>
                  <span className="truncate font-mono text-xs text-slate-600">
                    {bundleFileName || 'No file selected'}
                  </span>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">Bundle Passphrase</label>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={recoveryPassphrase}
                  onChange={(e) => setRecoveryPassphrase(e.target.value)}
                  placeholder="Enter passphrase used when exporting backup"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleValidateBundle}
                  disabled={validatingBundle || !bundlePayload || !recoveryPassphrase}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                >
                  <FileCheck2 className="h-3.5 w-3.5" />
                  {validatingBundle ? 'Validating...' : 'Validate Backup (Dry-Run)'}
                </button>
              </div>

              {validationResult && (
                <div
                  className={`rounded-lg border p-3 text-xs ${
                    validationResult.valid
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                      : 'border-red-200 bg-red-50 text-red-900'
                  }`}
                >
                  <div className="font-semibold">
                    {validationResult.valid
                      ? `Valid Recovery Bundle — RMK v${validationResult.bundleRmkVersion} · DEK v${validationResult.bundleActiveDekVersion} (${validationResult.bundleDekCount} key version(s))`
                      : validationResult.error || 'Bundle validation failed'}
                  </div>
                  {validationResult.valid && (
                    <div className="mt-1 font-mono text-[11px]">
                      SHA-256 Verified · Passphrase Verified · Source: {validationResult.sourcePlatform} ({validationResult.sourceProtectorType})
                    </div>
                  )}
                  {validationResult.warnings.length > 0 && (
                    <ul className="mt-1.5 list-disc pl-4 text-[11px]">
                      {validationResult.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <div className="border-t border-slate-100 pt-3 space-y-2.5">
                <label className="block text-xs font-medium text-slate-700">
                  Type <span className="font-mono font-semibold text-slate-900">RESTORE</span> to re-seal RMK onto this host and unlock vault
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={restoreConfirmText}
                    onChange={(e) => setRestoreConfirmText(e.target.value)}
                    placeholder="Type RESTORE"
                    className="w-40 rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleRestoreBundle}
                    disabled={
                      restoringBundle ||
                      !bundlePayload ||
                      !recoveryPassphrase ||
                      restoreConfirmText.trim().toUpperCase() !== 'RESTORE'
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {restoringBundle ? 'Restoring Vault...' : 'Restore & Unlock Vault'}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Windows DPAPI Scope & Server Migration Runbook */}
          <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-5">
            <h3 className="text-sm font-semibold text-slate-900">
              Windows Server DPAPI Scope, Service-Account & Server-Replacement Procedures
            </h3>
            <div className="grid grid-cols-1 gap-5 text-xs leading-relaxed text-slate-600 md:grid-cols-3">
              <div>
                <div className="font-semibold text-slate-900">Dedicated Service Account (CurrentUser)</div>
                <p className="mt-1">{status?.dpapiGuidance.currentUserScopeSummary}</p>
              </div>
              <div>
                <div className="font-semibold text-slate-900">Machine Scope (LocalMachine + Auto ACLs)</div>
                <p className="mt-1">{status?.dpapiGuidance.localMachineScopeSummary}</p>
              </div>
              <div>
                <div className="font-semibold text-slate-900">Portability & Recovery Policy</div>
                <p className="mt-1">{status?.dpapiGuidance.migrationRequirement}</p>
              </div>
            </div>
            {(status?.dpapiGuidance.serviceAccountChangeProcedure ||
              status?.dpapiGuidance.serverReplacementProcedure) && (
              <div className="grid grid-cols-1 gap-5 border-t border-slate-100 pt-4 text-xs leading-relaxed text-slate-600 md:grid-cols-2">
                {status?.dpapiGuidance.serviceAccountChangeProcedure && (
                  <div>
                    <div className="font-semibold text-slate-900">Service-Account Change Procedure</div>
                    <p className="mt-1">{status.dpapiGuidance.serviceAccountChangeProcedure}</p>
                  </div>
                )}
                {status?.dpapiGuidance.serverReplacementProcedure && (
                  <div>
                    <div className="font-semibold text-slate-900">Server Replacement & OS Rebuild Procedure</div>
                    <p className="mt-1">{status.dpapiGuidance.serverReplacementProcedure}</p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 5: TAMPER-EVIDENT KEY OPERATIONS AUDIT LEDGER */}
      {activeTab === 'audit' && (
        <div className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="Filter actions, actors, secret IDs..."
                  className="w-64 rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-violet-500 focus:outline-none"
                />
              </div>
              <span
                className={`text-xs font-medium ${
                  auditChainValid ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {auditChainValid ? 'Tamper-evident hash chain valid' : 'Hash chain integrity error'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  try {
                    await downloadAuthenticatedFile(
                      '/api/admin/secrets/audit?format=csv',
                      'indozuki_secret_audit_ledger.csv'
                    );
                    appToast.success('Downloaded Secret Management audit CSV.');
                  } catch (err: any) {
                    appToast.error(err?.message || 'Audit CSV download failed.');
                  }
                }}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await downloadAuthenticatedFile(
                      '/api/admin/secrets/audit?format=json',
                      'indozuki_secret_audit_ledger.json'
                    );
                    appToast.success('Downloaded Secret Management audit JSON.');
                  } catch (err: any) {
                    appToast.error(err?.message || 'Audit JSON download failed.');
                  }
                }}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" />
                Export JSON
              </button>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Timestamp</th>
                    <th className="px-4 py-3 font-semibold">Operation</th>
                    <th className="px-4 py-3 font-semibold">Outcome</th>
                    <th className="px-4 py-3 font-semibold">Actor</th>
                    <th className="px-4 py-3 font-semibold">Versions</th>
                    <th className="px-4 py-3 font-semibold">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredAudit.map((ev) => (
                    <tr key={ev.id} className="hover:bg-slate-50/70">
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] tabular-nums text-slate-500">
                        {formatTimestampCompact(ev.timestamp)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-medium text-slate-900">
                        {formatStateLabel(ev.action)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <span
                          className={`font-medium ${
                            ev.outcome === 'SUCCESS'
                              ? 'text-emerald-700'
                              : ev.outcome === 'BLOCKED'
                              ? 'text-amber-700'
                              : 'text-red-700'
                          }`}
                        >
                          {ev.outcome}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] text-slate-600">
                        {ev.actor}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] tabular-nums text-slate-500">
                        {ev.rmkVersion ? `RMK v${ev.rmkVersion}` : '—'}
                        {ev.dekVersion ? ` / DEK v${ev.dekVersion}` : ''}
                      </td>
                      <td className="px-4 py-3 text-slate-600">{ev.details}</td>
                    </tr>
                  ))}
                  {filteredAudit.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                        No key-management audit events match your filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <SecretEntryModal
        open={modalOpen}
        editingEntry={editingEntry}
        defaultCategory={categoryFilter === 'all' ? 'smtp' : categoryFilter}
        saving={savingSecret}
        onClose={() => {
          setModalOpen(false);
          setEditingEntry(null);
        }}
        onSave={handleSaveSecret}
      />
    </div>
  );
};
