import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ClipboardCheck,
  Code2,
  Database,
  Download,
  FileCheck2,
  HardDrive,
  History,
  KeyRound,
  Layers,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Unlock,
  XCircle,
} from 'lucide-react';
import { InAssetPageHeader } from '../components/layout/InAssetPageHeader.tsx';
import { appConfirm, appToast } from '../components/ui/FeedbackProvider.tsx';
import {
  computeMigrationActionAvailability,
  DbMigrationStatusResponse,
  DocumentStorageMode,
  EnterpriseMigrationJob,
  EnterpriseMigrationJobState,
  formatBytes,
  formatDateTimeShort,
  MigrationPathwayId,
  MssqlAuthMode,
  MssqlConnectionTestResult,
  OutOfBandMigrationAuditEvent,
  resolveEnterpriseDestinationIdentity,
} from '../components/admin/DbMigrationTypes.ts';
import { downloadAuthenticatedFile, fetchJson } from '../lib/api.ts';
import { hasPermission, isGlobalAdminUser as checkGlobalAdmin } from '../lib/rbacClient.ts';
import { User } from '../types/inasset.ts';

interface DatabaseMigrationViewProps {
  currentUser: User;
}

type WorkflowStageId =
  | 'overview'
  | 'configure'
  | 'connection_compat'
  | 'assessment'
  | 'dry_run'
  | 'checkpoint'
  | 'execution'
  | 'reconciliation'
  | 'cutover'
  | 'completion_history';

const WORKFLOW_STAGES: Array<{ id: WorkflowStageId; step: number; label: string; shortLabel: string }> = [
  { id: 'overview', step: 1, label: '1. Migration Overview', shortLabel: '1. Overview' },
  { id: 'configure', step: 2, label: '2. Source & Destination Configuration', shortLabel: '2. Configure' },
  { id: 'connection_compat', step: 3, label: '3. Connection & Compatibility', shortLabel: '3. Connect' },
  { id: 'assessment', step: 4, label: '4. Pre-migration Assessment', shortLabel: '4. Assess' },
  { id: 'dry_run', step: 5, label: '5. Isolated Dry Run', shortLabel: '5. Dry Run' },
  { id: 'checkpoint', step: 6, label: '6. Recovery Checkpoint', shortLabel: '6. Checkpoint' },
  { id: 'execution', step: 7, label: '7. Migration Execution & Progress', shortLabel: '7. Execute' },
  { id: 'reconciliation', step: 8, label: '8. Reconciliation Review', shortLabel: '8. Reconcile' },
  { id: 'cutover', step: 9, label: '9. Explicit Cutover Approval', shortLabel: '9. Cutover' },
  { id: 'completion_history', step: 10, label: '10. Completion, Recovery & History', shortLabel: '10. Recovery & History' },
];

function getJobStateBadgeClass(state: EnterpriseMigrationJobState | string): string {
  switch (state) {
    case 'COMPLETED':
    case 'CUTOVER_READY':
    case 'READY':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    case 'CHECKPOINT_CREATED':
    case 'VALIDATING':
    case 'DRY_RUN':
    case 'MIGRATING':
    case 'RECONCILING':
    case 'CUTOVER_IN_PROGRESS':
      return 'ap-badge-primary';
    case 'RECOVERY_REQUIRED':
    case 'FAILED':
      return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30';
    case 'CANCELLED':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
    default:
      return 'ap-surface-subtle ap-text-muted border-[var(--ap-border)]';
  }
}

function getCutoverPhaseBadgeClass(phase?: string): string {
  switch (phase) {
    case 'COMPLETED':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    case 'CUTOVER_IN_PROGRESS':
      return 'ap-badge-primary';
    case 'RECOVERY_REQUIRED':
      return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30';
    case 'ROLLED_BACK':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
    default:
      return 'ap-surface-subtle ap-text-muted border-[var(--ap-border)]';
  }
}

function sanitizeErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : fallback;
  // Never echo potential passwords, connection strings, or key material in UI alerts
  if (/password\s*=|pwd\s*=|secret|aes-256|BEGIN\s+PRIVATE/i.test(raw)) {
    return `${fallback} (sensitive details redacted — inspect server audit trail).`;
  }
  return raw || fallback;
}

