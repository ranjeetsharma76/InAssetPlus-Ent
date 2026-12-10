import React, { useCallback, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Database,
  HardDrive,
  History,
  KeyRound,
  LogOut,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import { ThemeSwitcher } from '../theme/ThemeSwitcher.tsx';
import type { ProvisioningStatusDto } from './EnterpriseInstallationWizard.tsx';
import type { BackupRestorePreview } from '../../types/inasset.ts';

interface EnterpriseRecoveryConsoleProps {
  status: ProvisioningStatusDto;
  onRecovered: () => void;
  onOpenSetupWizard?: () => void;
}

async function recFetch<T>(
  url: string,
  options: RequestInit & { token?: string | null } = {}
): Promise<T> {
  const { token, headers, ...rest } = options;
  const merged = new Headers(headers || {});
  if (token) merged.set('X-InAsset-Provisioning-Token', token);
  if (rest.body && !merged.has('Content-Type')) {
    merged.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...rest, headers: merged, cache: 'no-store' });
  const text = await res.text();
  let parsed: any = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text || `Request failed with HTTP ${res.status}` };
  }
  if (!res.ok) {
    const err = new Error(parsed?.error || `Request failed with HTTP ${res.status}`) as Error & {
      code?: string;
      status?: number;
    };
    err.code = parsed?.code;
    err.status = res.status;
    throw err;
  }
  return parsed as T;
}

