import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  User,
  BackupRecord,
  BackupSchedule,
  BackupScope,
  BackupRestorePreview,
  StorageHealthSummary,
} from '../types/inasset.ts';
import { fetchJson, downloadAuthenticatedFile } from '../lib/api.ts';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { InAssetDataGrid, ExtendedColumnDefinition } from '../components/grid/InAssetDataGrid.tsx';
import { appConfirm, appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  HardDriveDownload,
  CalendarClock,
  RotateCcw,
  Archive,
  Download,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  Play,
  Trash2,
  FileCheck,
  Layers,
  RefreshCw,
  Info,
  FileText,
  ShieldAlert,
  Upload,
  HardDrive,
  KeyRound,
  Settings,
  Server,
  XCircle,
  Lock,
} from 'lucide-react';

interface BackupRestoreViewProps {
  currentUser: User | null;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'N/A';
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(k)));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function formatStorageBadge(classification?: string): { label: string; className: string } {
  switch (classification) {
    case 'PERSISTENT_LOCAL':
      return {
        label: 'Persistent Local Storage',
        className: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
      };
    case 'PERSISTENT_EXTERNAL':
      return {
        label: 'Persistent External Volume',
        className: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
      };
    case 'EPHEMERAL_CONTAINER':
      return {
        label: 'Ephemeral Container Storage',
        className: 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 border-amber-300 dark:border-amber-800',
      };
    default:
      return {
        label: 'Storage Classification Unknown',
        className: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
      };
  }
}