export const DatabaseMigrationView: React.FC<DatabaseMigrationViewProps> = ({ currentUser }) => {
  const isGlobalAdminUser = useMemo(
    () =>
      Boolean(
        currentUser &&
          (checkGlobalAdmin(currentUser) ||
            hasPermission(currentUser, 'db_migration.manage') ||
            hasPermission(currentUser, 'db_migration.read'))
      ),
    [currentUser]
  );

  const [activeStage, setActiveStage] = useState<WorkflowStageId>('overview');
  const [status, setStatus] = useState<DbMigrationStatusResponse | null>(null);
  const [jobs, setJobs] = useState<EnterpriseMigrationJob[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedJob, setSelectedJob] = useState<EnterpriseMigrationJob | null>(null);
  const [auditEvents, setAuditEvents] = useState<OutOfBandMigrationAuditEvent[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Stage 2 & 3 — Source / Destination & SQL Server Profile State
  const [pathway, setPathway] = useState<MigrationPathwayId>('SQLITE_TO_MSSQL');
  const [targetSqlitePath, setTargetSqlitePath] = useState('');
  const [documentStorageMode, setDocumentStorageMode] = useState<DocumentStorageMode>('mssql_blob');
  const [targetDocumentsDir, setTargetDocumentsDir] = useState('');
  const [batchSize, setBatchSize] = useState<number>(500);
  const [autoCreateDatabase, setAutoCreateDatabase] = useState<boolean>(true);
  const [isDryRunOnly, setIsDryRunOnly] = useState<boolean>(false);

  // Encrypted SQL Server profile fields (password never pre-filled or persisted in client state)
  const [server, setServer] = useState('');
  const [port, setPort] = useState<number>(1433);
  const [instanceName, setInstanceName] = useState('');
  const [database, setDatabase] = useState('AssetPlusProd');
  const [authMode, setAuthMode] = useState<MssqlAuthMode>('sql');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [domain, setDomain] = useState('');
  const [encrypt, setEncrypt] = useState(true);
  const [trustServerCertificate, setTrustServerCertificate] = useState(false);
  const [testResult, setTestResult] = useState<MssqlConnectionTestResult | null>(null);
  const [ddlPreview, setDdlPreview] = useState<string | null>(null);

  // Stage 4 & 7 & 8 filters
  const [findingFilter, setFindingFilter] = useState<'ALL' | 'BLOCKING' | 'WARNING' | 'AUTO_TRANSLATED'>('ALL');
  const [tableFilter, setTableFilter] = useState('');

  // Stage 9 — Explicit Cutover Approval Form State
  const [confirmDestinationIdentity, setConfirmDestinationIdentity] = useState('');
  const [cutoverAdminPassword, setCutoverAdminPassword] = useState('');
  const [cutoverNotes, setCutoverNotes] = useState('');
  const [enableWritesImmediately, setEnableWritesImmediately] = useState(false);

  // Stage 10 — Rollback & Recovery State
  const [rollbackAdminPassword, setRollbackAdminPassword] = useState('');
  const [rollbackNotes, setRollbackNotes] = useState('');
  const [postWriteConfirmed, setPostWriteConfirmed] = useState(false);
  const [confirmDataLossPhrase, setConfirmDataLossPhrase] = useState('');
  const [recoveryResolution, setRecoveryResolution] = useState<'ROLLBACK_TO_SOURCE' | 'COMPLETE_TO_DESTINATION'>('ROLLBACK_TO_SOURCE');
  const [recoveryAdminPassword, setRecoveryAdminPassword] = useState('');
  const [recoveryReason, setRecoveryReason] = useState('');
  const [recoveryEnableWrites, setRecoveryEnableWrites] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const [statusData, jobsResp, auditResp] = await Promise.all([
        fetchJson<DbMigrationStatusResponse>('/api/admin/db-migration/status'),
        fetchJson<{ jobs: EnterpriseMigrationJob[]; interruptedJobIds: string[] }>('/api/admin/db-migration/enterprise/jobs'),
        fetchJson<{ events: OutOfBandMigrationAuditEvent[] }>('/api/admin/db-migration/enterprise/audit?limit=60'),
      ]);
      setStatus(statusData);
      setJobs(jobsResp.jobs || []);
      setAuditEvents(auditResp.events || []);

      if (statusData.mssqlProfile && !server) {
        setServer(statusData.mssqlProfile.server || '');
        setPort(statusData.mssqlProfile.port || 1433);
        setInstanceName(statusData.mssqlProfile.instanceName || '');
        setDatabase(statusData.mssqlProfile.database || 'AssetPlusProd');
        setAuthMode(statusData.mssqlProfile.authMode || 'sql');
        setUsername(statusData.mssqlProfile.username || '');
        setDomain(statusData.mssqlProfile.domain || '');
        setEncrypt(statusData.mssqlProfile.encrypt);
        setTrustServerCertificate(statusData.mssqlProfile.trustServerCertificate);
      }

      if (!selectedJobId && jobsResp.jobs && jobsResp.jobs.length > 0) {
        setSelectedJobId(jobsResp.jobs[0].jobId);
        setSelectedJob(jobsResp.jobs[0]);
      } else if (selectedJobId && jobsResp.jobs) {
        const refreshed = jobsResp.jobs.find((j) => j.jobId === selectedJobId);
        if (refreshed) setSelectedJob(refreshed);
      }
    } catch (err) {
      setLoadError(sanitizeErrorMessage(err, 'Unable to load Database Migration Centre status.'));
    } finally {
      setLoading(false);
    }
  }, [server, selectedJobId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const refreshSelectedJob = useCallback(async (jobId: string) => {
    try {
      const detail = await fetchJson<EnterpriseMigrationJob>(`/api/admin/db-migration/enterprise/jobs/${jobId}`);
      setSelectedJob(detail);
    } catch {
      // Ignore transient poll errors
    }
  }, []);

  useEffect(() => {
    if (!selectedJobId) return;
    refreshSelectedJob(selectedJobId);
  }, [selectedJobId, refreshSelectedJob]);

  const isJobActive = Boolean(
    selectedJob &&
      ['VALIDATING', 'DRY_RUN', 'MIGRATING', 'RECONCILING', 'CUTOVER_IN_PROGRESS'].includes(
        selectedJob.state
      )
  );

  useEffect(() => {
    if (!selectedJobId || !isJobActive) return;
    const timer = window.setInterval(() => {
      refreshSelectedJob(selectedJobId);
      loadAll();
    }, 1800);
    return () => window.clearInterval(timer);
  }, [selectedJobId, isJobActive, refreshSelectedJob, loadAll]);

  const cutoverState = status?.enterprise?.cutoverState ?? null;
  const actions = useMemo(
    () => computeMigrationActionAvailability(selectedJob, cutoverState, isGlobalAdminUser),
    [selectedJob, cutoverState, isGlobalAdminUser]
  );

  const expectedDestinationId = useMemo(
    () => resolveEnterpriseDestinationIdentity(selectedJob),
    [selectedJob]
  );

  const progressPercent = useMemo(() => {
    if (!selectedJob) return 0;
    if (selectedJob.state === 'COMPLETED' || selectedJob.state === 'CUTOVER_READY') return 100;
    if (selectedJob.totalPersistentRows <= 0) return 0;
    return Math.min(100, Math.round((selectedJob.transferredRows / selectedJob.totalPersistentRows) * 100));
  }, [selectedJob]);

  // =========================================================================
  // HANDLERS
  // =========================================================================

  const handleTestMssqlConnection = async () => {
    if (!server.trim() || !database.trim()) {
      appToast.warning('Enter SQL Server host and target database name before testing.');
      return;
    }
    try {
      setBusyAction('test_conn');
      setTestResult(null);
      const res = await fetchJson<MssqlConnectionTestResult>('/api/admin/db-migration/connection/test', {
        method: 'POST',
        body: JSON.stringify({
          server: server.trim(),
          port,
          instanceName: instanceName.trim() || undefined,
          database: database.trim(),
          authMode,
          username: username.trim(),
          password: password || undefined,
          domain: domain.trim() || undefined,
          encrypt,
          trustServerCertificate,
          saveOnSuccess: true,
        }),
      });
      setTestResult(res);
      if (res.success) {
        setPassword('');
        appToast.success(`Connected to SQL Server (${res.latencyMs} ms). Encrypted profile saved.`);
        await loadAll();
      } else {
        appToast.error(sanitizeErrorMessage(res.error, 'SQL Server connection test failed.'));
      }
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'SQL Server connection test failed.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveMssqlProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!server.trim() || !database.trim()) {
      appToast.warning('SQL Server host and database name are required.');
      return;
    }
    try {
      setBusyAction('save_profile');
      await fetchJson('/api/admin/db-migration/connection', {
        method: 'PUT',
        body: JSON.stringify({
          server: server.trim(),
          port,
          instanceName: instanceName.trim() || undefined,
          database: database.trim(),
          authMode,
          username: username.trim(),
          password: password || undefined,
          domain: domain.trim() || undefined,
          encrypt,
          trustServerCertificate,
        }),
      });
      setPassword('');
      appToast.success('SQL Server connection profile encrypted and saved to the Secret Vault.');
      await loadAll();
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to save encrypted SQL Server profile.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearMssqlProfile = async () => {
    const ok = await appConfirm({
      title: 'Remove Saved SQL Server Profile',
      message: 'Clear the encrypted SQL Server connection profile from runtime configuration? Your active SQLite database will not be modified.',
      confirmLabel: 'Remove Profile',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      setBusyAction('clear_profile');
      await fetchJson('/api/admin/db-migration/connection', { method: 'DELETE' });
      setServer('');
      setUsername('');
      setPassword('');
      setTestResult(null);
      appToast.success('Encrypted SQL Server profile cleared.');
      await loadAll();
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to clear SQL Server profile.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoadDdlPreview = async () => {
    try {
      setBusyAction('ddl');
      const res = await fetchJson<{ ddlScript: string }>(
        `/api/admin/db-migration/ddl-preview?documentStorageMode=${encodeURIComponent(documentStorageMode)}&database=${encodeURIComponent(database.trim() || 'AssetPlusProd')}`
      );
      setDdlPreview(res.ddlScript);
      appToast.success('Generated target T-SQL schema blueprint.');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to generate T-SQL DDL preview.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateEnterpriseJob = async () => {
    try {
      setBusyAction('create_job');
      const source =
        pathway === 'MSSQL_TO_SQLITE'
          ? {
              dialect: 'mssql' as const,
              mssqlSummary: status?.mssqlProfile
                ? {
                    server: status.mssqlProfile.server,
                    port: status.mssqlProfile.port,
                    database: status.mssqlProfile.database,
                    instanceName: status.mssqlProfile.instanceName,
                    authMode: status.mssqlProfile.authMode,
                    username: status.mssqlProfile.username,
                    encrypt: status.mssqlProfile.encrypt,
                    trustServerCertificate: status.mssqlProfile.trustServerCertificate,
                  }
                : undefined,
            }
          : {
              dialect: 'sqlite' as const,
              sqlitePath: status?.sourceSqlite.path,
              docsDir: status?.sourceSqlite.docsDir,
            };

      const destination =
        pathway === 'SQLITE_TO_MSSQL'
          ? {
              dialect: 'mssql' as const,
              documentStorageMode,
              targetDocumentsDir: targetDocumentsDir.trim() || undefined,
              autoCreateDatabase,
              mssqlSummary: {
                server: server.trim() || status?.mssqlProfile?.server || '',
                port,
                database: database.trim() || status?.mssqlProfile?.database || '',
                instanceName: instanceName.trim() || status?.mssqlProfile?.instanceName || undefined,
                authMode,
                username: username.trim() || status?.mssqlProfile?.username || undefined,
                encrypt,
                trustServerCertificate,
              },
            }
          : {
              dialect: 'sqlite' as const,
              sqlitePath: targetSqlitePath.trim(),
              documentStorageMode: 'filesystem' as const,
              targetDocumentsDir: targetDocumentsDir.trim() || undefined,
              autoCreateDatabase: true,
            };

      const created = await fetchJson<EnterpriseMigrationJob>('/api/admin/db-migration/enterprise/jobs', {
        method: 'POST',
        body: JSON.stringify({
          pathway,
          source,
          destination,
          batchSize,
          isDryRunOnly,
        }),
      });
      setSelectedJobId(created.jobId);
      setSelectedJob(created);
      appToast.success(`Created durable migration job ${created.jobId} (DRAFT).`);
      await loadAll();
      setActiveStage('connection_compat');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to create enterprise migration job.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAssessJob = async (testTargetConnection: boolean) => {
    if (!selectedJob) return;
    try {
      setBusyAction('assess');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/assess`,
        {
          method: 'POST',
          body: JSON.stringify({ testTargetConnection }),
        }
      );
      setSelectedJob(updated);
      await loadAll();
      if (updated.assessment?.overallStatus === 'BLOCKED') {
        appToast.warning('Assessment completed with blocking findings. Review before proceeding.');
      } else {
        appToast.success(`Assessment passed (${updated.assessment?.overallStatus}). Job state: ${updated.state}.`);
      }
      setActiveStage('assessment');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Pre-migration assessment failed.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunDryRun = async () => {
    if (!selectedJob) return;
    try {
      setBusyAction('dry_run');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/dry-run`,
        { method: 'POST' }
      );
      setSelectedJob(updated);
      await loadAll();
      appToast.success('Isolated staging dry-run completed. Active operational database was untouched.');
      setActiveStage('dry_run');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Isolated staging dry-run failed.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateCheckpoint = async () => {
    if (!selectedJob) return;
    try {
      setBusyAction('checkpoint');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/checkpoint`,
        { method: 'POST' }
      );
      setSelectedJob(updated);
      await loadAll();
      appToast.success(`Recovery checkpoint ${updated.recoveryCheckpoint?.checkpointId || ''} created and SHA-256 verified.`);
      setActiveStage('checkpoint');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to create recovery checkpoint.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteTransfer = async () => {
    if (!selectedJob) return;
    const ok = await appConfirm({
      title: 'Start Checkpointed Migration Execution',
      message: `Transfer persistent data from the verified recovery snapshot to destination "${expectedDestinationId}"? The active operational database remains active and untouched until explicit cutover.`,
      confirmLabel: 'Execute Transfer',
      variant: 'primary',
    });
    if (!ok) return;
    try {
      setBusyAction('execute');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/execute`,
        { method: 'POST' }
      );
      setSelectedJob(updated);
      await loadAll();
      appToast.success(`Transfer & reconciliation completed. Current state: ${updated.state}.`);
      setActiveStage(updated.state === 'CUTOVER_READY' ? 'reconciliation' : 'execution');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Migration execution encountered an error.'));
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleResumeTransfer = async () => {
    if (!selectedJob) return;
    try {
      setBusyAction('resume');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/resume`,
        { method: 'POST' }
      );
      setSelectedJob(updated);
      await loadAll();
      appToast.success(`Migration resumed cleanly from persisted checkpoint. State: ${updated.state}.`);
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to resume migration job.'));
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelJob = async () => {
    if (!selectedJob) return;
    const ok = await appConfirm({
      title: 'Cancel Migration Job',
      message: `Cancel job ${selectedJob.jobId}? The active operational database will remain untouched.`,
      confirmLabel: 'Cancel Job',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      setBusyAction('cancel');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/cancel`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: 'Cancelled by Global Administrator from Migration Centre' }),
        }
      );
      setSelectedJob(updated);
      await loadAll();
      appToast.info(`Job ${updated.jobId} cancelled.`);
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to cancel migration job.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconcile = async () => {
    if (!selectedJob) return;
    try {
      setBusyAction('reconcile');
      const updated = await fetchJson<EnterpriseMigrationJob>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/reconcile`,
        { method: 'POST' }
      );
      setSelectedJob(updated);
      await loadAll();
      if (updated.reconciliation?.passed) {
        appToast.success('Deterministic reconciliation PASSED with zero unexpected discrepancies.');
      } else {
        appToast.warning('Reconciliation found discrepancies. Cutover remains locked.');
      }
      setActiveStage('reconciliation');
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Deterministic reconciliation failed.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteCutover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedJob || !actions.canExecuteCutover) return;
    if (confirmDestinationIdentity.trim() !== expectedDestinationId) {
      appToast.error(`Type "${expectedDestinationId}" exactly to confirm the destination database identity.`);
      return;
    }
    if (!cutoverAdminPassword) {
      appToast.error('Enter your Global Administrator password to re-authenticate cutover.');
      return;
    }
    const ok = await appConfirm({
      title: 'Authorize Controlled Database Cutover',
      message: `This will engage the durable maintenance write barrier, revalidate source and destination integrity, switch the active database provider to "${expectedDestinationId}", and invalidate all active user sessions.`,
      confirmLabel: 'Execute Controlled Cutover',
      variant: 'danger',
    });
    if (!ok) return;

    try {
      setBusyAction('cutover');
      const res = await fetchJson<{ message: string; job: EnterpriseMigrationJob }>(
        `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/cutover`,
        {
          method: 'POST',
          body: JSON.stringify({
            adminPassword: cutoverAdminPassword,
            confirmDestinationIdentity: confirmDestinationIdentity.trim(),
            notes: cutoverNotes.trim() || undefined,
            enableDestinationWritesImmediately: enableWritesImmediately,
          }),
        }
      );
      setCutoverAdminPassword('');
      setConfirmDestinationIdentity('');
      setSelectedJob(res.job);
      appToast.success(res.message);
      await loadAll();
      setActiveStage('completion_history');
    } catch (err) {
      setCutoverAdminPassword('');
      appToast.error(sanitizeErrorMessage(err, 'Controlled cutover was rejected.'));
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleEnableDestinationWrites = async () => {
    const ok = await appConfirm({
      title: 'Enable Destination Business Writes',
      message: 'Reopen full business writes on the migrated destination database? Once destination writes are enabled, automatic rollback to the prior source database will be permanently prohibited.',
      confirmLabel: 'Enable Business Writes',
      variant: 'primary',
    });
    if (!ok) return;
    try {
      setBusyAction('enable_writes');
      const res = await fetchJson<{ message: string }>(
        '/api/admin/db-migration/enterprise/cutover/enable-writes',
        { method: 'POST', body: JSON.stringify({ notes: 'Approved from Database Migration Centre' }) }
      );
      appToast.success(res.message);
      await loadAll();
    } catch (err) {
      appToast.error(sanitizeErrorMessage(err, 'Failed to enable destination business writes.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExecuteRollback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rollbackAdminPassword) {
      appToast.error('Global Administrator password re-authentication is required for rollback.');
      return;
    }
    try {
      setBusyAction('rollback');
      const res = await fetchJson<{ message: string }>('/api/admin/db-migration/enterprise/rollback', {
        method: 'POST',
        body: JSON.stringify({
          adminPassword: rollbackAdminPassword,
          notes: rollbackNotes.trim() || undefined,
          explicitPostWriteReconciliationConfirmed: actions.requiresPostWriteRollbackOverride
            ? postWriteConfirmed
            : undefined,
          confirmPotentialDataLoss: actions.requiresPostWriteRollbackOverride
            ? confirmDataLossPhrase.trim()
            : undefined,
          recoveryReason: actions.requiresPostWriteRollbackOverride
            ? rollbackNotes.trim()
            : undefined,
        }),
      });
      setRollbackAdminPassword('');
      appToast.success(res.message);
      await loadAll();
    } catch (err) {
      setRollbackAdminPassword('');
      appToast.error(sanitizeErrorMessage(err, 'Controlled rollback was blocked.'));
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleResolveRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recoveryAdminPassword || recoveryReason.trim().length < 10) {
      appToast.error('Provide Global Administrator password and a recovery reason of at least 10 characters.');
      return;
    }
    try {
      setBusyAction('resolve_recovery');
      const res = await fetchJson<{ message: string }>(
        '/api/admin/db-migration/enterprise/recovery/resolve',
        {
          method: 'POST',
          body: JSON.stringify({
            resolution: recoveryResolution,
            adminPassword: recoveryAdminPassword,
            reason: recoveryReason.trim(),
            enableDestinationWrites: recoveryEnableWrites,
          }),
        }
      );
      setRecoveryAdminPassword('');
      setRecoveryReason('');
      appToast.success(res.message);
      await loadAll();
    } catch (err) {
      setRecoveryAdminPassword('');
      appToast.error(sanitizeErrorMessage(err, 'Failed to resolve interrupted cutover recovery.'));
    } finally {
      setBusyAction(null);
    }
  };

  const filteredFindings = useMemo(() => {
    const list = selectedJob?.assessment?.findings || [];
    if (findingFilter === 'ALL') return list;
    return list.filter((f) => f.severity === findingFilter);
  }, [selectedJob, findingFilter]);

  const filteredTableCheckpoints = useMemo(() => {
    const list = selectedJob?.tableCheckpoints || [];
    if (!tableFilter.trim()) return list;
    const q = tableFilter.trim().toLowerCase();
    return list.filter((t) => t.tableName.toLowerCase().includes(q));
  }, [selectedJob, tableFilter]);

  const filteredReconcileTables = useMemo(() => {
    const list = selectedJob?.reconciliation?.tableResults || [];
    if (!tableFilter.trim()) return list;
    const q = tableFilter.trim().toLowerCase();
    return list.filter((t) => t.tableName.toLowerCase().includes(q));
  }, [selectedJob, tableFilter]);

  if (loading) {
    return (
      <div className="p-6">
        <div className="ap-surface rounded-xl border p-8 flex items-center justify-center gap-3 ap-text-muted">
          <RefreshCw className="w-5 h-5 animate-spin" />
          <span className="text-sm font-medium">Loading Enterprise Database Migration Centre…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-full">
      <InAssetPageHeader
        title="Database Migration Centre"
        description="Controlled, checkpointed, and deterministically reconciled enterprise database migration with durable cutover safeguards and Recovery Console integration."
        badge={
          status
            ? { label: `Active: ${status.activeProvider.toUpperCase()}`, tone: 'blue' }
            : undefined
        }
        actions={
          <div className="flex items-center gap-2">
            {selectedJob && (
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold border ${getJobStateBadgeClass(
                  selectedJob.state
                )}`}
              >
                Job {selectedJob.jobId.slice(0, 12)} · {selectedJob.state}
              </span>
            )}
            <button
              type="button"
              onClick={loadAll}
              disabled={busyAction !== null}
              className="ap-surface border px-3 py-1.5 rounded-lg text-xs font-medium hover:opacity-90 flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busyAction ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
      />

      <div className="p-5 space-y-5">
        {!isGlobalAdminUser && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                Global Administrator Access Required
              </h3>
              <p className="text-xs ap-text-muted mt-0.5">
                All migration configuration, execution, reconciliation, cutover, and recovery actions are restricted to Global Administrators.
              </p>
            </div>
          </div>
        )}

        {loadError && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="text-xs text-rose-700 dark:text-rose-300">{loadError}</div>
          </div>
        )}

        {/* Prominent Out-of-Band Recovery Banner whenever Cutover is in RECOVERY_REQUIRED */}
        {cutoverState?.phase === 'RECOVERY_REQUIRED' && (
          <div className="rounded-xl border-2 border-rose-500/50 bg-rose-500/10 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <ShieldAlert className="w-6 h-6 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-bold text-rose-700 dark:text-rose-300">
                  Interrupted Cutover Detected — Recovery Required
                </h3>
                <p className="text-xs ap-text-muted mt-0.5">
                  {cutoverState.error ||
                    'Business traffic is protected behind the maintenance barrier until a Global Administrator or Recovery Console operator explicitly rolls back to source or completes cutover forward.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setActiveStage('completion_history')}
              className="px-3.5 py-2 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 shrink-0"
            >
              Open Recovery Controls
            </button>
          </div>
        )}

        {/* 10-Stage Guided Workflow Stepper */}
        <div className="ap-surface rounded-xl border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
            <span className="text-xs font-semibold uppercase tracking-wider ap-text-muted">
              Enterprise Migration Workflow (10 Stages)
            </span>
            {jobs.length > 0 && (
              <div className="flex items-center gap-2">
                <label htmlFor="active-enterprise-job-select" className="text-xs ap-text-muted">
                  Active Job:
                </label>
                <select
                  id="active-enterprise-job-select"
                  value={selectedJobId || ''}
                  onChange={(e) => setSelectedJobId(e.target.value || null)}
                  className="ap-surface-subtle border rounded-lg px-2.5 py-1 text-xs font-medium focus:outline-none ap-focus-ring"
                >
                  {jobs.map((j) => (
                    <option key={j.jobId} value={j.jobId}>
                      {j.jobId} · {j.pathway} · {j.state}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-10 gap-1.5">
            {WORKFLOW_STAGES.map((st) => {
              const isCurrent = activeStage === st.id;
              return (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => setActiveStage(st.id)}
                  className={`px-2 py-2 rounded-lg text-left text-[11px] font-medium border transition-colors ${
                    isCurrent
                      ? 'ap-btn-primary border-transparent shadow-xs'
                      : 'ap-surface-subtle border-[var(--ap-border)] hover:opacity-90'
                  }`}
                >
                  <div className="truncate font-semibold">{st.shortLabel}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* ================================================================= */}
        {/* STAGE 1 — MIGRATION OVERVIEW                                      */}
        {/* ================================================================= */}
        {activeStage === 'overview' && status && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="ap-surface rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium ap-text-muted">Active Database Provider</span>
                  <Database className="w-4 h-4 ap-text-primary" />
                </div>
                <div className="text-lg font-bold mt-1 uppercase">{status.activeProvider}</div>
                <div className="text-xs ap-text-muted mt-1 truncate">
                  {status.activeHealth.databaseName} · {status.activeHealth.connected ? 'Healthy' : 'Unavailable'}
                </div>
              </div>

              <div className="ap-surface rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium ap-text-muted">Cutover & Write Barrier</span>
                  <ShieldCheck className="w-4 h-4 ap-text-primary" />
                </div>
                <div className="mt-1.5">
                  <span
                    className={`inline-flex px-2 py-0.5 rounded-md text-xs font-semibold border ${getCutoverPhaseBadgeClass(
                      cutoverState?.phase
                    )}`}
                  >
                    {cutoverState?.phase || 'IDLE'}
                  </span>
                </div>
                <div className="text-xs ap-text-muted mt-1.5">
                  {cutoverState?.maintenanceModeActive
                    ? 'Maintenance barrier active'
                    : cutoverState?.phase === 'COMPLETED'
                    ? cutoverState.destinationWritesEnabled
                      ? 'Destination writes enabled'
                      : 'Post-cutover verification hold'
                    : 'Normal operation'}
                </div>
              </div>

              <div className="ap-surface rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium ap-text-muted">Secret Vault & Key Custody</span>
                  <KeyRound className="w-4 h-4 ap-text-primary" />
                </div>
                <div className="text-lg font-bold mt-1">
                  {status.encryptionKeyStatus.vaultState || 'ACTIVE'}
                </div>
                <div className="text-xs ap-text-muted mt-1">
                  RMK v{status.encryptionKeyStatus.activeRmkVersion ?? 1} · DEK v
                  {status.encryptionKeyStatus.activeDekVersion ?? 1}
                </div>
              </div>

              <div className="ap-surface rounded-xl border p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium ap-text-muted">Source Inventory</span>
                  <HardDrive className="w-4 h-4 ap-text-primary" />
                </div>
                <div className="text-lg font-bold mt-1">
                  {status.sourceSqlite.tableCount} Tables · {status.sourceSqlite.totalRows.toLocaleString()} Rows
                </div>
                <div className="text-xs ap-text-muted mt-1">
                  {formatBytes(status.sourceSqlite.fileSizeBytes)} · {status.sourceSqlite.documents.presentOnDisk}/
                  {status.sourceSqlite.documents.total} attachments on disk
                </div>
              </div>
            </div>

            {/* Supported Migration Pathways */}
            <div className="ap-surface rounded-xl border p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <ArrowRightLeft className="w-4 h-4 ap-text-primary" />
                    Supported Migration Pathways & Verification Status
                  </h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Authentication provider configuration remains independent of database provider selection.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveStage('configure')}
                  disabled={!actions.canCreateJob}
                  className="ap-btn-primary px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                >
                  Configure New Migration
                </button>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {(status.enterprise?.supportedPathways || []).map((p) => (
                  <div key={p.pathwayId} className="ap-surface-subtle rounded-lg border p-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold">{p.label}</span>
                      <span
                        className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${
                          p.runtimeAvailability === 'AVAILABLE'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
                        }`}
                      >
                        {p.runtimeAvailability === 'AVAILABLE' ? 'Available' : 'Requires Live SQL Server (Wave 8)'}
                      </span>
                    </div>
                    <p className="text-xs ap-text-muted leading-relaxed">{p.description}</p>
                    <div className="text-[11px] font-mono ap-text-muted">
                      {p.sourceDialect.toUpperCase()} → {p.destinationDialect.toUpperCase()}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Three-Layer Architecture & Expected Exclusions */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="ap-surface rounded-xl border p-5 space-y-2.5">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <Layers className="w-4 h-4 ap-text-primary" />
                  Three-Layer Migration Safeguards
                </h3>
                <ul className="space-y-2 text-xs ap-text-muted">
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <span>
                      <strong>Database Layer:</strong> Consistent VACUUM INTO recovery snapshot, topological FK ordering,
                      exact 4dp BigInt monetary verification, and populated-destination protection.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <span>
                      <strong>Attachment Layer:</strong> SHA-256 checksum verification for both filesystem and SQL Server
                      VARBINARY(MAX) document storage modes.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <span>
                      <strong>Encrypted Config & Vault Layer:</strong> Secret Vault RMK/DEK custody preserved across
                      migrations without key regeneration; passwords and credentials never leave encrypted storage.
                    </span>
                  </li>
                </ul>
              </div>

              <div className="ap-surface rounded-xl border p-5 space-y-2.5">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <Lock className="w-4 h-4 ap-text-primary" />
                  Expected Runtime Exclusions (Security Hygiene)
                </h3>
                <p className="text-xs ap-text-muted">
                  Transient security artifacts are intentionally excluded during migration and reconciled as expected exclusions:
                </p>
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {(status.enterprise?.excludedRuntimeTables || []).map((t) => (
                    <div
                      key={t.tableName}
                      className="ap-surface-subtle rounded-lg border px-3 py-1.5 flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="font-mono font-semibold">{t.tableName}</span>
                      <span className="ap-text-muted text-[11px] text-right">{t.reason}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 2 — SOURCE & DESTINATION CONFIGURATION                      */}
        {/* ================================================================= */}
        {activeStage === 'configure' && status && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="ap-surface rounded-xl border p-5 space-y-4">
              <div>
                <h2 className="text-sm font-bold">Create Durable Enterprise Migration Job</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Configure pathway, source/destination endpoints, batching, and attachment storage mode.
                </p>
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Migration Pathway</label>
                  <select
                    value={pathway}
                    onChange={(e) => setPathway(e.target.value as MigrationPathwayId)}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  >
                    <option value="SQLITE_TO_MSSQL">SQLite → Microsoft SQL Server (Primary Enterprise Upgrade)</option>
                    <option value="SQLITE_TO_SQLITE_RELOCATE">SQLite → SQLite (Authorized Storage Relocation)</option>
                    <option value="MSSQL_TO_SQLITE">Microsoft SQL Server → SQLite (Authorized Export)</option>
                  </select>
                </div>

                <div className="ap-surface-subtle rounded-lg border p-3 text-xs space-y-1">
                  <div className="font-semibold">Source Endpoint</div>
                  <div className="ap-text-muted font-mono break-all">
                    {pathway === 'MSSQL_TO_SQLITE'
                      ? status.mssqlProfile
                        ? `MSSQL: ${status.mssqlProfile.server}:${status.mssqlProfile.port}/${status.mssqlProfile.database}`
                        : 'Configure encrypted SQL Server profile on the right first'
                      : `SQLite: ${status.sourceSqlite.path}`}
                  </div>
                </div>

                {pathway !== 'SQLITE_TO_MSSQL' && (
                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      Destination SQLite File Path (must be inside authorized storage roots)
                    </label>
                    <input
                      type="text"
                      value={targetSqlitePath}
                      onChange={(e) => setTargetSqlitePath(e.target.value)}
                      placeholder="/path/to/authorized/target.db"
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs font-mono"
                    />
                    <p className="text-[11px] ap-text-muted mt-1">
                      Authorized roots: {(status.enterprise?.authorizedSqliteRoots || []).join(', ')}
                    </p>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold mb-1">Document Storage Mode</label>
                    <select
                      value={pathway === 'SQLITE_TO_MSSQL' ? documentStorageMode : 'filesystem'}
                      disabled={pathway !== 'SQLITE_TO_MSSQL'}
                      onChange={(e) => setDocumentStorageMode(e.target.value as DocumentStorageMode)}
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs disabled:opacity-60"
                    >
                      <option value="mssql_blob">SQL Server VARBINARY(MAX) Blob</option>
                      <option value="filesystem">Managed Filesystem Storage</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Batch Size (rows per commit)</label>
                    <input
                      type="number"
                      min={50}
                      max={5000}
                      value={batchSize}
                      onChange={(e) => setBatchSize(Math.max(50, Math.min(5000, Number(e.target.value) || 500)))}
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold mb-1">
                    Target Documents Directory (optional for filesystem mode)
                  </label>
                  <input
                    type="text"
                    value={targetDocumentsDir}
                    onChange={(e) => setTargetDocumentsDir(e.target.value)}
                    placeholder="Leave blank to preserve default managed documents directory"
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs font-mono"
                  />
                </div>

                <div className="flex flex-wrap gap-4 pt-1">
                  {pathway === 'SQLITE_TO_MSSQL' && (
                    <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoCreateDatabase}
                        onChange={(e) => setAutoCreateDatabase(e.target.checked)}
                      />
                      Auto-create empty destination SQL Server database if absent
                    </label>
                  )}
                  <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isDryRunOnly}
                      onChange={(e) => setIsDryRunOnly(e.target.checked)}
                    />
                    Dry-run validation only (cutover permanently disabled)
                  </label>
                </div>

                <div className="pt-2">
                  <button
                    type="button"
                    onClick={handleCreateEnterpriseJob}
                    disabled={!actions.canCreateJob || busyAction !== null}
                    className="ap-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                  >
                    {busyAction === 'create_job' ? 'Creating Draft Job…' : 'Create Durable Migration Job (DRAFT)'}
                  </button>
                </div>
              </div>
            </div>

            {/* Encrypted SQL Server Profile Configuration */}
            <form onSubmit={handleSaveMssqlProfile} className="ap-surface rounded-xl border p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <Server className="w-4 h-4 ap-text-primary" />
                    Encrypted SQL Server Connection Profile
                  </h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Credentials are encrypted via the Secret Vault (AES-256-GCM) and never returned in API responses.
                  </p>
                </div>
                {status.mssqlProfile && (
                  <button
                    type="button"
                    onClick={handleClearMssqlProfile}
                    disabled={!isGlobalAdminUser || busyAction !== null}
                    className="text-xs text-rose-600 dark:text-rose-400 hover:underline flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Clear
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold mb-1">Server Host / FQDN</label>
                  <input
                    type="text"
                    value={server}
                    onChange={(e) => setServer(e.target.value)}
                    placeholder="sql-prod.corp.local"
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Port</label>
                  <input
                    type="number"
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value) || 1433)}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Target Database Name</label>
                  <input
                    type="text"
                    value={database}
                    onChange={(e) => setDatabase(e.target.value)}
                    placeholder="AssetPlusProd"
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Instance Name (optional)</label>
                  <input
                    type="text"
                    value={instanceName}
                    onChange={(e) => setInstanceName(e.target.value)}
                    placeholder="SQLEXPRESS"
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Authentication</label>
                  <select
                    value={authMode}
                    onChange={(e) => setAuthMode(e.target.value as MssqlAuthMode)}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  >
                    <option value="sql">SQL Authentication</option>
                    <option value="windows">Windows / NTLM</option>
                    <option value="azure_ad_token">Azure AD Token</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">Username</label>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">
                    Password {status.mssqlProfile?.hasPassword ? '(vaulted)' : ''}
                  </label>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={status.mssqlProfile?.hasPassword ? '•••••••• (saved)' : 'Enter password'}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
              </div>

              {authMode === 'windows' && (
                <div>
                  <label className="block text-xs font-semibold mb-1">Windows Domain</label>
                  <input
                    type="text"
                    value={domain}
                    onChange={(e) => setDomain(e.target.value)}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                  />
                </div>
              )}

              <div className="flex flex-wrap gap-4">
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                  <input type="checkbox" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} />
                  Encrypt TLS Connection (Recommended)
                </label>
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trustServerCertificate}
                    onChange={(e) => setTrustServerCertificate(e.target.checked)}
                  />
                  Trust Self-Signed Server Certificate
                </label>
              </div>

              <div className="flex flex-wrap gap-2 pt-2">
                <button
                  type="submit"
                  disabled={!isGlobalAdminUser || busyAction !== null}
                  className="ap-btn-primary px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                >
                  {busyAction === 'save_profile' ? 'Saving…' : 'Save Encrypted Profile'}
                </button>
                <button
                  type="button"
                  onClick={handleTestMssqlConnection}
                  disabled={!isGlobalAdminUser || busyAction !== null}
                  className="ap-surface-subtle border px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                >
                  {busyAction === 'test_conn' ? 'Testing…' : 'Test Connection'}
                </button>
              </div>

              {testResult && (
                <div
                  className={`rounded-lg border p-3 text-xs ${
                    testResult.success
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                      : 'bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300'
                  }`}
                >
                  {testResult.success
                    ? `Connected (${testResult.latencyMs} ms) · ${testResult.serverVersion || 'SQL Server'} · DB exists: ${testResult.databaseExists ? 'Yes' : 'No'}`
                    : sanitizeErrorMessage(testResult.error, 'Connection test failed.')}
                </div>
              )}
            </form>
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 3 — CONNECTION & COMPATIBILITY ASSESSMENT                   */}
        {/* ================================================================= */}
        {activeStage === 'connection_compat' && (
          <div className="space-y-4">
            <div className="ap-surface rounded-xl border p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold">Connection & Compatibility Verification</h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Validate schema version, destination emptiness, source integrity, attachments, and Secret Vault readiness before staging.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => handleAssessJob(false)}
                    disabled={!actions.canAssess || busyAction !== null}
                    className="ap-btn-primary px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                  >
                    {busyAction === 'assess' ? 'Assessing…' : 'Run Compatibility Assessment'}
                  </button>
                  {selectedJob?.destination.dialect === 'mssql' && (
                    <button
                      type="button"
                      onClick={() => handleAssessJob(true)}
                      disabled={!actions.canAssess || busyAction !== null}
                      className="ap-surface-subtle border px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                    >
                      Assess + Test Live SQL Server
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleLoadDdlPreview}
                    disabled={!isGlobalAdminUser || busyAction !== null}
                    className="ap-surface-subtle border px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    Preview T-SQL DDL
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadAuthenticatedFile(
                        `/api/admin/db-migration/ddl-preview?download=true&documentStorageMode=${encodeURIComponent(
                          documentStorageMode
                        )}&database=${encodeURIComponent(database || 'AssetPlusProd')}`,
                        `assetplus_mssql_schema_${database || 'AssetPlusProd'}.sql`
                      )
                    }
                    disabled={!isGlobalAdminUser}
                    className="ap-surface-subtle border px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download .sql
                  </button>
                </div>
              </div>

              {!selectedJob && (
                <div className="ap-surface-subtle rounded-lg border p-4 text-xs ap-text-muted">
                  Create a draft migration job in Stage 2 first to run job-scoped compatibility checks.
                </div>
              )}

              {ddlPreview && (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold">Generated Target T-SQL Blueprint</div>
                  <pre className="ap-surface-subtle border rounded-lg p-3 text-[11px] font-mono overflow-x-auto max-h-72">
                    {ddlPreview}
                  </pre>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 4 — PRE-MIGRATION ASSESSMENT                                */}
        {/* ================================================================= */}
        {activeStage === 'assessment' && (
          <div className="space-y-4">
            {!selectedJob?.assessment ? (
              <div className="ap-surface rounded-xl border p-6 text-center space-y-3">
                <ClipboardCheck className="w-8 h-8 ap-text-muted mx-auto" />
                <div className="text-sm font-semibold">No Pre-migration Assessment Recorded Yet</div>
                <p className="text-xs ap-text-muted">
                  Run the Wave 5B compatibility assessment on the selected job to inspect source integrity,
                  destination safety, vault custody, and attachment consistency.
                </p>
                <button
                  type="button"
                  onClick={() => handleAssessJob(false)}
                  disabled={!actions.canAssess || busyAction !== null}
                  className="ap-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                >
                  Run Pre-migration Assessment
                </button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                  <div className="ap-surface rounded-xl border p-4">
                    <div className="text-xs ap-text-muted">Overall Readiness</div>
                    <div className="text-base font-bold mt-1">{selectedJob.assessment.overallStatus}</div>
                    <div className="text-[11px] ap-text-muted mt-1">
                      Assessed {formatDateTimeShort(selectedJob.assessment.assessedAt)}
                    </div>
                  </div>
                  <div className="ap-surface rounded-xl border p-4">
                    <div className="text-xs ap-text-muted">Source Integrity</div>
                    <div className="text-base font-bold mt-1">
                      {selectedJob.assessment.source.integrityOk ? 'OK' : 'FAILED'} ·{' '}
                      {selectedJob.assessment.source.fkViolationsCount} FK Errors
                    </div>
                    <div className="text-[11px] ap-text-muted mt-1">
                      Schema {selectedJob.assessment.source.schemaVersion || 'baseline'} ({selectedJob.assessment.source.appliedMigrationsCount} migrations)
                    </div>
                  </div>
                  <div className="ap-surface rounded-xl border p-4">
                    <div className="text-xs ap-text-muted">Destination Safety</div>
                    <div className="text-base font-bold mt-1">
                      {selectedJob.assessment.destination.safetyChecksPassed ? 'SAFE' : 'BLOCKED'}
                    </div>
                    <div className="text-[11px] ap-text-muted mt-1 truncate">
                      {selectedJob.assessment.destination.safetyBlocks[0] || 'No overwrite/overlap hazards'}
                    </div>
                  </div>
                  <div className="ap-surface rounded-xl border p-4">
                    <div className="text-xs ap-text-muted">Secret Vault & Attachments</div>
                    <div className="text-base font-bold mt-1">
                      Vault {selectedJob.assessment.vaultReadiness.healthy ? 'Healthy' : 'Blocked'}
                    </div>
                    <div className="text-[11px] ap-text-muted mt-1">
                      {selectedJob.assessment.attachments.presentOnDisk}/{selectedJob.assessment.attachments.totalRecords} files ·{' '}
                      {selectedJob.assessment.attachments.missingOnDisk} missing
                    </div>
                  </div>
                </div>

                <div className="ap-surface rounded-xl border p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold">
                      Assessment Findings ({selectedJob.assessment.findings.length})
                    </h3>
                    <div className="flex items-center gap-1.5">
                      {(['ALL', 'BLOCKING', 'WARNING', 'AUTO_TRANSLATED'] as const).map((sev) => (
                        <button
                          key={sev}
                          type="button"
                          onClick={() => setFindingFilter(sev)}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border ${
                            findingFilter === sev
                              ? 'ap-btn-primary border-transparent'
                              : 'ap-surface-subtle border-[var(--ap-border)]'
                          }`}
                        >
                          {sev}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2 max-h-80 overflow-y-auto">
                    {filteredFindings.length === 0 ? (
                      <div className="text-xs ap-text-muted py-4 text-center">No findings match this filter.</div>
                    ) : (
                      filteredFindings.map((f) => (
                        <div key={f.id} className="ap-surface-subtle rounded-lg border p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold">
                              [{f.severity}] {f.objectName} — {f.summary}
                            </span>
                            <span className="text-[10px] font-mono ap-text-muted">{f.category}</span>
                          </div>
                          <p className="ap-text-muted">{f.detail}</p>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2 pt-2">
                    <button
                      type="button"
                      onClick={handleRunDryRun}
                      disabled={!actions.canRunDryRun || busyAction !== null}
                      className="ap-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                    >
                      Proceed to Stage 5: Isolated Dry Run
                    </button>
                    <button
                      type="button"
                      onClick={handleCreateCheckpoint}
                      disabled={!actions.canCreateCheckpoint || busyAction !== null}
                      className="ap-surface-subtle border px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                    >
                      Create Recovery Checkpoint (Stage 6)
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 5 — ISOLATED DRY RUN                                        */}
        {/* ================================================================= */}
        {activeStage === 'dry_run' && (
          <div className="ap-surface rounded-xl border p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold">Isolated Staging Dry-Run Execution</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Validates schema compatibility, row transformations, and financial precision in isolated staging without modifying the active operational database.
                </p>
              </div>
              <button
                type="button"
                onClick={handleRunDryRun}
                disabled={!actions.canRunDryRun || busyAction !== null}
                className="ap-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
              >
                {busyAction === 'dry_run' ? 'Running Dry Run…' : 'Execute Isolated Dry Run'}
              </button>
            </div>

            {selectedJob?.dryRunSummary ? (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div className="ap-surface-subtle rounded-lg border p-3">
                    <div className="text-[11px] ap-text-muted">Dry-Run Outcome</div>
                    <div className="text-sm font-bold mt-0.5">
                      {selectedJob.dryRunSummary.passed ? 'PASSED' : 'FAILED'}
                    </div>
                  </div>
                  <div className="ap-surface-subtle rounded-lg border p-3">
                    <div className="text-[11px] ap-text-muted">Tables Simulated</div>
                    <div className="text-sm font-bold mt-0.5">{selectedJob.dryRunSummary.tablesSimulated}</div>
                  </div>
                  <div className="ap-surface-subtle rounded-lg border p-3">
                    <div className="text-[11px] ap-text-muted">Rows Validated</div>
                    <div className="text-sm font-bold mt-0.5">
                      {selectedJob.dryRunSummary.rowsValidated.toLocaleString()}
                    </div>
                  </div>
                  <div className="ap-surface-subtle rounded-lg border p-3">
                    <div className="text-[11px] ap-text-muted">Active DB Protection</div>
                    <div className="text-sm font-bold mt-0.5 text-emerald-600 dark:text-emerald-400">
                      Untouched (Verified)
                    </div>
                  </div>
                </div>
                <ul className="space-y-1 text-xs ap-text-muted list-disc pl-5">
                  {selectedJob.dryRunSummary.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="ap-surface-subtle rounded-lg border p-4 text-xs ap-text-muted">
                Dry run becomes available once a migration job passes Stage 4 assessment and enters READY state.
              </div>
            )}
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 6 — RECOVERY CHECKPOINT                                     */}
        {/* ================================================================= */}
        {activeStage === 'checkpoint' && (
          <div className="ap-surface rounded-xl border p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold">Verified Consistent Recovery Checkpoint</h2>
                <p className="text-xs ap-text-muted mt-0.5">
                  Captures a consistent point-in-time snapshot (VACUUM INTO + SHA-256 + integrity & foreign-key checks) before any destination write occurs.
                </p>
              </div>
              <button
                type="button"
                onClick={handleCreateCheckpoint}
                disabled={!actions.canCreateCheckpoint || busyAction !== null}
                className="ap-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
              >
                {busyAction === 'checkpoint' ? 'Creating Checkpoint…' : 'Create Recovery Checkpoint'}
              </button>
            </div>

            {selectedJob?.recoveryCheckpoint ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="ap-surface-subtle rounded-lg border p-3.5 space-y-1.5">
                  <div className="font-semibold">Checkpoint Metadata</div>
                  <div>ID: <span className="font-mono">{selectedJob.recoveryCheckpoint.checkpointId}</span></div>
                  <div>Created: {formatDateTimeShort(selectedJob.recoveryCheckpoint.createdAt)} by {selectedJob.recoveryCheckpoint.createdBy}</div>
                  <div>Size: {formatBytes(selectedJob.recoveryCheckpoint.snapshotSizeBytes)} · Documents: {selectedJob.recoveryCheckpoint.documentsSnapshotCount}</div>
                </div>
                <div className="ap-surface-subtle rounded-lg border p-3.5 space-y-1.5">
                  <div className="font-semibold">Cryptographic & Integrity Verification</div>
                  <div className="font-mono text-[11px] break-all">
                    SHA-256: {selectedJob.recoveryCheckpoint.snapshotSha256}
                  </div>
                  <div>
                    Integrity: {selectedJob.recoveryCheckpoint.verifiedIntegrityOk ? 'PASS' : 'FAIL'} · FK Violations:{' '}
                    {selectedJob.recoveryCheckpoint.verifiedFkViolations}
                  </div>
                  <div className="ap-text-muted truncate">{selectedJob.recoveryCheckpoint.vaultKeyVersionSummary}</div>
                </div>
              </div>
            ) : (
              <div className="ap-surface-subtle rounded-lg border p-4 text-xs ap-text-muted">
                No recovery checkpoint created for this job yet. Complete Stage 4 assessment first (non-dry-run jobs).
              </div>
            )}
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 7 — MIGRATION EXECUTION & PROGRESS                          */}
        {/* ================================================================= */}
        {activeStage === 'execution' && (
          <div className="space-y-4">
            <div className="ap-surface rounded-xl border p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold">Checkpointed Batched Transfer & Progress</h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Per-table checkpoints advance strictly after destination transaction commit. Restart-safe resume prevents duplicate records.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleExecuteTransfer}
                    disabled={!actions.canExecuteTransfer || busyAction !== null}
                    className="ap-btn-primary px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Play className="w-3.5 h-3.5" />
                    {busyAction === 'execute' ? 'Executing…' : 'Execute Migration'}
                  </button>
                  <button
                    type="button"
                    onClick={handleResumeTransfer}
                    disabled={!actions.canResumeTransfer || busyAction !== null}
                    className="ap-surface-subtle border px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Resume Safely
                  </button>
                  <button
                    type="button"
                    onClick={handleCancelJob}
                    disabled={!actions.canCancelJob || busyAction !== null}
                    className="border border-rose-500/40 text-rose-600 dark:text-rose-400 px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Cancel
                  </button>
                </div>
              </div>

              {selectedJob && (
                <>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold">
                        State: {selectedJob.state} · {selectedJob.completedPersistentTables}/
                        {selectedJob.totalPersistentTables} tables ·{' '}
                        {selectedJob.transferredRows.toLocaleString()}/
                        {selectedJob.totalPersistentRows.toLocaleString()} rows
                      </span>
                      <span className="font-mono font-semibold">{progressPercent}%</span>
                    </div>
                    <div className="w-full h-2.5 rounded-full ap-surface-subtle overflow-hidden border">
                      <div
                        className="h-full transition-all duration-300"
                        style={{ width: `${progressPercent}%`, backgroundColor: 'var(--ap-primary)' }}
                      />
                    </div>
                    {selectedJob.error && (
                      <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300 mt-2">
                        {sanitizeErrorMessage(selectedJob.error, 'Execution error recorded.')}
                      </div>
                    )}
                  </div>

                  {/* Per-table checkpoint grid */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider ap-text-muted">
                        Per-Table Checkpoints ({selectedJob.tableCheckpoints.length})
                      </h3>
                      <input
                        type="text"
                        value={tableFilter}
                        onChange={(e) => setTableFilter(e.target.value)}
                        placeholder="Filter tables…"
                        className="ap-surface-subtle border rounded-lg px-2.5 py-1 text-xs"
                      />
                    </div>
                    <div className="overflow-x-auto max-h-72 border rounded-lg">
                      <table className="w-full text-xs">
                        <thead className="ap-surface-subtle border-b text-left">
                          <tr>
                            <th className="px-3 py-2 font-semibold">Table</th>
                            <th className="px-3 py-2 font-semibold">Policy</th>
                            <th className="px-3 py-2 font-semibold">Rows</th>
                            <th className="px-3 py-2 font-semibold">Batches</th>
                            <th className="px-3 py-2 font-semibold">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--ap-border)]">
                          {filteredTableCheckpoints.map((t) => (
                            <tr key={t.tableName}>
                              <td className="px-3 py-2 font-mono">{t.tableName}</td>
                              <td className="px-3 py-2 ap-text-muted">{t.treatment}</td>
                              <td className="px-3 py-2 font-mono">
                                {t.rowsTransferred.toLocaleString()} / {t.totalRows.toLocaleString()}
                              </td>
                              <td className="px-3 py-2 font-mono">{t.batchesCompleted}</td>
                              <td className="px-3 py-2">
                                <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${getJobStateBadgeClass(t.status)}`}>
                                  {t.status}
                                </span>
                              </td>
                            </tr>
                          ))}
                          {filteredTableCheckpoints.length === 0 && (
                            <tr>
                              <td colSpan={5} className="px-3 py-4 text-center ap-text-muted">
                                No table checkpoints recorded yet.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 8 — RECONCILIATION REVIEW                                   */}
        {/* ================================================================= */}
        {activeStage === 'reconciliation' && (
          <div className="space-y-4">
            <div className="ap-surface rounded-xl border p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <FileCheck2 className="w-4 h-4 ap-text-primary" />
                    Deterministic Source-vs-Destination Reconciliation
                  </h2>
                  <p className="text-xs ap-text-muted mt-0.5">
                    Verifies canonical row digests, PK/FK integrity, exact 4dp monetary sums, GL balance, RBAC/identity preservation, and SHA-256 attachments.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleReconcile}
                    disabled={!actions.canReconcile || busyAction !== null}
                    className="ap-btn-primary px-3.5 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                  >
                    {busyAction === 'reconcile' ? 'Reconciling…' : 'Run Reconciliation'}
                  </button>
                  {selectedJob && actions.canDownloadReport && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          downloadAuthenticatedFile(
                            `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/report?format=json`,
                            `assetplus_migration_${selectedJob.jobId}.json`
                          )
                        }
                        className="ap-surface-subtle border px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1"
                      >
                        <Download className="w-3.5 h-3.5" /> JSON
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          downloadAuthenticatedFile(
                            `/api/admin/db-migration/enterprise/jobs/${selectedJob.jobId}/report?format=csv`,
                            `assetplus_migration_${selectedJob.jobId}.csv`
                          )
                        }
                        className="ap-surface-subtle border px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1"
                      >
                        <Download className="w-3.5 h-3.5" /> CSV
                      </button>
                    </>
                  )}
                </div>
              </div>

              {selectedJob?.reconciliation ? (
                <div className="space-y-4">
                  {/* Top Summary */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="ap-surface-subtle rounded-lg border p-3">
                      <div className="text-[11px] ap-text-muted">Reconciliation Verdict</div>
                      <div
                        className={`text-sm font-bold mt-0.5 ${
                          selectedJob.reconciliation.passed
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {selectedJob.reconciliation.passed ? 'PASSED (ZERO DISCREPANCIES)' : 'FAILED'}
                      </div>
                    </div>
                    <div className="ap-surface-subtle rounded-lg border p-3">
                      <div className="text-[11px] ap-text-muted">Persistent Rows</div>
                      <div className="text-sm font-bold mt-0.5 font-mono">
                        {selectedJob.reconciliation.summary.totalPersistentTargetRows.toLocaleString()} /{' '}
                        {selectedJob.reconciliation.summary.totalPersistentSourceRows.toLocaleString()}
                      </div>
                    </div>
                    <div className="ap-surface-subtle rounded-lg border p-3">
                      <div className="text-[11px] ap-text-muted">GL Debits vs Credits</div>
                      <div className="text-sm font-bold mt-0.5">
                        {selectedJob.reconciliation.financialIntegrity.glDebitCreditBalancedOnTarget
                          ? 'Balanced'
                          : 'Imbalanced'}
                      </div>
                      <div className="text-[11px] font-mono ap-text-muted">
                        D {selectedJob.reconciliation.financialIntegrity.targetGlDebitFormatted} · C{' '}
                        {selectedJob.reconciliation.financialIntegrity.targetGlCreditFormatted}
                      </div>
                    </div>
                    <div className="ap-surface-subtle rounded-lg border p-3">
                      <div className="text-[11px] ap-text-muted">Attachments (SHA-256)</div>
                      <div className="text-sm font-bold mt-0.5">
                        {selectedJob.reconciliation.documentIntegrity.documentsVerified}/
                        {selectedJob.reconciliation.documentIntegrity.documentsChecked} Verified
                      </div>
                      <div className="text-[11px] ap-text-muted">
                        Missing: {selectedJob.reconciliation.documentIntegrity.documentsMissingPhysical} · Mismatched:{' '}
                        {selectedJob.reconciliation.documentIntegrity.documentsMismatched}
                      </div>
                    </div>
                  </div>

                  {/* Financial & Security Cards */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div className="ap-surface-subtle rounded-lg border p-4 space-y-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider">Exact Financial Comparisons (4dp)</h3>
                      <div className="space-y-1.5 text-xs">
                        {selectedJob.reconciliation.financialIntegrity.monetaryComparisons.map((m) => (
                          <div key={`${m.tableName}-${m.metric}`} className="flex items-center justify-between gap-2">
                            <span>{m.metric}</span>
                            <span
                              className={`font-mono font-semibold ${
                                m.matched
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-rose-600 dark:text-rose-400'
                              }`}
                            >
                              {m.sourceFormatted} ↔ {m.targetFormatted}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="ap-surface-subtle rounded-lg border p-4 space-y-2">
                      <h3 className="text-xs font-bold uppercase tracking-wider">Security, RBAC & Identity Preservation</h3>
                      <div className="grid grid-cols-2 gap-2 text-xs">
                        <div>
                          Users: {selectedJob.reconciliation.securityAndIdentityIntegrity.targetUsers}/
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.sourceUsers}
                        </div>
                        <div>
                          Password Hashes:{' '}
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.passwordHashesPreserved
                            ? 'Preserved'
                            : 'Mismatch'}
                        </div>
                        <div>
                          RBAC Assignments:{' '}
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.rbacAssignmentsMatch
                            ? 'Matched'
                            : 'Mismatch'}
                        </div>
                        <div>
                          External Identities:{' '}
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.targetExternalIdentities}/
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.sourceExternalIdentities}
                        </div>
                        <div>
                          Sessions Excluded:{' '}
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.activeSessionsExcludedOnTarget
                            ? 'Yes (0 on target)'
                            : 'No'}
                        </div>
                        <div>
                          OIDC Tx Excluded:{' '}
                          {selectedJob.reconciliation.securityAndIdentityIntegrity.transientOidcExcludedOnTarget
                            ? 'Yes (0 on target)'
                            : 'No'}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Unexpected Discrepancies vs Expected Exclusions */}
                  {selectedJob.reconciliation.unexpectedDiscrepancies.length > 0 && (
                    <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 space-y-1">
                      <div className="text-xs font-bold text-rose-700 dark:text-rose-300">
                        Unexpected Discrepancies ({selectedJob.reconciliation.unexpectedDiscrepancies.length})
                      </div>
                      <ul className="list-disc pl-5 text-xs text-rose-700 dark:text-rose-300">
                        {selectedJob.reconciliation.unexpectedDiscrepancies.map((d, i) => (
                          <li key={i}>{d}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Per-table Reconciliation Breakdown */}
                  <div className="overflow-x-auto max-h-72 border rounded-lg">
                    <table className="w-full text-xs">
                      <thead className="ap-surface-subtle border-b text-left">
                        <tr>
                          <th className="px-3 py-2 font-semibold">Table</th>
                          <th className="px-3 py-2 font-semibold">Source Rows</th>
                          <th className="px-3 py-2 font-semibold">Target Rows</th>
                          <th className="px-3 py-2 font-semibold">Canonical Digest</th>
                          <th className="px-3 py-2 font-semibold">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--ap-border)]">
                        {filteredReconcileTables.map((t) => (
                          <tr key={t.tableName}>
                            <td className="px-3 py-2 font-mono">{t.tableName}</td>
                            <td className="px-3 py-2 font-mono">{t.sourceRowCount.toLocaleString()}</td>
                            <td className="px-3 py-2 font-mono">{t.targetRowCount.toLocaleString()}</td>
                            <td className="px-3 py-2">
                              {t.treatment === 'MIGRATE_DATA'
                                ? t.digestMatch
                                  ? 'Matched'
                                  : 'Mismatch'
                                : 'Excluded by Policy'}
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${
                                  t.passed
                                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                                    : 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30'
                                }`}
                              >
                                {t.passed ? 'PASS' : 'FAIL'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="ap-surface-subtle rounded-lg border p-4 text-xs ap-text-muted">
                  Reconciliation results appear automatically after Stage 7 transfer finishes, or can be triggered manually once transfer completes.
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 9 — EXPLICIT CUTOVER APPROVAL                               */}
        {/* ================================================================= */}
        {activeStage === 'cutover' && (
          <div className="ap-surface rounded-xl border p-5 space-y-4">
            <div>
              <h2 className="text-sm font-bold flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 ap-text-primary" />
                Controlled Cutover Approval (Global Administrator Re-Authentication)
              </h2>
              <p className="text-xs ap-text-muted mt-0.5">
                Cutover establishes a durable maintenance write barrier, revalidates source fingerprints and destination integrity, switches the active database provider, and invalidates all active sessions.
              </p>
            </div>

            {actions.cutoverBlockedReason && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <strong>Cutover Locked:</strong> {actions.cutoverBlockedReason}
                </div>
              </div>
            )}

            <form onSubmit={handleExecuteCutover} className="space-y-3 max-w-2xl">
              <div className="ap-surface-subtle rounded-lg border p-3.5 text-xs space-y-1">
                <div><strong>Selected Job:</strong> {selectedJob ? `${selectedJob.jobId} (${selectedJob.state})` : 'None'}</div>
                <div><strong>Pathway:</strong> {selectedJob?.pathway || '—'}</div>
                <div><strong>Expected Destination Identity:</strong> <span className="font-mono font-semibold">{expectedDestinationId || '—'}</span></div>
                <div><strong>Checkpoint SHA-256:</strong> <span className="font-mono text-[11px]">{selectedJob?.recoveryCheckpoint?.snapshotSha256?.slice(0, 24) || '—'}…</span></div>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">
                  Confirm Destination Database Identity (type <span className="font-mono">{expectedDestinationId || 'target'}</span>)
                </label>
                <input
                  type="text"
                  value={confirmDestinationIdentity}
                  onChange={(e) => setConfirmDestinationIdentity(e.target.value)}
                  disabled={!actions.canExecuteCutover}
                  placeholder={expectedDestinationId || 'Destination identity'}
                  className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs font-mono disabled:opacity-50"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">
                  Global Administrator Password (Re-authentication Required)
                </label>
                <input
                  type="password"
                  value={cutoverAdminPassword}
                  onChange={(e) => setCutoverAdminPassword(e.target.value)}
                  disabled={!actions.canExecuteCutover}
                  placeholder="Enter your current Global Administrator password"
                  className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs disabled:opacity-50"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Cutover Change Ticket / Notes (optional)</label>
                <input
                  type="text"
                  value={cutoverNotes}
                  onChange={(e) => setCutoverNotes(e.target.value)}
                  disabled={!actions.canExecuteCutover}
                  placeholder="CHG-2026-0042 — Planned weekend cutover window"
                  className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs disabled:opacity-50"
                />
              </div>

              <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableWritesImmediately}
                  disabled={!actions.canExecuteCutover}
                  onChange={(e) => setEnableWritesImmediately(e.target.checked)}
                />
                Enable destination business writes immediately after verification (leave unchecked for safe post-cutover verification hold where rollback remains available)
              </label>

              <div className="pt-2">
                <button
                  type="submit"
                  disabled={!actions.canExecuteCutover || busyAction !== null}
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  {busyAction === 'cutover' ? 'Executing Controlled Cutover…' : 'Authorize & Execute Controlled Cutover'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ================================================================= */}
        {/* STAGE 10 — COMPLETION, RECOVERY & MIGRATION HISTORY               */}
        {/* ================================================================= */}
        {activeStage === 'completion_history' && (
          <div className="space-y-5">
            {/* Post-Cutover Business Writes & Controlled Rollback Panel */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="ap-surface rounded-xl border p-5 space-y-3">
                <h2 className="text-sm font-bold flex items-center gap-2">
                  <Unlock className="w-4 h-4 ap-text-primary" />
                  Post-Cutover Traffic & Write Enablement
                </h2>
                <div className="ap-surface-subtle rounded-lg border p-3 text-xs space-y-1">
                  <div>
                    <strong>Cutover Phase:</strong>{' '}
                    <span className={`px-2 py-0.5 rounded border font-semibold ${getCutoverPhaseBadgeClass(cutoverState?.phase)}`}>
                      {cutoverState?.phase || 'IDLE'}
                    </span>
                  </div>
                  <div><strong>Active Provider:</strong> {status?.activeProvider.toUpperCase()}</div>
                  <div>
                    <strong>Destination Business Writes:</strong>{' '}
                    {cutoverState?.destinationWritesEnabled
                      ? `Enabled (${formatDateTimeShort(cutoverState.destinationWritesEnabledAt)})`
                      : cutoverState?.phase === 'COMPLETED'
                      ? 'Held for Verification (Safe Rollback Permitted)'
                      : 'Not Applicable'}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleEnableDestinationWrites}
                  disabled={!actions.canEnableDestinationWrites || busyAction !== null}
                  className="ap-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                >
                  {busyAction === 'enable_writes' ? 'Enabling…' : 'Enable Destination Business Writes'}
                </button>

                {actions.requiresPostWriteRollbackOverride && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
                    Destination business writes are enabled or detected. Automatic rollback is permanently prohibited to prevent silent data loss.
                  </div>
                )}
              </div>

              {/* Controlled Rollback Form */}
              <form onSubmit={handleExecuteRollback} className="ap-surface rounded-xl border p-5 space-y-3">
                <h2 className="text-sm font-bold flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 ap-text-primary" />
                  {actions.requiresPostWriteRollbackOverride
                    ? 'Post-Write Authorized Recovery Rollback'
                    : 'Safe Pre-Write Rollback to Original Source'}
                </h2>
                <p className="text-xs ap-text-muted">
                  {actions.requiresPostWriteRollbackOverride
                    ? 'Automatic rollback is blocked. Requires explicit post-cutover reconciliation acknowledgement, reason, and Global Admin re-authentication.'
                    : 'Returns cleanly to the untouched original source database before destination business writes are enabled.'}
                </p>

                <div>
                  <label className="block text-xs font-semibold mb-1">Global Administrator Password</label>
                  <input
                    type="password"
                    value={rollbackAdminPassword}
                    onChange={(e) => setRollbackAdminPassword(e.target.value)}
                    disabled={cutoverState?.phase !== 'COMPLETED' || !isGlobalAdminUser}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs disabled:opacity-50"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold mb-1">
                    {actions.requiresPostWriteRollbackOverride ? 'Operational Recovery Reason (min 15 chars)' : 'Rollback Notes'}
                  </label>
                  <input
                    type="text"
                    value={rollbackNotes}
                    onChange={(e) => setRollbackNotes(e.target.value)}
                    disabled={cutoverState?.phase !== 'COMPLETED' || !isGlobalAdminUser}
                    className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs disabled:opacity-50"
                  />
                </div>

                {actions.requiresPostWriteRollbackOverride && (
                  <div className="space-y-2 border-t pt-2">
                    <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={postWriteConfirmed}
                        onChange={(e) => setPostWriteConfirmed(e.target.checked)}
                      />
                      I confirm post-cutover destination transactions have been reconciled/backed up
                    </label>
                    <input
                      type="text"
                      value={confirmDataLossPhrase}
                      onChange={(e) => setConfirmDataLossPhrase(e.target.value)}
                      placeholder="Type ACKNOWLEDGE_POST_CUTOVER_ROLLBACK"
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs font-mono"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={cutoverState?.phase !== 'COMPLETED' || !isGlobalAdminUser || busyAction !== null}
                  className="px-4 py-2 rounded-lg text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {busyAction === 'rollback' ? 'Rolling Back…' : 'Execute Controlled Rollback'}
                </button>
              </form>
            </div>

            {/* Interrupted Cutover Recovery Resolution Panel */}
            {actions.canResolveRecovery && (
              <form onSubmit={handleResolveRecovery} className="ap-surface rounded-xl border-2 border-rose-500/40 p-5 space-y-3">
                <h2 className="text-sm font-bold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4" />
                  Resolve Interrupted Cutover (RECOVERY_REQUIRED)
                </h2>
                <p className="text-xs ap-text-muted">
                  Choose whether to roll back cleanly to the preserved source database or verify and complete cutover forward to the destination.
                </p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-semibold mb-1">Recovery Resolution</label>
                    <select
                      value={recoveryResolution}
                      onChange={(e) =>
                        setRecoveryResolution(e.target.value as 'ROLLBACK_TO_SOURCE' | 'COMPLETE_TO_DESTINATION')
                      }
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                    >
                      <option value="ROLLBACK_TO_SOURCE">Roll Back to Original Source (Safest)</option>
                      <option value="COMPLETE_TO_DESTINATION">Verify & Complete Forward to Destination</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Global Administrator Password</label>
                    <input
                      type="password"
                      value={recoveryAdminPassword}
                      onChange={(e) => setRecoveryAdminPassword(e.target.value)}
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Operational Reason (min 10 chars)</label>
                    <input
                      type="text"
                      value={recoveryReason}
                      onChange={(e) => setRecoveryReason(e.target.value)}
                      placeholder="Verified integrity after power interruption"
                      className="w-full ap-surface-subtle border rounded-lg px-3 py-2 text-xs"
                    />
                  </div>
                </div>
                {recoveryResolution === 'COMPLETE_TO_DESTINATION' && (
                  <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={recoveryEnableWrites}
                      onChange={(e) => setRecoveryEnableWrites(e.target.checked)}
                    />
                    Enable destination business writes upon recovery completion
                  </label>
                )}
                <div>
                  <button
                    type="submit"
                    disabled={busyAction !== null}
                    className="px-4 py-2 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    {busyAction === 'resolve_recovery' ? 'Resolving…' : 'Execute Recovery Resolution'}
                  </button>
                </div>
              </form>
            )}

            {/* Durable Job History & Out-of-Band Audit Log */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="ap-surface rounded-xl border p-5 space-y-3">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <History className="w-4 h-4 ap-text-primary" />
                  Durable Migration Job History ({jobs.length})
                </h3>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {jobs.map((j) => (
                    <button
                      key={j.jobId}
                      type="button"
                      onClick={() => {
                        setSelectedJobId(j.jobId);
                        setSelectedJob(j);
                      }}
                      className={`w-full text-left rounded-lg border p-3 text-xs transition-colors ${
                        selectedJob?.jobId === j.jobId
                          ? 'ap-badge-primary'
                          : 'ap-surface-subtle border-[var(--ap-border)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold">{j.jobId}</span>
                        <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${getJobStateBadgeClass(j.state)}`}>
                          {j.state}
                        </span>
                      </div>
                      <div className="ap-text-muted mt-1">
                        {j.pathway} · {formatDateTimeShort(j.createdAt)} · Initiated by {j.initiatedBy}
                      </div>
                    </button>
                  ))}
                  {jobs.length === 0 && (
                    <div className="text-xs ap-text-muted text-center py-6">No enterprise migration jobs yet.</div>
                  )}
                </div>
              </div>

              <div className="ap-surface rounded-xl border p-5 space-y-3">
                <h3 className="text-sm font-bold flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 ap-text-primary" />
                  Out-of-Band Migration Audit Trail ({auditEvents.length})
                </h3>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {auditEvents.map((ev) => (
                    <div key={ev.eventId} className="ap-surface-subtle rounded-lg border p-2.5 text-xs space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">{ev.action}</span>
                        <span className="text-[10px] font-mono ap-text-muted">{ev.outcome}</span>
                      </div>
                      <div className="text-[11px] ap-text-muted">
                        {formatDateTimeShort(ev.timestamp)} · {ev.actorUsername || 'system'}
                        {ev.fromState && ev.toState ? ` · ${ev.fromState} → ${ev.toState}` : ''}
                      </div>
                    </div>
                  ))}
                  {auditEvents.length === 0 && (
                    <div className="text-xs ap-text-muted text-center py-6">No migration audit events recorded yet.</div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