export const EnterpriseRecoveryConsole: React.FC<EnterpriseRecoveryConsoleProps> = ({
  status,
  onRecovered,
  onOpenSetupWizard,
}) => {
  // Memory-only recovery authorization credentials (NEVER persisted in browser storage)
  const [recoveryTokenInput, setRecoveryTokenInput] = useState('');
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'diagnostics' | 'backups' | 'vault' | 'lifecycle'>('diagnostics');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [recoveredToReady, setRecoveredToReady] = useState(false);

  const [diagnostics, setDiagnostics] = useState<any | null>(null);
  const [backups, setBackups] = useState<any[]>([]);
  const [backupRestoreSource, setBackupRestoreSource] = useState<'local' | 'server'>('local');
  const [selectedBackup, setSelectedBackup] = useState<string>('');
  const [validationResult, setValidationResult] = useState<any | null>(null);
  const [restoreReason, setRestoreReason] = useState('');
  const [restoreConfirm, setRestoreConfirm] = useState('');

  // Wave 6K: Local Computer Upload inside Recovery Console
  const localFileRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [stagedUploadId, setStagedUploadId] = useState<string | null>(null);
  const [uploadedPreview, setUploadedPreview] = useState<BackupRestorePreview | null>(null);

  // Vault Protected Key Backup Recovery
  const [bundleJsonText, setBundleJsonText] = useState('');
  const [bundlePassphrase, setBundlePassphrase] = useState('');

  // Fresh Reprovision Explicit Confirmation
  const [reprovReason, setReprovReason] = useState('');
  const [reprovConfirm, setReprovConfirm] = useState('');

  const loadDiagnosticsAndBackups = useCallback(async (tok: string) => {
    const [diag, bkp] = await Promise.all([
      recFetch<any>('/api/provisioning/recovery/diagnostics', { token: tok }),
      recFetch<{ backups: any[] }>('/api/provisioning/recovery/backups', { token: tok }),
    ]);
    setDiagnostics(diag);
    setBackups(bkp.backups || []);
    if (bkp.backups?.length) {
      if (!selectedBackup) setSelectedBackup(bkp.backups[0].filename);
    } else {
      setBackupRestoreSource('local');
    }
  }, [selectedBackup]);

  const handleAuthorizeRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoveryTokenInput.trim()) {
      setErrorMsg('Enter the host-issued recovery authorization token.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await recFetch<{ sessionToken: string }>('/api/provisioning/recovery/session', {
        method: 'POST',
        body: JSON.stringify({ recoveryToken: recoveryTokenInput.trim() }),
      });
      setSessionToken(res.sessionToken);
      setRecoveryTokenInput('');
      await loadDiagnosticsAndBackups(res.sessionToken);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to authorize recovery session.');
    } finally {
      setBusy(false);
    }
  };

  const handleValidateBackup = async (filename: string) => {
    if (!sessionToken || !filename) return;
    setBusy(true);
    setErrorMsg(null);
    setValidationResult(null);
    try {
      const res = await recFetch<any>('/api/provisioning/recovery/backups/validate', {
        method: 'POST',
        token: sessionToken,
        body: JSON.stringify({ filename }),
      });
      setValidationResult(res);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Backup validation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReconnectDatabase = async () => {
    if (!sessionToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await recFetch<any>('/api/provisioning/recovery/database/reconnect', {
        method: 'POST',
        token: sessionToken,
        body: JSON.stringify({ reason: 'Operator triggered database verification and re-attachment via Recovery Console.' }),
      });
      setSuccessMsg(res.message);
      if (res.businessApiReady) {
        setRecoveredToReady(true);
        setSessionToken(null);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Database reconnection failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUploadRecoveryBackupFile = (file: File) => {
    if (!sessionToken || !file) return;
    setUploadingLocal(true);
    setUploadPct(0);
    setErrorMsg(null);
    setSuccessMsg(null);

    if (stagedUploadId) {
      recFetch(`/api/provisioning/recovery/backups/upload/${encodeURIComponent(stagedUploadId)}`, {
        method: 'DELETE',
        token: sessionToken,
      }).catch(() => {});
      setStagedUploadId(null);
      setUploadedPreview(null);
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/provisioning/recovery/backups/upload', true);
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    xhr.setRequestHeader('X-InAsset-Provisioning-Token', sessionToken);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Backup-Filename', encodeURIComponent(file.name));

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        setUploadPct(Math.min(99, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      setUploadingLocal(false);
      setUploadPct(100);
      let parsed: any = {};
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        parsed = { error: xhr.responseText || `Upload failed (HTTP ${xhr.status})` };
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed.success && parsed.preview) {
        setStagedUploadId(parsed.uploadId);
        setUploadedPreview(parsed.preview);
        setSuccessMsg(`Backup "${parsed.preview.displayName}" uploaded and validated for recovery.`);
      } else {
        setStagedUploadId(null);
        setUploadedPreview(null);
        setErrorMsg(parsed.error || `Uploaded recovery archive failed validation (HTTP ${xhr.status}).`);
      }
    };

    xhr.onerror = () => {
      setUploadingLocal(false);
      setUploadPct(0);
      setErrorMsg('Network error while uploading recovery backup archive.');
    };

    xhr.send(file);
  };

  const handleDiscardRecoveryUpload = async () => {
    if (sessionToken && stagedUploadId) {
      await recFetch(`/api/provisioning/recovery/backups/upload/${encodeURIComponent(stagedUploadId)}`, {
        method: 'DELETE',
        token: sessionToken,
      }).catch(() => {});
    }
    setStagedUploadId(null);
    setUploadedPreview(null);
    setUploadPct(0);
    if (localFileRef.current) localFileRef.current.value = '';
  };

  const handleExecuteRestore = async (
    mode: 'BACKUP_FILE' | 'UPLOADED_LOCAL_FILE' | 'INTERRUPTED_ROLLBACK' | 'INTERRUPTED_COMPLETE_FORWARD'
  ) => {
    if (!sessionToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res =
        mode === 'UPLOADED_LOCAL_FILE'
          ? await recFetch<any>('/api/provisioning/recovery/backups/restore-uploaded', {
              method: 'POST',
              token: sessionToken,
              body: JSON.stringify({
                uploadId: stagedUploadId,
                confirmRestore: restoreConfirm.trim(),
                reason: restoreReason.trim(),
              }),
            })
          : await recFetch<any>('/api/provisioning/recovery/restore', {
              method: 'POST',
              token: sessionToken,
              body: JSON.stringify({
                mode,
                filename: mode === 'BACKUP_FILE' ? selectedBackup : undefined,
                confirmRestore: restoreConfirm.trim(),
                reason: restoreReason.trim(),
              }),
            });
      setSuccessMsg(res.message);
      setRestoreConfirm('');
      setRestoreReason('');
      setStagedUploadId(null);
      setUploadedPreview(null);
      if (res.businessApiReady) {
        setRecoveredToReady(true);
        setSessionToken(null);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Recovery restoration failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreVaultKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionToken) return;
    let parsedBundle: any;
    try {
      parsedBundle = JSON.parse(bundleJsonText);
    } catch {
      setErrorMsg('Protected Key Backup content must be valid JSON.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await recFetch<any>('/api/provisioning/recovery/vault/restore-key-backup', {
        method: 'POST',
        token: sessionToken,
        body: JSON.stringify({
          bundle: parsedBundle,
          passphrase: bundlePassphrase,
          reason: 'Host-authorized Protected Key Backup restoration via Recovery Console.',
        }),
      });
      setBundlePassphrase('');
      setBundleJsonText('');
      setSuccessMsg(res.message);
      if (res.businessApiReady) {
        setRecoveredToReady(true);
        setSessionToken(null);
      } else {
        await loadDiagnosticsAndBackups(sessionToken);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Vault key backup recovery failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleLifecycleAction = async (
    action: 'RESUME_INTERRUPTED_SETUP' | 'AUTHORIZE_FRESH_REPROVISION' | 'ABORT_RECOVERY'
  ) => {
    if (!sessionToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await recFetch<any>('/api/provisioning/recovery/action', {
        method: 'POST',
        token: sessionToken,
        body: JSON.stringify({
          action,
          reason: action === 'AUTHORIZE_FRESH_REPROVISION' ? reprovReason.trim() : 'Operator invoked recovery lifecycle action.',
          confirmReprovision: action === 'AUTHORIZE_FRESH_REPROVISION' ? reprovConfirm.trim() : undefined,
        }),
      });
      setSuccessMsg(res.message);
      setSessionToken(null);
      if (action === 'RESUME_INTERRUPTED_SETUP' || action === 'AUTHORIZE_FRESH_REPROVISION') {
        onOpenSetupWizard?.();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Recovery action failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleEndSession = async () => {
    if (sessionToken) {
      await recFetch('/api/provisioning/session/logout', { method: 'POST', token: sessionToken }).catch(() => {});
    }
    setSessionToken(null);
  };

  return (
    <div className="min-h-screen ap-canvas flex flex-col">
      <header className="ap-header border-b h-14 px-6 flex items-center justify-between text-white shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-md bg-amber-500/20 border border-amber-400/40 flex items-center justify-center">
            <Wrench className="w-4 h-4 text-amber-300" />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-tight leading-tight">
              AssetPlus Enterprise Recovery Console
            </div>
            <div className="text-[11px] text-slate-300 leading-tight">
              Fail-Closed Incident Inspection, Restoration &amp; Key Custody Recovery
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="hidden sm:inline font-mono text-[11px] text-amber-200 border-r border-white/15 pr-3">
            {status.lifecycleState}
          </span>
          <ThemeSwitcher variant="header" compact />
          {sessionToken && (
            <button
              type="button"
              onClick={handleEndSession}
              className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-white/15 bg-white/10 hover:bg-white/15 text-xs font-medium text-slate-100"
            >
              <LogOut className="w-3.5 h-3.5" />
              End Recovery
            </button>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-6 space-y-5">
        {errorMsg && (
          <div className="p-3.5 rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200 text-xs flex items-start gap-2">
            <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}
        {successMsg && (
          <div className="p-3.5 rounded-md border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200 text-xs flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{successMsg}</span>
          </div>
        )}

        {recoveredToReady ? (
          <div className="ap-surface rounded-lg border p-6 space-y-4">
            <div className="flex items-center gap-3">
              <ShieldCheck className="w-8 h-8 text-emerald-600 dark:text-emerald-400" />
              <div>
                <h1 className="text-base font-semibold">Recovery Completed — Application Ready</h1>
                <p className="text-xs ap-text-muted">
                  Database integrity and installation state have been verified. Ordinary application authentication is now enabled.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onRecovered}
              className="ap-btn-primary px-4 py-2 rounded-md text-xs font-semibold"
            >
              Transition to Application Sign In
            </button>
          </div>
        ) : !sessionToken ? (
          /* HOST RECOVERY AUTHORIZATION GATE */
          <div className="ap-surface rounded-lg border p-6 space-y-5">
            <div className="flex items-start gap-3">
              <ShieldAlert className="w-6 h-6 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h1 className="text-base font-semibold">Fail-Closed Recovery Protection Active</h1>
                <p className="text-xs ap-text-muted mt-1">
                  {status.lastStateReason ||
                    'Ordinary business APIs and automatic administrator reprovisioning are blocked until host-authorized recovery completes.'}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                <div className="ap-text-muted">Lifecycle State</div>
                <div className="font-mono font-semibold mt-0.5">{status.lifecycleState}</div>
              </div>
              <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                <div className="ap-text-muted">Database Provider</div>
                <div className="font-mono font-semibold mt-0.5">
                  {status.activeDialect} · {status.providerStatus}
                </div>
              </div>
              <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                <div className="ap-text-muted">Secret Vault</div>
                <div className="font-mono font-semibold mt-0.5">{status.vaultState}</div>
              </div>
            </div>

            <form onSubmit={handleAuthorizeRecovery} className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <label htmlFor="recovery-auth-token" className="block text-xs font-semibold">
                Host Recovery Authorization Token (`INDOZUKI_RECOVERY_AUTH_TOKEN` — Separate from Setup Token)
              </label>
              <input
                id="recovery-auth-token"
                type="password"
                autoComplete="off"
                value={recoveryTokenInput}
                onChange={(e) => setRecoveryTokenInput(e.target.value)}
                placeholder="hst_recov_..."
                className="w-full h-10 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs ap-focus-ring"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy}
                  className="ap-btn-primary inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                >
                  {busy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
                  Authorize Recovery Session
                </button>
              </div>
            </form>
          </div>
        ) : (
          /* AUTHENTICATED RECOVERY WORKSPACE */
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
              {(
                [
                  { id: 'diagnostics', label: 'Diagnostics & DB Reconnect', icon: Database },
                  { id: 'backups', label: 'Backup Validation & Restore', icon: Archive },
                  { id: 'vault', label: 'Vault Key Backup Recovery', icon: KeyRound },
                  { id: 'lifecycle', label: 'Lifecycle & Audit History', icon: History },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border transition-colors ${
                    activeTab === id
                      ? 'ap-badge-primary border font-semibold'
                      : 'border-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              ))}
            </div>

            {activeTab === 'diagnostics' && diagnostics && (
              <div className="ap-surface rounded-lg border p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Sanitized System Diagnostics</h2>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleReconnectDatabase}
                    className="ap-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-semibold"
                  >
                    <Database className="w-3.5 h-3.5" />
                    Verify &amp; Reattach Database
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                    <div className="ap-text-muted">Pre-Recovery State</div>
                    <div className="font-mono font-semibold mt-0.5">{diagnostics.preRecoveryState || diagnostics.lifecycleState}</div>
                  </div>
                  <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                    <div className="ap-text-muted">Schema Compatibility</div>
                    <div className="font-mono font-semibold mt-0.5">{diagnostics.schemaCompatibility?.status}</div>
                  </div>
                  <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle">
                    <div className="ap-text-muted">Secret Vault &amp; Protector</div>
                    <div className="font-semibold mt-0.5">
                      {diagnostics.vaultState} · {diagnostics.vaultProtectorName}
                    </div>
                  </div>
                </div>

                {diagnostics.interruptedRestore && (
                  <div className="p-4 rounded-md border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 space-y-3 text-xs">
                    <div className="flex items-center gap-2 font-semibold text-amber-900 dark:text-amber-200">
                      <AlertTriangle className="w-4 h-4" />
                      Interrupted Point-in-Time Restore Pending Reconciliation
                    </div>
                    <p className="text-amber-800 dark:text-amber-300">
                      Backup <span className="font-mono">{diagnostics.interruptedRestore.backupFilename}</span> stopped in phase{' '}
                      <span className="font-mono">{diagnostics.interruptedRestore.phase}</span>. Use the Backup Validation &amp; Restore tab to rollback or complete-forward cleanly.
                    </p>
                  </div>
                )}

                {diagnostics.storageHealth && (
                  <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle text-xs space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold flex items-center gap-1.5">
                        <HardDrive className="w-3.5 h-3.5" />
                        Runtime Storage Classification
                      </div>
                      <span className="font-mono text-[11px] font-semibold">
                        {diagnostics.storageHealth.classification} · {diagnostics.storageHealth.sanitizedStoragePath}
                      </span>
                    </div>
                    <p className="ap-text-muted text-[11px]">{diagnostics.storageHealth.explanation}</p>
                  </div>
                )}

                {Array.isArray(diagnostics.recoveryLayers) && (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold">Recovery Artifact Layer Separation</div>
                    <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-md text-xs">
                      {diagnostics.recoveryLayers.map((layer: any) => (
                        <div key={layer.layer} className="p-3 flex items-start justify-between gap-3">
                          <div>
                            <div className="font-semibold">{layer.label}</div>
                            <div className="ap-text-muted text-[11px] mt-0.5">{layer.handlingGuidance}</div>
                          </div>
                          <span className="font-mono text-[11px] shrink-0">
                            {layer.presentOnDisk ? 'PRESENT' : 'MISSING'}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'backups' && (
              <div className="ap-surface rounded-lg border p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold">Backup Archive Verification &amp; Explicitly Confirmed Restore</h2>
                    <p className="text-xs ap-text-muted mt-0.5">
                      Upload a backup archive from your local computer or restore a server backup via the unified transactional restore engine.
                    </p>
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setBackupRestoreSource('local')}
                      className={`px-3 py-1.5 rounded-md text-xs font-semibold border ${
                        backupRestoreSource === 'local'
                          ? 'ap-badge-primary'
                          : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Restore from Local Computer
                    </button>
                    <button
                      type="button"
                      onClick={() => setBackupRestoreSource('server')}
                      className={`px-3 py-1.5 rounded-md text-xs font-semibold border ${
                        backupRestoreSource === 'server'
                          ? 'ap-badge-primary'
                          : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Server Backups ({backups.length})
                    </button>
                  </div>
                </div>

                {backupRestoreSource === 'local' ? (
                  <div className="space-y-3">
                    <input
                      ref={localFileRef}
                      type="file"
                      accept=".inasset-backup,.inasset-db,.db"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleUploadRecoveryBackupFile(f);
                      }}
                      className="hidden"
                    />
                    <div
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragActive(true);
                      }}
                      onDragLeave={() => setDragActive(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragActive(false);
                        const f = e.dataTransfer.files?.[0];
                        if (f) handleUploadRecoveryBackupFile(f);
                      }}
                      onClick={() => !uploadingLocal && localFileRef.current?.click()}
                      className={`border-2 border-dashed rounded-lg p-5 text-center cursor-pointer transition space-y-1.5 ${
                        dragActive
                          ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30'
                          : 'border-slate-300 dark:border-slate-700 hover:border-indigo-400'
                      }`}
                    >
                      <Upload className="w-6 h-6 mx-auto text-indigo-500" />
                      <div className="text-xs font-semibold">
                        {uploadingLocal
                          ? `Uploading & validating archive (${uploadPct}%)...`
                          : 'Click to browse your local computer or drag & drop .inasset-backup / .inasset-db'}
                      </div>
                      <div className="text-[11px] ap-text-muted">
                        Works even when the server database is missing or container storage was wiped. Max upload:{' '}
                        {diagnostics?.uploadLimits?.maxUploadMb || 512} MB.
                      </div>
                    </div>

                    {uploadedPreview && (
                      <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle text-xs space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-mono font-semibold truncate">{uploadedPreview.displayName}</div>
                          <button
                            type="button"
                            onClick={handleDiscardRecoveryUpload}
                            className="text-[11px] text-rose-600 dark:text-rose-400 font-semibold hover:underline"
                          >
                            Discard
                          </button>
                        </div>
                        <div className="font-mono text-[11px] ap-text-muted">
                          Format: {uploadedPreview.format} · Schema: {uploadedPreview.backupSchemaVersion || 'baseline'} →{' '}
                          {uploadedPreview.latestSupportedSchemaVersion} · Integrity: {uploadedPreview.integrityCheck.toUpperCase()} · FK:{' '}
                          {uploadedPreview.foreignKeyViolations} · Companies: {uploadedPreview.restoredCounts.companies} · Assets:{' '}
                          {uploadedPreview.restoredCounts.assets} · Users: {uploadedPreview.restoredCounts.users} (Admins:{' '}
                          {uploadedPreview.restoredCounts.activeAdmins}) · Attachments: {uploadedPreview.stagedAttachmentFilesCount}
                        </div>
                        {uploadedPreview.migrationsRequired.length > 0 && (
                          <div className="text-[11px] text-blue-700 dark:text-blue-300 font-mono">
                            Forward migrations queued: {uploadedPreview.migrationsRequired.join(', ')}
                          </div>
                        )}
                        <div className="text-[11px] text-amber-800 dark:text-amber-300">
                          {uploadedPreview.identityRestorationPolicy.adminCredentialPolicy}{' '}
                          {uploadedPreview.vaultCompatibility.advisory}
                        </div>
                      </div>
                    )}
                  </div>
                ) : backups.length === 0 ? (
                  <div className="p-4 rounded-md border border-slate-200 dark:border-slate-800 text-xs ap-text-muted">
                    No <code>.inasset-backup</code> or <code>.inasset-db</code> files were found in the server backups directory. Switch to <strong>Restore from Local Computer</strong> above to upload an external backup archive.
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-col sm:flex-row gap-2">
                      <select
                        value={selectedBackup}
                        onChange={(e) => {
                          setSelectedBackup(e.target.value);
                          setValidationResult(null);
                        }}
                        className="flex-1 h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      >
                        {backups.map((b) => (
                          <option key={b.filename} value={b.filename}>
                            {b.filename} ({Math.round(b.sizeBytes / 1024)} KB)
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={busy || !selectedBackup}
                        onClick={() => handleValidateBackup(selectedBackup)}
                        className="px-3.5 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        Deep Validate &amp; Preview
                      </button>
                    </div>

                    {validationResult && (
                      <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 ap-surface-subtle text-xs space-y-1">
                        <div className="font-semibold">
                          Validation: {validationResult.verified ? 'PASSED (Ready to Restore)' : 'FAILED'}
                        </div>
                        <div className="font-mono text-[11px] ap-text-muted">
                          Format: {validationResult.format} · DB Integrity: {validationResult.dbIntegrityOk ? 'ok' : 'FAIL'} · FK Violations: {validationResult.foreignKeyViolations} · Documents: {validationResult.stagedDocumentFilesCount}
                          {validationResult.detailedPreview && (
                            <>
                              {' '}· Schema: {validationResult.detailedPreview.backupSchemaVersion || 'baseline'} · Assets:{' '}
                              {validationResult.detailedPreview.restoredCounts.assets} · Users:{' '}
                              {validationResult.detailedPreview.restoredCounts.users}
                            </>
                          )}
                        </div>
                        {validationResult.error && (
                          <div className="text-red-700 dark:text-red-300">{validationResult.error}</div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      Operational Recovery Reason (Min 10 Characters) *
                    </label>
                    <input
                      value={restoreReason}
                      onChange={(e) => setRestoreReason(e.target.value)}
                      placeholder="Incident INC-2026-01: Restoring verified operational backup"
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium mb-1">
                      Type <span className="font-mono font-semibold">CONFIRM_RECOVERY_RESTORE</span> *
                    </label>
                    <input
                      value={restoreConfirm}
                      onChange={(e) => setRestoreConfirm(e.target.value)}
                      placeholder="CONFIRM_RECOVERY_RESTORE"
                      className="w-full h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-2 justify-end">
                  {diagnostics?.interruptedRestore && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleExecuteRestore('INTERRUPTED_ROLLBACK')}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md border border-amber-400 text-xs font-semibold text-amber-800 dark:text-amber-200"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Rollback Interrupted Restore
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleExecuteRestore('INTERRUPTED_COMPLETE_FORWARD')}
                        className="ap-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-semibold"
                      >
                        Complete Forward
                      </button>
                    </>
                  )}
                  {backupRestoreSource === 'local' && stagedUploadId && uploadedPreview?.readyToRestore && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleExecuteRestore('UPLOADED_LOCAL_FILE')}
                      className="ap-btn-primary inline-flex items-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold"
                    >
                      Execute Confirmed Local Upload Restore
                    </button>
                  )}
                  {backupRestoreSource === 'server' && selectedBackup && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleExecuteRestore('BACKUP_FILE')}
                      className="ap-btn-primary inline-flex items-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold"
                    >
                      Execute Confirmed Server Restore
                    </button>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'vault' && (
              <form onSubmit={handleRestoreVaultKey} className="ap-surface rounded-lg border p-5 space-y-4">
                <div>
                  <h2 className="text-sm font-semibold">Protected Key Backup Vault Recovery</h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Unlock a `LOCKED_RECOVERY_REQUIRED` Secret Vault by restoring its verified RMK/DEK hierarchy from your offline Protected Key Backup bundle. Keys are never regenerated silently.
                  </p>
                </div>

                <div>
                  <label className="block text-[11px] font-medium mb-1">
                    Protected Key Backup Bundle JSON
                  </label>
                  <textarea
                    rows={6}
                    value={bundleJsonText}
                    onChange={(e) => setBundleJsonText(e.target.value)}
                    placeholder='Paste contents of AssetPlus_ProtectedKeyBackup_YYYY-MM-DD.json'
                    className="w-full p-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-[11px]"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium mb-1">
                    Recovery Bundle Passphrase *
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={bundlePassphrase}
                    onChange={(e) => setBundlePassphrase(e.target.value)}
                    className="w-full h-9 px-3 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={busy || !bundleJsonText.trim() || !bundlePassphrase}
                    className="ap-btn-primary inline-flex items-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold disabled:opacity-50"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Verify &amp; Restore Secret Vault Keys
                  </button>
                </div>
              </form>
            )}

            {activeTab === 'lifecycle' && diagnostics && (
              <div className="space-y-4">
                <div className="ap-surface rounded-lg border p-5 space-y-4">
                  <h2 className="text-sm font-semibold">Lifecycle Transitions</h2>
                  <div className="flex flex-wrap gap-2">
                    {diagnostics.preRecoveryState === 'INTERRUPTED_INSTALLATION' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleLifecycleAction('RESUME_INTERRUPTED_SETUP')}
                        className="ap-btn-primary px-3.5 py-2 rounded-md text-xs font-semibold"
                      >
                        Clear Interrupted Setup &amp; Resume Wizard
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleLifecycleAction('ABORT_RECOVERY')}
                      className="px-3.5 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium"
                    >
                      Abort Recovery &amp; Return to Previous State
                    </button>
                  </div>

                  <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
                    <div className="text-xs font-semibold text-red-700 dark:text-red-300">
                      Authorize Fresh Reprovisioning (Explicit Destructive Transition)
                    </div>
                    <p className="text-[11px] ap-text-muted">
                      Transitions installation metadata back to unprovisioned so a separate host-authorized setup credential can provision a fresh installation. Never unlocks locked vault files.
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <input
                        value={reprovReason}
                        onChange={(e) => setReprovReason(e.target.value)}
                        placeholder="Operational justification (min 10 chars)"
                        className="h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                      />
                      <input
                        value={reprovConfirm}
                        onChange={(e) => setReprovConfirm(e.target.value)}
                        placeholder="Type AUTHORIZE_FRESH_REPROVISION"
                        className="h-9 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={busy || reprovConfirm.trim() !== 'AUTHORIZE_FRESH_REPROVISION' || reprovReason.trim().length < 10}
                      onClick={() => handleLifecycleAction('AUTHORIZE_FRESH_REPROVISION')}
                      className="px-3.5 py-2 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-semibold disabled:opacity-50"
                    >
                      Authorize Fresh Reprovisioning
                    </button>
                  </div>
                </div>

                <div className="ap-surface rounded-lg border p-5 space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider ap-text-muted">
                    Audited Recovery History
                  </h3>
                  <div className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                    {(diagnostics.recentRecoveryHistory || []).map((entry: any) => (
                      <div key={entry.id} className="py-2.5 flex items-start justify-between gap-3">
                        <div>
                          <div className="font-mono font-semibold text-[11px]">
                            {entry.action} ({entry.fromState} → {entry.toState})
                          </div>
                          <div className="ap-text-muted mt-0.5">{entry.reason}</div>
                        </div>
                        <div className="text-right font-mono text-[10px] ap-text-muted shrink-0 tabular-nums">
                          <div>{entry.actor}</div>
                          <div>{new Date(entry.timestamp).toLocaleString()}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
};