export const BackupRestoreView: React.FC<BackupRestoreViewProps> = ({ currentUser }) => {
  const [activeTab, setActiveTab] = useState<'on-demand' | 'restore' | 'history' | 'schedules'>('on-demand');
  const [restoreSourceMode, setRestoreSourceMode] = useState<'local' | 'server'>('local');
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [schedules, setSchedules] = useState<BackupSchedule[]>([]);
  const [storageHealth, setStorageHealth] = useState<StorageHealthSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [notification, setNotification] = useState<{ type: 'success' | 'error' | 'info'; message: string } | null>(null);

  // On-demand form state
  const [backupName, setBackupName] = useState('');
  const [selectedScope, setSelectedScope] = useState<BackupScope>('FULL');
  const [includeDocuments, setIncludeDocuments] = useState(true);
  const [backupNotes, setBackupNotes] = useState('');

  // Restore from Local Computer state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const [uploadProgressPct, setUploadProgressPct] = useState(0);
  const [uploadingFilename, setUploadingFilename] = useState<string | null>(null);
  const [stagedUploadId, setStagedUploadId] = useState<string | null>(null);
  const [stagedUploadExpiresAt, setStagedUploadExpiresAt] = useState<string | null>(null);
  const [localPreview, setLocalPreview] = useState<BackupRestorePreview | null>(null);

  // Restore from Server Backup state
  const [selectedBackupForRestore, setSelectedBackupForRestore] = useState<BackupRecord | null>(null);
  const [serverPreviewLoading, setServerPreviewLoading] = useState(false);
  const [serverPreview, setServerPreview] = useState<BackupRestorePreview | null>(null);

  // Shared restore confirmation & reauthentication
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);
  const [adminPassword, setAdminPassword] = useState('');
  const [restoreStatus, setRestoreStatus] = useState<string | null>(null);
  const [safetySnapshotInfo, setSafetySnapshotInfo] = useState<string | null>(null);

  // Schedule editing state
  const [editingScheduleId, setEditingScheduleId] = useState<number | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<{
    frequency: 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY';
    time_of_day: string;
    retention_count: number;
    retention_days: number;
    destination_dir: string;
    scope: BackupScope;
    includes_documents: boolean;
  } | null>(null);

  // Modals
  const [showStorageConfigModal, setShowStorageConfigModal] = useState(false);
  const [showKeyBackupModal, setShowKeyBackupModal] = useState(false);
  const [keyBackupPassphrase, setKeyBackupPassphrase] = useState('');
  const [keyBackupPassphraseConfirm, setKeyBackupPassphraseConfirm] = useState('');
  const [keyBackupExporting, setKeyBackupExporting] = useState(false);

  // Verification modal state
  const [verificationResult, setVerificationResult] = useState<{
    id: number;
    filename: string;
    verified: boolean;
    expectedHash: string;
    actualHash: string;
    fileSize: number;
    checkedAt: string;
    dbIntegrityOk?: boolean;
    foreignKeyViolations?: number;
  } | null>(null);

  useEffect(() => {
    loadData();
  }, []);

  const loadData = async () => {
    setLoading(true);
    try {
      const [backupsData, schedulesData, healthData] = await Promise.all([
        fetchJson<BackupRecord[]>('/api/admin/backups').catch(() => []),
        fetchJson<BackupSchedule[]>('/api/admin/backup-schedules').catch(() => []),
        fetchJson<StorageHealthSummary>('/api/admin/storage-health').catch(() => null),
      ]);
      setBackups(backupsData || []);
      setSchedules(schedulesData || []);
      setStorageHealth(healthData);
    } catch (err: any) {
      console.error('Failed to load backup data:', err);
    } finally {
      setLoading(false);
    }
  };

  const showNotification = (type: 'success' | 'error' | 'info', message: string) => {
    setNotification({ type, message });
    setTimeout(() => setNotification(null), 8000);
  };

  const loadServerBackupPreview = async (backup: BackupRecord) => {
    setSelectedBackupForRestore(backup);
    setServerPreview(null);
    setRestoreConfirmed(false);
    setServerPreviewLoading(true);
    try {
      const preview = await fetchJson<BackupRestorePreview>(`/api/admin/backups/${backup.id}/preview`);
      setServerPreview(preview);
    } catch (err: any) {
      showNotification('error', `Restore preview failed: ${err?.message || 'Unable to inspect backup archive'}`);
    } finally {
      setServerPreviewLoading(false);
    }
  };

  const handleUploadLocalBackupFile = (file: File) => {
    if (!file) return;
    const maxMb = storageHealth?.uploadLimits?.maxUploadMb || 512;
    if (file.size === 0) {
      showNotification('error', 'Selected backup file is empty (0 bytes).');
      return;
    }
    if (file.size > maxMb * 1024 * 1024) {
      showNotification('error', `Selected file exceeds the configured ${maxMb} MB backup upload limit.`);
      return;
    }

    // Cancel any previous staged upload cleanly
    if (stagedUploadId) {
      fetchJson(`/api/admin/backups/upload-stage/${encodeURIComponent(stagedUploadId)}`, { method: 'DELETE' }).catch(() => {});
      setStagedUploadId(null);
      setLocalPreview(null);
    }

    setUploadingLocal(true);
    setUploadProgressPct(0);
    setUploadingFilename(file.name);
    setRestoreConfirmed(false);
    setSafetySnapshotInfo(null);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/backups/upload-stage', true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Backup-Filename', encodeURIComponent(file.name));

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && evt.total > 0) {
        setUploadProgressPct(Math.min(99, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      setUploadingLocal(false);
      setUploadProgressPct(100);
      let parsed: any = {};
      try {
        parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        parsed = { error: xhr.responseText || `Upload failed (HTTP ${xhr.status})` };
      }

      if (xhr.status >= 200 && xhr.status < 300 && parsed.success && parsed.preview) {
        setStagedUploadId(parsed.uploadId);
        setStagedUploadExpiresAt(parsed.expiresAt || null);
        setLocalPreview(parsed.preview);
        showNotification(
          'success',
          `Backup "${parsed.preview.displayName}" uploaded and verified. Review the Restore Preview below before confirming.`
        );
      } else {
        setStagedUploadId(null);
        setLocalPreview(parsed.preview || null);
        showNotification(
          'error',
          parsed.error || `Uploaded backup failed validation (HTTP ${xhr.status}).`
        );
      }
    };

    xhr.onerror = () => {
      setUploadingLocal(false);
      setUploadProgressPct(0);
      showNotification('error', 'Network error while uploading backup archive to server.');
    };

    xhr.send(file);
  };

  const handleCancelStagedUpload = async () => {
    if (stagedUploadId) {
      await fetchJson(`/api/admin/backups/upload-stage/${encodeURIComponent(stagedUploadId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    setStagedUploadId(null);
    setStagedUploadExpiresAt(null);
    setLocalPreview(null);
    setUploadingFilename(null);
    setUploadProgressPct(0);
    setRestoreConfirmed(false);
    setAdminPassword('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleCreateBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionLoading(true);
    try {
      const payload = {
        backup_name: backupName.trim() || undefined,
        scope: selectedScope,
        includes_documents: includeDocuments ? 1 : 0,
        notes: backupNotes.trim() || undefined,
      };

      const res = await fetchJson<{ success: boolean; backup: BackupRecord }>('/api/admin/backups/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (res.success) {
        showNotification(
          'success',
          `Backup "${res.backup.filename}" created and automatically verified (SHA-256 + SQLite integrity).`
        );
        setBackupName('');
        setBackupNotes('');
        await loadData();
        setActiveTab('history');
      }
    } catch (err: any) {
      showNotification('error', `Backup failed: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleDownloadLatestVerified = () => {
    const targetId = storageHealth?.lastVerifiedBackup?.id || backups[0]?.id;
    const targetFilename = storageHealth?.lastVerifiedBackup?.filename || backups[0]?.filename;
    if (!targetId || !targetFilename) {
      showNotification('info', 'No backup archive is available yet. Create a Full Backup first.');
      setActiveTab('on-demand');
      return;
    }
    downloadAuthenticatedFile(`/api/admin/backups/${targetId}/download`, targetFilename).catch((err) =>
      appToast.error(err?.message || 'Backup download failed')
    );
  };

  const handleRunScheduleNow = async (schedId: number, freq: string) => {
    setActionLoading(true);
    try {
      const res = await fetchJson<{ success: boolean; filename: string }>(`/api/admin/backup-schedules/${schedId}/run-now`, {
        method: 'POST',
      });
      if (res.success) {
        showNotification('success', `Triggered ${freq} schedule. Verified archive created: ${res.filename}`);
        await loadData();
      }
    } catch (err: any) {
      showNotification('error', `Failed to run schedule: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleToggleSchedule = async (schedule: BackupSchedule) => {
    try {
      const updated = await fetchJson<BackupSchedule>(`/api/admin/backup-schedules/${schedule.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_enabled: schedule.is_enabled ? 0 : 1 }),
      });
      setSchedules((prev) => prev.map((s) => (s.id === schedule.id ? updated : s)));
      showNotification('info', `${schedule.frequency} backup schedule ${updated.is_enabled ? 'ENABLED' : 'DISABLED'}.`);
    } catch (err: any) {
      showNotification('error', `Failed to update schedule: ${err.message}`);
    }
  };

  const startEditSchedule = (schedule: BackupSchedule) => {
    setEditingScheduleId(schedule.id);
    setScheduleDraft({
      frequency: schedule.frequency,
      time_of_day: schedule.time_of_day || '02:00',
      retention_count: schedule.retention_count || 7,
      retention_days: schedule.retention_days || 30,
      destination_dir: schedule.destination_dir || '',
      scope: schedule.scope || 'FULL',
      includes_documents: Boolean(schedule.includes_documents),
    });
  };

  const handleSaveSchedule = async (schedId: number) => {
    if (!scheduleDraft) return;
    setActionLoading(true);
    try {
      const updated = await fetchJson<BackupSchedule>(`/api/admin/backup-schedules/${schedId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          frequency: scheduleDraft.frequency,
          time_of_day: scheduleDraft.time_of_day,
          retention_count: scheduleDraft.retention_count,
          retention_days: scheduleDraft.retention_days,
          destination_dir: scheduleDraft.destination_dir.trim(),
          scope: scheduleDraft.scope,
          includes_documents: scheduleDraft.includes_documents ? 1 : 0,
        }),
      });
      setSchedules((prev) => prev.map((s) => (s.id === schedId ? updated : s)));
      setEditingScheduleId(null);
      setScheduleDraft(null);
      showNotification('success', 'Backup schedule policy updated and destination verified.');
      await loadData();
    } catch (err: any) {
      showNotification('error', `Failed to save schedule: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleVerifyChecksum = async (backup: BackupRecord) => {
    setActionLoading(true);
    try {
      const res = await fetchJson<{
        verified: boolean;
        expectedHash: string;
        actualHash: string;
        fileSize: number;
        checkedAt: string;
        dbIntegrityOk?: boolean;
        foreignKeyViolations?: number;
      }>(`/api/admin/backups/${backup.id}/verify`, { method: 'POST' });

      setVerificationResult({
        id: backup.id,
        filename: backup.filename,
        ...res,
      });
      await loadData();
    } catch (err: any) {
      showNotification('error', `Verification failed: ${err.message}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleDeleteBackup = async (backupId: number, filename: string) => {
    const confirmed = await appConfirm({
      title: 'Delete Backup Archive',
      message: `Are you sure you want to permanently delete backup "${filename}"? AssetPlus protects the last verified recoverable backup from accidental deletion.`,
      confirmLabel: 'Delete Permanently',
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      await fetchJson(`/api/admin/backups/${backupId}`, { method: 'DELETE' });
      showNotification('success', `Backup "${filename}" deleted successfully.`);
      setBackups((prev) => prev.filter((b) => b.id !== backupId));
      await loadData();
    } catch (err: any) {
      showNotification('error', `Delete blocked or failed: ${err.message}`);
    }
  };

  const handleExecuteRestore = async (e: React.FormEvent) => {
    e.preventDefault();
    const isLocal = restoreSourceMode === 'local';
    if (isLocal && (!stagedUploadId || !localPreview?.readyToRestore)) return;
    if (!isLocal && (!selectedBackupForRestore || (serverPreview && !serverPreview.readyToRestore))) return;

    if (!restoreConfirmed) {
      showNotification('error', 'Confirm that you understand this operation replaces the operational database and signs out all users.');
      return;
    }
    if (!adminPassword.trim()) {
      showNotification('error', 'Administrator verification password is required to authorize restore.');
      return;
    }

    setActionLoading(true);
    setRestoreStatus('Creating pre-restore safety snapshot, validating staged archive, applying migrations, and restoring database...');
    setSafetySnapshotInfo(null);

    try {
      const endpoint = isLocal ? '/api/admin/backups/restore-uploaded' : '/api/admin/backups/restore';
      const bodyPayload = isLocal
        ? {
            upload_id: stagedUploadId,
            admin_password: adminPassword,
            confirm_restore: true,
          }
        : {
            backup_id: selectedBackupForRestore!.id,
            admin_password: adminPassword,
          };

      const res = await fetchJson<{
        success: boolean;
        message: string;
        safetyBackupId: number;
        safetyFileName: string;
        integrityCheck: string;
        migrationsUpgraded?: string[];
        reauthenticationRequired?: boolean;
      }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });

      if (res.success) {
        const migNote =
          res.migrationsUpgraded && res.migrationsUpgraded.length > 0
            ? ` | Forward migrations applied: ${res.migrationsUpgraded.join(', ')}`
            : '';
        setSafetySnapshotInfo(
          `Pre-Restore Safety Snapshot #${res.safetyBackupId} created (${res.safetyFileName}). Integrity: ${String(
            res.integrityCheck || 'ok'
          ).toUpperCase()}${migNote}`
        );
        showNotification('success', res.message);
        setAdminPassword('');
        setRestoreConfirmed(false);
        setStagedUploadId(null);
        setLocalPreview(null);
        setServerPreview(null);
        if (res.reauthenticationRequired) {
          setTimeout(() => {
            window.location.reload();
          }, 2200);
        } else {
          await loadData();
        }
      }
    } catch (err: any) {
      showNotification('error', `Restore operation failed: ${err.message}`);
    } finally {
      setActionLoading(false);
      setRestoreStatus(null);
    }
  };

  const handleExportProtectedKeyBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (keyBackupPassphrase.length < 16) {
      showNotification('error', 'Protected Key Backup passphrase must be at least 16 characters.');
      return;
    }
    if (keyBackupPassphrase !== keyBackupPassphraseConfirm) {
      showNotification('error', 'Passphrase confirmation does not match.');
      return;
    }
    setKeyBackupExporting(true);
    try {
      const res = await fetchJson<{ success: boolean; bundle: any; filename?: string }>(
        '/api/admin/secrets/backup/export',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passphrase: keyBackupPassphrase }),
        }
      );
      const bundle = res.bundle || res;
      const filename =
        res.filename || `AssetPlus_ProtectedKeyBackup_${new Date().toISOString().slice(0, 10)}.json`;
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setKeyBackupPassphrase('');
      setKeyBackupPassphraseConfirm('');
      setShowKeyBackupModal(false);
      showNotification('success', `Protected Key Backup exported as "${filename}". Store it securely offline.`);
      await loadData();
    } catch (err: any) {
      showNotification('error', `Protected Key Backup export failed: ${err.message}`);
    } finally {
      setKeyBackupExporting(false);
    }
  };

  const backupColumns: ExtendedColumnDefinition<BackupRecord>[] = useMemo(
    () => [
      {
        id: 'filename',
        label: 'Archive Filename',
        accessor: (b) => b.filename,
        filterType: 'text',
        minWidth: 230,
        cell: (backup) => (
          <div>
            <div className="flex items-center gap-2 font-mono font-medium text-slate-900 dark:text-slate-100">
              <FileText className="w-4 h-4 text-slate-400 shrink-0" />
              <span className="truncate max-w-[260px]" title={backup.filename}>
                {backup.filename}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[10px] text-slate-400 mt-0.5">
              {backup.schema_version && <span className="font-mono">Schema {backup.schema_version}</span>}
              {backup.source_origin && <span>• {backup.source_origin}</span>}
              {backup.notes && <span className="italic truncate max-w-[200px]">• {backup.notes}</span>}
            </div>
          </div>
        ),
      },
      {
        id: 'backup_type',
        label: 'Type',
        accessor: (b) => b.backup_type,
        filterType: 'select',
        minWidth: 120,
        cell: (backup) => (
          <span
            className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold ${
              backup.backup_type === 'SAFETY_SNAPSHOT'
                ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300'
                : backup.backup_type === 'SCHEDULED'
                ? 'bg-blue-100 dark:bg-blue-900/50 text-blue-800 dark:text-blue-300'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
            }`}
          >
            {backup.backup_type}
          </span>
        ),
      },
      {
        id: 'verification_status',
        label: 'Verification',
        accessor: (b) => b.verification_status || (b.last_verified_at ? 'VERIFIED' : 'UNVERIFIED'),
        filterType: 'select',
        minWidth: 130,
        cell: (backup) => {
          const isVerified = backup.verification_status === 'VERIFIED' || Boolean(backup.last_verified_at);
          const isFailed = backup.verification_status === 'FAILED';
          return (
            <div>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold ${
                  isFailed
                    ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
                    : isVerified
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                }`}
              >
                {isFailed ? 'FAILED' : isVerified ? 'VERIFIED' : 'UNVERIFIED'}
              </span>
              {backup.last_verified_at && (
                <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                  {new Date(backup.last_verified_at).toLocaleDateString()}
                </div>
              )}
            </div>
          );
        },
      },
      {
        id: 'file_size_bytes',
        label: 'Size',
        accessor: (b) => b.file_size_bytes,
        filterType: 'numberRange',
        minWidth: 90,
        cell: (backup) => (
          <span className="font-mono text-slate-600 dark:text-slate-400 tabular-nums">
            {formatBytes(backup.file_size_bytes)}
          </span>
        ),
      },
      {
        id: 'sha256_hash',
        label: 'SHA-256',
        accessor: (b) => b.sha256_hash,
        filterType: 'text',
        minWidth: 130,
        cell: (backup) => (
          <span
            className="font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate block max-w-[125px]"
            title={backup.sha256_hash}
          >
            {backup.sha256_hash.slice(0, 16)}...
          </span>
        ),
      },
      {
        id: 'created_at',
        label: 'Created At',
        accessor: (b) => b.created_at,
        filterType: 'dateRange',
        minWidth: 150,
        cell: (backup) => (
          <span className="text-slate-500 dark:text-slate-400 font-mono text-[11px] tabular-nums">
            {new Date(backup.created_at).toLocaleString()}
          </span>
        ),
      },
      {
        id: 'actions',
        label: 'Actions',
        accessor: () => '',
        sortable: false,
        align: 'right',
        minWidth: 140,
        cell: (backup) => (
          <div className="flex items-center justify-end gap-1.5">
            <button
              onClick={() => handleVerifyChecksum(backup)}
              title="Deep Verify SHA-256 & SQLite Integrity"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 rounded transition cursor-pointer"
            >
              <FileCheck className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() =>
                downloadAuthenticatedFile(`/api/admin/backups/${backup.id}/download`, backup.filename).catch((err) =>
                  appToast.error(err?.message || 'Backup download failed')
                )
              }
              title="Download Backup to Local Computer"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 rounded transition cursor-pointer"
            >
              <Download className="w-4 h-4" />
            </button>
            <button
              onClick={() => {
                setRestoreSourceMode('server');
                setActiveTab('restore');
                loadServerBackupPreview(backup);
              }}
              title="Preview & Restore This Server Backup"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/60 rounded transition cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleDeleteBackup(backup.id, backup.filename)}
              title="Delete Backup"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/60 rounded transition cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ),
      },
    ],
    []
  );

  const activePreview: BackupRestorePreview | null =
    restoreSourceMode === 'local' ? localPreview : serverPreview;

  const storageBadge = formatStorageBadge(storageHealth?.storageClassification);

  const renderRestorePreviewCard = (preview: BackupRestorePreview) => (
    <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl p-4 space-y-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-700 pb-3">
        <div>
          <div className="font-mono font-bold text-slate-900 dark:text-slate-100 break-all">
            {preview.displayName}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 font-mono">
            {preview.format === 'tar_gz' ? 'Full Archive (.inasset-backup)' : 'SQLite Snapshot (.inasset-db)'} ·{' '}
            {formatBytes(preview.archiveSizeBytes)} · Provider: {preview.databaseProvider.toUpperCase()}
          </div>
        </div>
        <span
          className={`px-2.5 py-1 rounded text-[11px] font-mono font-bold ${
            preview.readyToRestore
              ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300'
          }`}
        >
          {preview.readyToRestore ? 'VERIFIED — READY TO RESTORE' : 'BLOCKED — VALIDATION FAILED'}
        </span>
      </div>

      {/* Metadata & Integrity */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] uppercase text-slate-400">Created</div>
          <div className="font-mono font-semibold text-slate-800 dark:text-slate-200 mt-0.5">
            {preview.createdAt ? new Date(preview.createdAt).toLocaleString() : 'Unknown'}
          </div>
        </div>
        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] uppercase text-slate-400">Schema Version</div>
          <div className="font-mono font-semibold text-slate-800 dark:text-slate-200 mt-0.5">
            {preview.backupSchemaVersion || 'Baseline'} → {preview.latestSupportedSchemaVersion}
          </div>
        </div>
        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] uppercase text-slate-400">SQLite Integrity / FK</div>
          <div className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 mt-0.5">
            {preview.integrityCheck.toUpperCase()} / {preview.foreignKeyViolations} FK err
          </div>
        </div>
        <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] uppercase text-slate-400">Attachments</div>
          <div className="font-mono font-semibold text-slate-800 dark:text-slate-200 mt-0.5">
            {preview.includesDocuments ? `${preview.stagedAttachmentFilesCount} file(s)` : 'DB only'}
          </div>
        </div>
      </div>

      {/* Restored vs Current Impact Counts */}
      <div>
        <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-2">
          Restore Impact Preview (Backup Records vs. Current Live Records to Replace)
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
          {[
            { label: 'Companies', next: preview.restoredCounts.companies, cur: preview.existingCountsToReplace?.companies },
            { label: 'Sites', next: preview.restoredCounts.sites, cur: preview.existingCountsToReplace?.sites },
            { label: 'Assets', next: preview.restoredCounts.assets, cur: preview.existingCountsToReplace?.assets },
            { label: 'Employees', next: preview.restoredCounts.employees, cur: preview.existingCountsToReplace?.employees },
            { label: 'Financial Profiles', next: preview.restoredCounts.financialProfiles, cur: preview.existingCountsToReplace?.financialProfiles },
            { label: 'GL / Fin Txns', next: preview.restoredCounts.financialTransactions + preview.restoredCounts.glEntries, cur: preview.existingCountsToReplace ? preview.existingCountsToReplace.financialTransactions + preview.existingCountsToReplace.glEntries : undefined },
            { label: 'Users (Admins)', next: `${preview.restoredCounts.users} (${preview.restoredCounts.activeAdmins})`, cur: preview.existingCountsToReplace ? `${preview.existingCountsToReplace.users} (${preview.existingCountsToReplace.activeAdmins})` : undefined },
            { label: 'Documents', next: preview.restoredCounts.documents, cur: preview.existingCountsToReplace?.documents },
          ].map((item) => (
            <div
              key={item.label}
              className="px-2.5 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
            >
              <div className="text-[10px] text-slate-400">{item.label}</div>
              <div className="font-mono font-bold text-slate-900 dark:text-slate-100 mt-0.5 tabular-nums">
                {item.next}
                {item.cur !== undefined && (
                  <span className="text-[10px] font-normal text-slate-400 ml-1.5">(live: {item.cur})</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Forward Schema Migrations */}
      {preview.migrationsRequired.length > 0 && (
        <div className="p-3 rounded-lg bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200">
          <div className="font-semibold flex items-center gap-1.5">
            <Info className="w-4 h-4 shrink-0" />
            Older Supported Schema Upgrade ({preview.migrationsRequired.length} migration(s))
          </div>
          <div className="text-[11px] font-mono mt-1 break-all">
            {preview.migrationsRequired.join(', ')}
          </div>
        </div>
      )}

      {/* Identity Restoration Policy & Vault Separation */}
      <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/70 text-amber-950 dark:text-amber-200 space-y-1.5">
        <div className="font-bold flex items-center gap-1.5">
          <Lock className="w-3.5 h-3.5 shrink-0" />
          Identity Restoration &amp; Key Custody Policy
        </div>
        <ul className="list-disc pl-4 space-y-1 text-[11px]">
          <li>{preview.identityRestorationPolicy.adminCredentialPolicy}</li>
          <li>{preview.identityRestorationPolicy.sessionInvalidationPolicy}</li>
          <li>{preview.vaultCompatibility.advisory}</li>
        </ul>
      </div>

      {/* Warnings & Blocking Errors */}
      {preview.warnings.length > 0 && (
        <div className="space-y-1">
          {preview.warnings.map((w, idx) => (
            <div
              key={idx}
              className="p-2.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-[11px] flex items-start gap-2"
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {preview.blockingErrors.length > 0 && (
        <div className="space-y-1">
          {preview.blockingErrors.map((err, idx) => (
            <div
              key={idx}
              className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-[11px] flex items-start gap-2"
            >
              <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{err}</span>
            </div>
          ))}
        </div>
      )}

      <div className="text-[10px] font-mono text-slate-400 break-all">
        SHA-256: {preview.sha256}
      </div>
    </div>
  );

  return (
    <div className="space-y-5">
      <InAssetPageHeader
        title="Backup & Restore"
        badge={{ label: 'Disaster Recovery & Persistence', tone: 'emerald' }}
        description="Persistent runtime storage diagnostics, verified full backups, local computer backup restore, automated scheduling, and Protected Key Backup custody."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('on-demand')}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white flex items-center gap-1.5 cursor-pointer shadow-2xs"
            >
              <HardDriveDownload className="w-3.5 h-3.5" />
              Create Full Backup
            </button>
            <button
              type="button"
              onClick={handleDownloadLatestVerified}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Download Backup
            </button>
            <button
              type="button"
              onClick={() => {
                setRestoreSourceMode('local');
                setActiveTab('restore');
              }}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Restore from Local Computer
            </button>
            <button
              type="button"
              onClick={() => setShowKeyBackupModal(true)}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5 text-indigo-500" />
              Protected Key Backup
            </button>
            <button
              type="button"
              onClick={loadData}
              disabled={loading}
              className="px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
        tabs={[
          { id: 'on-demand', label: 'Create Full Backup', icon: HardDriveDownload },
          { id: 'restore', label: 'Restore Operations', icon: RotateCcw },
          { id: 'history', label: 'Backup History', icon: Archive, count: backups.length },
          { id: 'schedules', label: 'Backup Settings', icon: CalendarClock, count: schedules.length },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as any)}
      />

      {/* COMPACT DATA STORAGE & PERSISTENCE HEALTH CARD */}
      {storageHealth && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <HardDrive className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100">
                Data Storage &amp; Persistence
              </h2>
              <span className={`px-2 py-0.5 rounded border text-[10px] font-mono font-semibold ${storageBadge.className}`}>
                {storageBadge.label}
              </span>
              <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-mono">
                {storageHealth.activeProvider.toUpperCase()} · {storageHealth.sanitizedStoragePath}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleDownloadLatestVerified}
                className="px-2.5 py-1 text-[11px] font-semibold rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center gap-1 cursor-pointer"
              >
                <Download className="w-3 h-3" />
                Download Backup
              </button>
              <button
                type="button"
                onClick={() => {
                  setRestoreSourceMode('local');
                  setActiveTab('restore');
                }}
                className="px-2.5 py-1 text-[11px] font-semibold rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center gap-1 cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                Restore from Local Computer
              </button>
              <button
                type="button"
                onClick={() => setShowStorageConfigModal(true)}
                className="px-2.5 py-1 text-[11px] font-semibold rounded border border-indigo-200 dark:border-indigo-800 bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50 flex items-center gap-1 cursor-pointer"
              >
                <Settings className="w-3 h-3" />
                Configure Storage
              </button>
            </div>
          </div>

          {/* Ephemeral Container Warning Banner */}
          {storageHealth.isEphemeral && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-800/80 text-amber-950 dark:text-amber-200 text-xs flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-bold">Temporary Container Storage Detected — Data Does Not Survive Container Recreation</div>
                <p className="text-[11px] leading-relaxed">
                  {storageHealth.storageExplanation} Download verified backups to your local computer regularly or run AssetPlus on a persistent host with <code className="font-mono font-semibold">INASSET_DATA_DIR</code> set to durable storage.
                </p>
              </div>
            </div>
          )}

          {/* Compact 6-Metric Readiness Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-[11px]">
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800">
              <div className="text-[10px] uppercase text-slate-400">Database</div>
              <div className="font-mono font-semibold mt-0.5 flex items-center gap-1 text-slate-800 dark:text-slate-200">
                <CheckCircle2 className={`w-3.5 h-3.5 ${storageHealth.databaseReadiness.ready ? 'text-emerald-500' : 'text-rose-500'}`} />
                {storageHealth.databaseReadiness.ready ? 'Ready' : 'Unavailable'}
              </div>
              <div className="text-[10px] text-slate-400 font-mono">
                {storageHealth.databaseReadiness.sqliteFileSizeBytes !== null
                  ? formatBytes(storageHealth.databaseReadiness.sqliteFileSizeBytes)
                  : storageHealth.activeProvider.toUpperCase()}
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800">
              <div className="text-[10px] uppercase text-slate-400">Attachments</div>
              <div className="font-mono font-semibold mt-0.5 text-slate-800 dark:text-slate-200">
                {storageHealth.attachmentStorageReadiness.ready ? 'Ready' : 'Check Path'}
              </div>
              <div className="text-[10px] text-slate-400 font-mono">
                {storageHealth.attachmentStorageReadiness.totalDocumentsTracked} doc(s)
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800">
              <div className="text-[10px] uppercase text-slate-400">Secret Vault</div>
              <div className="font-mono font-semibold mt-0.5 text-slate-800 dark:text-slate-200 truncate">
                {storageHealth.vaultReadiness.vaultState}
              </div>
              <div className="text-[10px] text-slate-400 truncate">
                {storageHealth.vaultReadiness.hasProtectedKeyBackup ? 'Key backup exported' : 'No key backup yet'}
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800">
              <div className="text-[10px] uppercase text-slate-400">Disk Free</div>
              <div className="font-mono font-semibold mt-0.5 text-slate-800 dark:text-slate-200 tabular-nums">
                {formatBytes(storageHealth.diskSpace.availableBytes)}
              </div>
              <div className="text-[10px] text-slate-400 font-mono">
                {storageHealth.diskSpace.usedPercent !== null ? `${storageHealth.diskSpace.usedPercent}% used` : 'Volume ok'}
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800">
              <div className="text-[10px] uppercase text-slate-400">Last Verified Backup</div>
              <div className="font-mono font-semibold mt-0.5 text-slate-800 dark:text-slate-200 truncate">
                {storageHealth.lastVerifiedBackup
                  ? new Date(storageHealth.lastVerifiedBackup.verifiedAt).toLocaleDateString()
                  : 'None'}
              </div>
              <div className="text-[10px] text-slate-400 font-mono truncate">
                {storageHealth.recoveryReadiness.verifiedBackupCount} verified copy(s)
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800">
              <div className="text-[10px] uppercase text-slate-400">Recovery Ready</div>
              <div className="font-mono font-semibold mt-0.5 flex items-center gap-1 text-slate-800 dark:text-slate-200">
                <ShieldCheck
                  className={`w-3.5 h-3.5 ${
                    storageHealth.recoveryReadiness.ready ? 'text-emerald-500' : 'text-amber-500'
                  }`}
                />
                {storageHealth.recoveryReadiness.ready ? 'Ready' : 'Action Needed'}
              </div>
              <div className="text-[10px] text-slate-400 truncate">
                Dest: {storageHealth.backupDestination.isEphemeral ? 'Ephemeral' : 'Persistent'}
              </div>
            </div>
          </div>
        </div>
      )}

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
            ) : notification.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            ) : (
              <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
            )}
            <span>{notification.message}</span>
          </div>
          <button
            onClick={() => setNotification(null)}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 text-xs font-bold ml-3"
          >
            ✕
          </button>
        </div>
      )}

      {/* TAB 1: CREATE FULL BACKUP */}
      {activeTab === 'on-demand' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-6">
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">Create Verified Backup Snapshot</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Creates an atomic SQLite <code>VACUUM INTO</code> snapshot packaged with attachments, SHA-256 manifest, and automatic post-creation integrity verification.
              </p>
            </div>

            <form onSubmit={handleCreateBackup} className="space-y-5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 uppercase tracking-wider mb-2">
                  Backup Scope
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {(
                    [
                      {
                        scope: 'FULL' as BackupScope,
                        title: 'Full Enterprise Backup',
                        desc: 'SQLite database + asset attachments, invoices, manuals & SHA-256 manifest (.inasset-backup).',
                        badge: 'Recommended',
                      },
                      {
                        scope: 'DATABASE_ONLY' as BackupScope,
                        title: 'Database Only',
                        desc: 'Consistent SQLite relational database snapshot (.inasset-db).',
                        badge: 'Fast Snapshot',
                      },
                      {
                        scope: 'MASTER_DATA_ONLY' as BackupScope,
                        title: 'Master Data Snapshot',
                        desc: 'Full database snapshot tagged for master-data governance archival.',
                        badge: 'Tagged',
                      },
                    ] as const
                  ).map((opt) => (
                    <div
                      key={opt.scope}
                      onClick={() => setSelectedScope(opt.scope)}
                      className={`p-3.5 rounded-xl border cursor-pointer transition flex flex-col justify-between ${
                        selectedScope === opt.scope
                          ? 'border-indigo-600 bg-indigo-50/50 dark:bg-indigo-950/40 text-indigo-950 dark:text-indigo-200 ring-1 ring-indigo-600'
                          : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-600 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <div>
                        <div className="font-bold text-xs flex items-center justify-between mb-1">
                          <span>{opt.title}</span>
                          {selectedScope === opt.scope && (
                            <CheckCircle2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-normal">{opt.desc}</p>
                      </div>
                      <span className="mt-3 text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 self-start">
                        {opt.badge}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {selectedScope === 'FULL' && (
                <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 rounded-lg flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Layers className="w-4 h-4 text-slate-600 dark:text-slate-400" />
                    <div>
                      <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                        Include Document Attachments Directory
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        Packages all uploaded invoices, certificates &amp; manuals with per-file SHA-256 checksums.
                      </div>
                    </div>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeDocuments}
                      onChange={(e) => setIncludeDocuments(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-200 dark:bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600" />
                  </label>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Custom Snapshot Label (Optional — Existing Archives Are Never Overwritten)
                </label>
                <input
                  type="text"
                  placeholder={`e.g. Inteva_Pre_Audit_${new Date().toISOString().slice(0, 10)}`}
                  value={backupName}
                  onChange={(e) => setBackupName(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-none font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Reason / Change Justification Notes
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Monthly close verified backup before external archival..."
                  value={backupNotes}
                  onChange={(e) => setBackupNotes(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                />
              </div>

              <div className="pt-2 flex items-center justify-between border-t border-slate-100 dark:border-slate-800">
                <span className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  Deep-verified automatically after creation
                </span>
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition flex items-center gap-2 cursor-pointer disabled:opacity-50 shadow-sm"
                >
                  <HardDriveDownload className={`w-4 h-4 ${actionLoading ? 'animate-bounce' : ''}`} />
                  {actionLoading ? 'Creating & Verifying...' : 'Create Full Backup'}
                </button>
              </div>
            </form>
          </div>

          {/* Right Info Column */}
          <div className="space-y-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3">
              <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
                <ShieldCheck className="w-5 h-5" />
                <h3 className="font-bold text-sm text-slate-900 dark:text-slate-100">Recovery Layer Separation</h3>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Database backups protect operational tables and document attachments. Encryption key custody is exported separately via Protected Key Backup.
              </p>
              <button
                type="button"
                onClick={() => setShowKeyBackupModal(true)}
                className="w-full py-2 px-3 rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 text-xs font-semibold hover:bg-indigo-100 dark:hover:bg-indigo-900/50 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                Export Protected Key Backup
              </button>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-3">
              <h4 className="text-xs font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                Latest Verified Snapshot
              </h4>
              {backups.length > 0 ? (
                <div className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-800 rounded-lg space-y-2 text-xs">
                  <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {backups[0].filename}
                  </div>
                  <div className="flex justify-between text-slate-500 dark:text-slate-400">
                    <span>Size:</span>
                    <span className="font-mono text-slate-700 dark:text-slate-300">
                      {formatBytes(backups[0].file_size_bytes)}
                    </span>
                  </div>
                  <div className="flex justify-between text-slate-500 dark:text-slate-400">
                    <span>Created:</span>
                    <span className="font-mono text-slate-700 dark:text-slate-300">
                      {new Date(backups[0].created_at).toLocaleString()}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      downloadAuthenticatedFile(`/api/admin/backups/${backups[0].id}/download`, backups[0].filename).catch(
                        (err) => appToast.error(err?.message || 'Backup download failed')
                      )
                    }
                    className="mt-2 w-full py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded text-center font-semibold text-xs transition cursor-pointer"
                  >
                    Download to Local Computer
                  </button>
                </div>
              ) : (
                <p className="text-xs text-slate-500 dark:text-slate-400 italic">No backups recorded yet.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: RESTORE OPERATIONS (LOCAL COMPUTER + SERVER BACKUP) */}
      {activeTab === 'restore' && (
        <div className="space-y-5">
          {/* Source Selector */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setRestoreSourceMode('local');
                setRestoreConfirmed(false);
              }}
              className={`px-4 py-2 rounded-lg text-xs font-semibold border flex items-center gap-2 cursor-pointer transition ${
                restoreSourceMode === 'local'
                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Upload className="w-4 h-4" />
              Restore from Local Computer
            </button>
            <button
              type="button"
              onClick={() => {
                setRestoreSourceMode('server');
                setRestoreConfirmed(false);
              }}
              className={`px-4 py-2 rounded-lg text-xs font-semibold border flex items-center gap-2 cursor-pointer transition ${
                restoreSourceMode === 'server'
                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Server className="w-4 h-4" />
              Restore from Server Backup ({backups.length})
            </button>
          </div>

          {/* Pre-Restore Safety Snapshot Guardrail */}
          <div className="bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-800/70 rounded-xl p-4 text-amber-950 dark:text-amber-200 shadow-sm flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="text-xs space-y-0.5">
              <div className="font-bold">Unified Transactional Restore Engine &amp; Automatic Safety Snapshot</div>
              <p className="text-[11px] leading-relaxed">
                Both Local Computer and Server Backup restores reuse the single validated restore engine. An immutable pre-restore safety snapshot is captured automatically before applying any changes, older supported backup schemas are upgraded cleanly in staging, and all active user sessions are invalidated upon completion.
              </p>
            </div>
          </div>

          {safetySnapshotInfo && (
            <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-300 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-200 text-xs flex items-center gap-3">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <div>
                <div className="font-bold">Restore Completed Successfully — Reloading for Re-Authentication...</div>
                <div className="text-emerald-800 dark:text-emerald-300 font-mono text-[11px] mt-0.5">{safetySnapshotInfo}</div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Step 1: Select / Upload Backup */}
            <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
              {restoreSourceMode === 'local' ? (
                <>
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      1. Upload Backup from Your Local Computer
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Select an <code>.inasset-backup</code> or <code>.inasset-db</code> file stored on your computer (e.g., <code>AssetPlus_Inteva_India_Demo_Full.inasset-backup</code>). The file is streamed securely to isolated server staging for deep verification before any restore occurs.
                    </p>
                  </div>

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".inasset-backup,.inasset-db,.db"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleUploadLocalBackupFile(f);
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
                      if (f) handleUploadLocalBackupFile(f);
                    }}
                    onClick={() => !uploadingLocal && fileInputRef.current?.click()}
                    className={`border-2 border-dashed rounded-xl p-6 text-center cursor-pointer transition space-y-2 ${
                      dragActive
                        ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-950/40'
                        : 'border-slate-300 dark:border-slate-700 hover:border-indigo-400 dark:hover:border-indigo-500 bg-slate-50/60 dark:bg-slate-800/40'
                    }`}
                  >
                    <Upload className="w-8 h-8 mx-auto text-indigo-500" />
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      {uploadingLocal
                        ? `Uploading & validating ${uploadingFilename}...`
                        : 'Click to browse your computer or drag & drop a backup file'}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Supported formats: <code>.inasset-backup</code>, <code>.inasset-db</code> · Max upload:{' '}
                      {storageHealth?.uploadLimits?.maxUploadMb || 512} MB
                    </div>
                  </div>

                  {uploadingLocal && (
                    <div className="space-y-1.5">
                      <div className="flex justify-between text-[11px] font-mono text-slate-600 dark:text-slate-400">
                        <span className="truncate max-w-[220px]">{uploadingFilename}</span>
                        <span>{uploadProgressPct}%</span>
                      </div>
                      <div className="w-full h-2 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-indigo-600 transition-all duration-200"
                          style={{ width: `${uploadProgressPct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {stagedUploadId && (
                    <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-emerald-900 dark:text-emerald-200">
                          Staged on Server &amp; Validated
                        </div>
                        <div className="text-[10px] font-mono text-emerald-700 dark:text-emerald-400 truncate">
                          Expires {stagedUploadExpiresAt ? new Date(stagedUploadExpiresAt).toLocaleTimeString() : 'in 30m'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleCancelStagedUpload}
                        className="px-2.5 py-1 rounded border border-emerald-300 dark:border-emerald-700 text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer shrink-0"
                      >
                        Discard Upload
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      1. Select Server Backup Snapshot
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Choose a backup stored on the server to run isolated inspection and preview restore impact.
                    </p>
                  </div>

                  <div className="max-h-80 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                    {backups.length === 0 ? (
                      <div className="p-5 text-center text-slate-400">
                        No server backups stored yet. Switch to <strong>Restore from Local Computer</strong> to upload a backup file.
                      </div>
                    ) : (
                      backups.map((b) => (
                        <div
                          key={b.id}
                          onClick={() => loadServerBackupPreview(b)}
                          className={`p-3 cursor-pointer transition flex items-center justify-between ${
                            selectedBackupForRestore?.id === b.id
                              ? 'bg-indigo-50 dark:bg-indigo-950/50 border-l-4 border-indigo-600'
                              : 'hover:bg-slate-50 dark:hover:bg-slate-800'
                          }`}
                        >
                          <div className="min-w-0 pr-3">
                            <div className="font-mono font-bold text-slate-900 dark:text-slate-100 truncate">
                              {b.filename}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-2 mt-0.5">
                              <span>{b.backup_type}</span>
                              <span>•</span>
                              <span>{formatBytes(b.file_size_bytes)}</span>
                              <span>•</span>
                              <span>{new Date(b.created_at).toLocaleString()}</span>
                            </div>
                          </div>
                          {selectedBackupForRestore?.id === b.id && (
                            <CheckCircle2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Step 2: Restore Preview + Explicit Confirmation & Reauthentication */}
            <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-5">
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                2. Restore Preview &amp; Administrator Authorization
              </h3>

              {serverPreviewLoading ? (
                <div className="p-6 border border-slate-200 dark:border-slate-800 rounded-xl text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin text-indigo-500" />
                  Staging archive in isolation and inspecting integrity, schema, and record counts...
                </div>
              ) : activePreview ? (
                renderRestorePreviewCard(activePreview)
              ) : (
                <div className="p-8 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-xl text-center text-xs text-slate-400">
                  {restoreSourceMode === 'local'
                    ? 'Upload a local .inasset-backup or .inasset-db file on the left to inspect its full Restore Preview.'
                    : 'Select a server backup snapshot on the left to inspect its full Restore Preview.'}
                </div>
              )}

              {restoreStatus && (
                <div className="p-3 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200 text-xs flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                  <span>{restoreStatus}</span>
                </div>
              )}

              <form onSubmit={handleExecuteRestore} className="space-y-4 pt-2 border-t border-slate-100 dark:border-slate-800">
                <label className="flex items-start gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={restoreConfirmed}
                    onChange={(e) => setRestoreConfirmed(e.target.checked)}
                    disabled={!activePreview?.readyToRestore || actionLoading}
                    className="mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                  />
                  <span>
                    I have reviewed the Restore Preview and understand that executing this restore will replace the current operational database and attachments with the backup, take an automatic pre-restore safety snapshot, and immediately sign out all users.
                  </span>
                </label>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Administrator Re-Authentication Password *
                  </label>
                  <input
                    type="password"
                    autoComplete="current-password"
                    placeholder="Enter your current Administrator password"
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    disabled={!activePreview?.readyToRestore || actionLoading}
                    required
                    className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-lg focus:ring-2 focus:ring-rose-500 focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  {restoreSourceMode === 'local' && stagedUploadId && (
                    <button
                      type="button"
                      onClick={handleCancelStagedUpload}
                      disabled={actionLoading}
                      className="px-4 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      Cancel
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={!activePreview?.readyToRestore || !restoreConfirmed || !adminPassword.trim() || actionLoading}
                    className="px-5 py-2.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition flex items-center gap-2 cursor-pointer disabled:opacity-40 shadow-sm"
                  >
                    <RotateCcw className={`w-4 h-4 ${actionLoading ? 'animate-spin' : ''}`} />
                    {actionLoading
                      ? 'Executing Verified Restore...'
                      : restoreSourceMode === 'local'
                      ? 'Confirm & Restore Uploaded Backup'
                      : 'Confirm & Restore Server Backup'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: BACKUP HISTORY */}
      {activeTab === 'history' && (
        <div className="space-y-4">
          <InAssetDataGrid
            moduleKey="admin_backup_history"
            userId={currentUser?.id}
            data={backups}
            columns={backupColumns}
            keyField="id"
            defaultSortField="created_at"
            defaultSortDirection="desc"
            loading={loading}
            searchPlaceholder="Search archives by filename, schema version, origin, or notes..."
            emptyMessage="No backup archives generated yet."
            toolbarActions={
              <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono text-xs font-semibold tabular-nums">
                Total Storage: {formatBytes(backups.reduce((acc, b) => acc + (b.file_size_bytes || 0), 0))}
              </span>
            }
          />
        </div>
      )}

      {/* TAB 4: BACKUP SETTINGS & AUTOMATED SCHEDULES */}
      {activeTab === 'schedules' && (
        <div className="space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
                Automated Backup Schedules &amp; Retention Policies
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Live background scheduler executes verified snapshots, prunes expired scheduled copies while protecting the last verified recoverable backup, and alerts administrators on failure.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowStorageConfigModal(true)}
              className="px-3.5 py-2 rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 text-xs font-semibold hover:bg-indigo-100 dark:hover:bg-indigo-900/50 flex items-center gap-1.5 cursor-pointer"
            >
              <HardDrive className="w-3.5 h-3.5" />
              Persistent Deployment Setup
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {schedules.map((schedule) => {
              const isEditing = editingScheduleId === schedule.id && scheduleDraft;
              return (
                <div
                  key={schedule.id}
                  className={`bg-white dark:bg-slate-900 border rounded-xl p-5 shadow-sm space-y-4 flex flex-col justify-between transition ${
                    schedule.is_enabled
                      ? 'border-slate-300 dark:border-slate-700'
                      : 'border-slate-200 dark:border-slate-800 opacity-80 bg-slate-50/50 dark:bg-slate-800/35'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <span className="px-2.5 py-1 text-xs font-mono font-bold rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70">
                        {schedule.frequency} BACKUP
                      </span>
                      <label className="relative inline-flex items-center cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(schedule.is_enabled)}
                          onChange={() => handleToggleSchedule(schedule)}
                          className="sr-only peer"
                        />
                        <div className="w-8 h-4 bg-slate-200 dark:bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-emerald-600" />
                      </label>
                    </div>

                    {isEditing ? (
                      <div className="space-y-3 text-xs">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[10px] font-semibold text-slate-500 mb-1">Frequency</label>
                            <select
                              value={scheduleDraft.frequency}
                              onChange={(e) =>
                                setScheduleDraft({ ...scheduleDraft, frequency: e.target.value as any })
                              }
                              className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                            >
                              <option value="HOURLY">HOURLY</option>
                              <option value="DAILY">DAILY</option>
                              <option value="WEEKLY">WEEKLY</option>
                              <option value="MONTHLY">MONTHLY</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] font-semibold text-slate-500 mb-1">Time (UTC)</label>
                            <input
                              type="text"
                              value={scheduleDraft.time_of_day}
                              onChange={(e) => setScheduleDraft({ ...scheduleDraft, time_of_day: e.target.value })}
                              placeholder="02:00"
                              className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-[10px] font-semibold text-slate-500 mb-1">Max Count</label>
                            <input
                              type="number"
                              min={1}
                              max={365}
                              value={scheduleDraft.retention_count}
                              onChange={(e) =>
                                setScheduleDraft({ ...scheduleDraft, retention_count: Number(e.target.value) || 7 })
                              }
                              className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] font-semibold text-slate-500 mb-1">Max Days</label>
                            <input
                              type="number"
                              min={1}
                              max={3650}
                              value={scheduleDraft.retention_days}
                              onChange={(e) =>
                                setScheduleDraft({ ...scheduleDraft, retention_days: Number(e.target.value) || 30 })
                              }
                              className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-xs"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                            Destination Directory (Blank = Default Centralized Backups Dir)
                          </label>
                          <input
                            type="text"
                            value={scheduleDraft.destination_dir}
                            onChange={(e) => setScheduleDraft({ ...scheduleDraft, destination_dir: e.target.value })}
                            placeholder="e.g. D:\\AssetPlusBackups or /mnt/backups/assetplus"
                            className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-[11px]"
                          />
                        </div>
                        <label className="flex items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={scheduleDraft.includes_documents}
                            onChange={(e) =>
                              setScheduleDraft({ ...scheduleDraft, includes_documents: e.target.checked })
                            }
                          />
                          <span>Include attachment documents (.inasset-backup)</span>
                        </label>
                        <div className="flex gap-2 pt-2">
                          <button
                            type="button"
                            onClick={() => handleSaveSchedule(schedule.id)}
                            disabled={actionLoading}
                            className="flex-1 py-1.5 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-semibold cursor-pointer"
                          >
                            Save Policy
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingScheduleId(null);
                              setScheduleDraft(null);
                            }}
                            className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2 text-xs">
                        <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Schedule</span>
                          <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                            {schedule.time_of_day} UTC · {schedule.scope}
                          </span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Retention</span>
                          <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                            Keep {schedule.retention_count} / {schedule.retention_days || 30}d
                          </span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800 gap-2">
                          <span className="text-slate-500 dark:text-slate-400 shrink-0">Destination</span>
                          <span className="font-mono text-[11px] text-right truncate text-slate-700 dark:text-slate-300">
                            {schedule.destination_info?.sanitizedPathDisplay || 'Centralized Backups'}{' '}
                            {schedule.destination_info?.isEphemeral ? '(Ephemeral)' : '(Persistent)'}
                          </span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-slate-100 dark:border-slate-800">
                          <span className="text-slate-500 dark:text-slate-400">Next Run</span>
                          <span className="font-mono text-indigo-600 dark:text-indigo-400 font-semibold text-[11px]">
                            {schedule.next_run_at ? new Date(schedule.next_run_at).toLocaleString() : 'Scheduled'}
                          </span>
                        </div>
                        <div className="flex justify-between py-1">
                          <span className="text-slate-500 dark:text-slate-400">Last Status</span>
                          <span
                            className={`font-semibold flex items-center gap-1 ${
                              schedule.last_run_status === 'FAILED'
                                ? 'text-rose-600 dark:text-rose-400'
                                : 'text-emerald-600 dark:text-emerald-400'
                            }`}
                          >
                            {schedule.last_run_status === 'FAILED' ? (
                              <AlertTriangle className="w-3.5 h-3.5" />
                            ) : (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            )}
                            {schedule.last_run_status || 'PENDING'}
                          </span>
                        </div>
                        {schedule.last_error && (
                          <div className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-[11px] text-rose-700 dark:text-rose-300">
                            {schedule.last_error}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {!isEditing && (
                    <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex gap-2">
                      <button
                        type="button"
                        onClick={() => startEditSchedule(schedule)}
                        className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Configure
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRunScheduleNow(schedule.id, schedule.frequency)}
                        disabled={actionLoading}
                        className="flex-1 py-2 px-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        Run Now
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* STORAGE CONFIGURATION GUIDANCE MODAL */}
      {showStorageConfigModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-xl max-w-2xl w-full p-6 space-y-4 border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <HardDrive className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Persistent Runtime Storage Configuration (`INASSET_DATA_DIR`)
                </h3>
              </div>
              <button
                onClick={() => setShowStorageConfigModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 font-bold"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-600 dark:text-slate-300">
              <p>
                AssetPlus stores its SQLite database, WAL journals, attachments, backups, recovery checkpoints, installation state, Secret Vault, and scheduler state under a single centralized directory controlled by <code className="font-mono font-semibold">INASSET_DATA_DIR</code>. When configured, AssetPlus fails closed if the directory is unavailable and never silently falls back to temporary storage.
              </p>

              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  Windows Local / Server Persistent Deployment (PowerShell)
                </div>
                <pre className="p-2.5 rounded bg-slate-900 text-slate-100 font-mono text-[11px] overflow-x-auto">
{`$env:NODE_ENV="production"
$env:INASSET_DATA_DIR="C:\\ProgramData\\AssetPlus\\data"
npm run build
npm start`}
                </pre>
              </div>

              <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="font-semibold text-slate-900 dark:text-slate-100">
                  Linux / Docker Persistent Volume Deployment
                </div>
                <pre className="p-2.5 rounded bg-slate-900 text-slate-100 font-mono text-[11px] overflow-x-auto">
{`export NODE_ENV=production
export INASSET_DATA_DIR=/var/lib/assetplus/data
npm run build && npm start`}
                </pre>
              </div>

              <p className="text-[11px] text-amber-800 dark:text-amber-300">
                Note: Hosted preview containers (such as Google AI Studio) use ephemeral container disks that reset on container recycle. Always download verified <code>.inasset-backup</code> files to your local computer and use <strong>Restore from Local Computer</strong> if a preview container recycles.
              </p>
            </div>

            <div className="flex justify-end">
              <button
                onClick={() => setShowStorageConfigModal(false)}
                className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PROTECTED KEY BACKUP EXPORT MODAL */}
      {showKeyBackupModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-xl max-w-lg w-full p-6 space-y-4 border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Protected Key Backup &amp; Recovery
                </h3>
              </div>
              <button
                onClick={() => setShowKeyBackupModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 font-bold"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Secret Vault encryption keys (RMK/DEK) are intentionally excluded from operational database backups. Export an encrypted Protected Key Backup bundle with a strong recovery passphrase (minimum 16 characters) and store it separately from database archives.
            </p>

            <form onSubmit={handleExportProtectedKeyBackup} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Recovery Bundle Passphrase (min 16 characters) *
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={keyBackupPassphrase}
                  onChange={(e) => setKeyBackupPassphrase(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Confirm Recovery Passphrase *
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={keyBackupPassphraseConfirm}
                  onChange={(e) => setKeyBackupPassphraseConfirm(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-xs border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowKeyBackupModal(false)}
                  className="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={keyBackupExporting}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {keyBackupExporting ? 'Exporting...' : 'Download Protected Key Backup'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Verification Result Modal */}
      {verificationResult && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-xl max-w-lg w-full p-6 space-y-4 border border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileCheck className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Deep Backup Integrity Verification
                </h3>
              </div>
              <button
                onClick={() => setVerificationResult(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 font-bold"
              >
                ✕
              </button>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">File:</span>
                <span className="font-mono font-bold text-slate-800 dark:text-slate-200 truncate max-w-[260px]">
                  {verificationResult.filename}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">Status:</span>
                <span
                  className={`font-semibold flex items-center gap-1 ${
                    verificationResult.verified
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {verificationResult.verified ? 'VERIFIED INTEGRITY MATCH' : 'VERIFICATION FAILED'}
                </span>
              </div>
              {verificationResult.dbIntegrityOk !== undefined && (
                <div className="flex justify-between">
                  <span className="text-slate-500 dark:text-slate-400">SQLite Integrity / FK:</span>
                  <span className="font-mono text-slate-800 dark:text-slate-200">
                    {verificationResult.dbIntegrityOk ? 'OK' : 'FAIL'} / {verificationResult.foreignKeyViolations ?? 0} FK error(s)
                  </span>
                </div>
              )}
              <div>
                <span className="text-slate-500 dark:text-slate-400 block mb-1">Expected SHA-256 (Catalog):</span>
                <span className="font-mono text-[11px] block bg-white dark:bg-slate-900 p-2 rounded border border-slate-200 dark:border-slate-800 break-all text-slate-700 dark:text-slate-300">
                  {verificationResult.expectedHash}
                </span>
              </div>
              <div>
                <span className="text-slate-500 dark:text-slate-400 block mb-1">Actual SHA-256 (Disk File):</span>
                <span className="font-mono text-[11px] block bg-white dark:bg-slate-900 p-2 rounded border border-slate-200 dark:border-slate-800 break-all text-slate-700 dark:text-slate-300">
                  {verificationResult.actualHash}
                </span>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                onClick={() => setVerificationResult(null)}
                className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-xs font-semibold hover:bg-indigo-700 transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default BackupRestoreView;
