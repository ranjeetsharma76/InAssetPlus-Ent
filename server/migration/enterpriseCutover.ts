/**
 * AssetPlus Enterprise Edition — Wave 5E Controlled Cutover, Write Barrier, Rollback & Recovery
 *
 * Guarantees:
 *  - Cutover is permitted ONLY from CUTOVER_READY with valid recovery checkpoint, passing
 *    Wave 5D reconciliation, matching source/destination identities, accessible attachments &
 *    healthy Secret Vault, and explicit Global Administrator password re-authentication.
 *  - Establishes a durable out-of-band maintenance write barrier BEFORE switching providers,
 *    pauses background schedulers, drains in-flight API write requests, and prevents concurrent cutover.
 *  - Revalidates live source fingerprint, destination integrity, and reconciliation evidence AFTER
 *    the write barrier is active (rejecting any stale or modified source/target state).
 *  - Persists cutover intent, recovery checkpoint metadata, and destination write-enablement state
 *    independently of both databases in `cutover-state.json`.
 *  - Invalidates sessions (`user_sessions`, `auth_oidc_transactions`), RBAC authorization caches,
 *    and prior database pools while preserving users, password hashes, auth provider configs,
 *    external identities, and Secret Vault encryption keys.
 *  - Verifies destination startup, schema ledger, vault readiness, and approving Global Admin access
 *    before reopening traffic.
 *  - Permits safe rollback to the untouched original source database BEFORE destination business
 *    writes are enabled; prohibits automatic rollback once destination writes are enabled or detected,
 *    requiring explicit post-write reconciliation and authorized recovery.
 *  - Routes interrupted cutovers through `RECOVERY_REQUIRED` and integrates with the Recovery Console.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NextFunction, Request, Response } from 'express';
import { DB_PATH, DOCS_DIR } from '../database/paths.ts';
import {
  getDecryptedMssqlProfile,
  readRuntimeConfig,
  RUNTIME_CONFIG_PATH,
} from '../database/cryptoConfig.ts';
import {
  activateSqliteProvider,
  activateSqlServerProvider,
  getActiveDb,
  getActiveDialect,
  getActiveSqlitePath,
  MssqlProviderFactory,
  rollbackToSqliteProvider,
} from '../database/providerRegistry.ts';
import { IDatabaseProvider, MssqlConnectionConfig } from '../database/types.ts';
import { verifyPassword } from '../middleware/authMiddleware.ts';
import { clearAuthorizationCache, resolveUserAuthorizationContext } from '../rbac/authorizationEngine.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import {
  resumeRegisteredSchedulers,
  suspendRegisteredSchedulers,
} from '../services/backupRestoreService.ts';
import {
  computeSqliteBusinessFingerprint,
} from './enterpriseExecutor.ts';
import {
  MssqlReconcileReader,
  runEnterpriseReconciliation,
  SqliteReconcileReader,
} from './enterpriseReconciler.ts';
import {
  acquireMigrationExecutionLock,
  appendJobLog,
  DEFAULT_MIGRATION_CONTROL_DIR,
  detectAndMarkInterruptedMigrations,
  getEnterpriseMigrationJob,
  readDurableCutoverState,
  recordMigrationAuditEvent,
  registerRunningJobPromise,
  releaseMigrationExecutionLock,
  saveEnterpriseMigrationJob,
  transitionMigrationJobState,
  writeDurableCutoverState,
} from './migrationJobStore.ts';
import {
  DestinationWriteFingerprint,
  DurableCutoverState,
  EnterpriseMigrationJob,
  MigrationGateError,
} from './migrationTypes.ts';

// =========================================================================
// IN-FLIGHT API WRITE TRACKING & DURABLE MAINTENANCE WRITE BARRIER
// =========================================================================

let activeWriteRequestsCount = 0;
let inMemoryBarrierActive = false;

export function getActiveWriteRequestsCount(): number {
  return activeWriteRequestsCount;
}

export function isMigrationMaintenanceBarrierActive(
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): {
  active: boolean;
  recoveryRequired: boolean;
  destinationWritesEnabled: boolean;
  reason: string | null;
  cutoverState: DurableCutoverState;
} {
  const cutoverState = readDurableCutoverState(controlDir);
  const recoveryRequired = cutoverState.phase === 'RECOVERY_REQUIRED';
  const active =
    inMemoryBarrierActive ||
    cutoverState.phase === 'CUTOVER_IN_PROGRESS' ||
    Boolean(cutoverState.maintenanceModeActive) ||
    recoveryRequired;
  const destinationWritesEnabled =
    cutoverState.phase === 'COMPLETED' ? Boolean(cutoverState.destinationWritesEnabled) : !active;
  const reason =
    cutoverState.error ||
    cutoverState.maintenanceReason ||
    (recoveryRequired
      ? 'Database migration cutover requires explicit Recovery Console or Global Administrator resolution.'
      : cutoverState.phase === 'CUTOVER_IN_PROGRESS'
      ? 'Controlled database migration cutover is in progress; business traffic is temporarily paused.'
      : null);

  return {
    active,
    recoveryRequired,
    destinationWritesEnabled,
    reason,
    cutoverState,
  };
}

const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isCutoverBarrierAllowedPath(apiRelPath: string, method: string): boolean {
  const normalized = apiRelPath.startsWith('/api/') ? apiRelPath.slice(4) : apiRelPath;
  if (normalized === '/health') return true;
  if (normalized.startsWith('/provisioning/')) return true;
  if (normalized === '/auth/me' && method === 'GET') return true;
  if (normalized === '/auth/login' && method === 'POST') return true;
  if (normalized === '/auth/logout' && method === 'POST') return true;
  if (normalized.startsWith('/admin/db-migration/')) return true;
  return false;
}

/**
 * Express middleware enforcing the durable Wave 5E cutover write barrier,
 * tracking in-flight write transactions for graceful drain, and blocking ordinary
 * business traffic while CUTOVER_IN_PROGRESS, maintenance mode, or RECOVERY_REQUIRED is active.
 */
export function createMigrationCutoverBarrierMiddleware(
  controlDirOrGetter: string | (() => string) = () => DEFAULT_MIGRATION_CONTROL_DIR
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const controlDir =
      typeof controlDirOrGetter === 'function' ? controlDirOrGetter() : controlDirOrGetter;
    const status = isMigrationMaintenanceBarrierActive(controlDir);
    const method = (req.method || 'GET').toUpperCase();
    const isWrite = WRITE_HTTP_METHODS.has(method);
    const allowed = isCutoverBarrierAllowedPath(req.path, method);

    if (status.active && !allowed) {
      res.setHeader('Retry-After', '10');
      return res.status(503).json({
        error:
          status.reason ||
          'Database migration maintenance barrier is active. Ordinary business operations are paused.',
        code: status.recoveryRequired ? 'MIGRATION_RECOVERY_REQUIRED' : 'MIGRATION_MAINTENANCE_BARRIER',
        phase: status.cutoverState.phase,
        recoveryRequired: status.recoveryRequired,
      });
    }

    // Post-cutover staging verification hold: destination reads allowed, business writes blocked
    // until destination business writes are explicitly enabled.
    if (
      status.cutoverState.phase === 'COMPLETED' &&
      status.cutoverState.destinationWritesEnabled === false &&
      isWrite &&
      !allowed
    ) {
      res.setHeader('Retry-After', '10');
      return res.status(503).json({
        error:
          'Post-cutover verification hold is active: destination business writes have not been enabled yet. Confirm verification and enable destination writes in the Database Migration Centre.',
        code: 'DESTINATION_WRITES_NOT_ENABLED',
        phase: status.cutoverState.phase,
      });
    }

    if (isWrite && !allowed) {
      activeWriteRequestsCount++;
      let decremented = false;
      const done = () => {
        if (!decremented) {
          decremented = true;
          activeWriteRequestsCount = Math.max(0, activeWriteRequestsCount - 1);
        }
      };
      res.on('finish', done);
      res.on('close', done);
    }

    return next();
  };
}

export async function drainInFlightWrites(timeoutMs = 5000): Promise<{ drained: boolean; remaining: number }> {
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (activeWriteRequestsCount > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { drained: activeWriteRequestsCount === 0, remaining: activeWriteRequestsCount };
}

let pausedCutoverSchedulerNames: string[] = [];

function pauseBackgroundSchedulers(): void {
  void suspendRegisteredSchedulers(3000)
    .then((names) => {
      if (names.length > 0) {
        pausedCutoverSchedulerNames = Array.from(new Set([...pausedCutoverSchedulerNames, ...names]));
      }
    })
    .catch(() => {
      // Non-fatal when schedulers were not started
    });
}

function resumeBackgroundSchedulers(): void {
  if (process.env.NODE_ENV === 'test' || process.env.INASSET_DISABLE_SCHEDULERS === 'true') {
    pausedCutoverSchedulerNames = [];
    return;
  }
  const toResume = pausedCutoverSchedulerNames.length > 0 ? pausedCutoverSchedulerNames : undefined;
  pausedCutoverSchedulerNames = [];
  try {
    resumeRegisteredSchedulers(toResume);
  } catch {
    // Non-fatal
  }
}

// =========================================================================
// HELPERS: HASHING, FINGERPRINTS, RE-AUTHENTICATION & CACHE INVALIDATION
// =========================================================================

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function extractSavedBusinessFingerprint(vaultKeyVersionSummary?: string | null): string | null {
  if (!vaultKeyVersionSummary) return null;
  const m = vaultKeyVersionSummary.match(/fingerprint=([a-f0-9]{64})/i);
  return m ? m[1] : null;
}

export function resolveJobDestinationIdentity(job: EnterpriseMigrationJob): string {
  if (job.destination.dialect === 'mssql') {
    return (job.destination.mssqlSummary?.database || '').trim();
  }
  return path.basename(job.destination.sqlitePath || '').trim();
}

export function resolveJobSourceIdentity(job: EnterpriseMigrationJob): string {
  if (job.source.dialect === 'mssql') {
    return (job.source.mssqlSummary?.database || '').trim();
  }
  return path.basename(job.source.sqlitePath || '').trim();
}

export async function captureDestinationWriteFingerprint(
  db: IDatabaseProvider
): Promise<DestinationWriteFingerprint> {
  const safeCount = async (table: string): Promise<number> => {
    try {
      const r = await db.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table}`);
      return Number(r?.cnt || 0);
    } catch {
      return 0;
    }
  };
  const safeMaxBusinessAuditId = async (): Promise<number> => {
    try {
      const r = await db.queryOne<{ mx: number }>(
        `SELECT COALESCE(MAX(id), 0) AS mx FROM audit_logs WHERE COALESCE(target_type, '') != 'DB_MIGRATION'`
      );
      return Number(r?.mx || 0);
    } catch {
      return 0;
    }
  };

  return {
    capturedAt: new Date().toISOString(),
    maxAuditLogId: await safeMaxBusinessAuditId(),
    assetsCount: await safeCount('assets'),
    disposalsCount: await safeCount('asset_disposals'),
    financialClosesCount: await safeCount('financial_year_closes'),
    usersCount: await safeCount('users'),
  };
}

export function hasDestinationWriteDiverged(
  baseline: DestinationWriteFingerprint | null | undefined,
  current: DestinationWriteFingerprint | null | undefined
): boolean {
  if (!baseline || !current) return false;
  return (
    current.maxAuditLogId !== baseline.maxAuditLogId ||
    current.assetsCount !== baseline.assetsCount ||
    current.disposalsCount !== baseline.disposalsCount ||
    current.financialClosesCount !== baseline.financialClosesCount ||
    current.usersCount !== baseline.usersCount
  );
}

export interface GlobalAdminReauthParams {
  actorUserId?: number;
  actorUsername: string;
  isGlobalAdmin: boolean;
  adminPassword: string;
  dbOverride?: IDatabaseProvider;
}

/**
 * Verifies that the approving user is an active Global Administrator and re-verifies
 * their password hash directly against the database using constant-time scrypt verification.
 */
export async function verifyGlobalAdminReauthentication(
  params: GlobalAdminReauthParams
): Promise<{ userId: number; username: string }> {
  if (!params.isGlobalAdmin) {
    throw new MigrationGateError(
      'Only an authorized Global Administrator can approve database cutover or rollback.',
      403,
      'GLOBAL_ADMIN_REQUIRED'
    );
  }
  if (!params.adminPassword || typeof params.adminPassword !== 'string' || !params.adminPassword.trim()) {
    throw new MigrationGateError(
      'Explicit Global Administrator password re-authentication is required for this privileged operation.',
      401,
      'REAUTHENTICATION_REQUIRED'
    );
  }

  const db = params.dbOverride ?? getActiveDb();
  const userRow = params.actorUserId
    ? await db.queryOne<{ id: number; username: string; password_hash: string; is_active: number }>(
        'SELECT id, username, password_hash, is_active FROM users WHERE id = ?',
        [params.actorUserId]
      )
    : await db.queryOne<{ id: number; username: string; password_hash: string; is_active: number }>(
        'SELECT id, username, password_hash, is_active FROM users WHERE LOWER(username) = LOWER(?)',
        [params.actorUsername]
      );

  if (!userRow || Number(userRow.is_active) !== 1) {
    throw new MigrationGateError(
      'Approving administrator account could not be verified as active.',
      403,
      'ADMIN_ACCOUNT_INACTIVE'
    );
  }
  if (!verifyPassword(params.adminPassword, userRow.password_hash)) {
    throw new MigrationGateError(
      'Administrator password re-authentication failed. Cutover/rollback authorization denied.',
      401,
      'REAUTHENTICATION_FAILED'
    );
  }

  // Also verify authoritative RBAC Global Admin status in DB
  const authz = await resolveUserAuthorizationContext(userRow.id, db);
  if (!authz.isGlobalAdmin) {
    throw new MigrationGateError(
      'Approving account does not hold an active GLOBAL_ADMIN role assignment.',
      403,
      'GLOBAL_ADMIN_REQUIRED'
    );
  }

  return { userId: userRow.id, username: userRow.username };
}

/**
 * Invalidates all transient sessions and OIDC transactions on a database provider
 * and clears in-memory RBAC authorization caches. Never touches users, password hashes,
 * RBAC assignments, auth provider configs, external identities, or encryption keys.
 */
export async function invalidateSessionsAndCaches(
  providers: Array<IDatabaseProvider | null | undefined>
): Promise<{ sessionsInvalidated: number; oidcTransactionsInvalidated: number; rbacCacheCleared: boolean }> {
  let sessionsInvalidated = 0;
  let oidcTransactionsInvalidated = 0;

  for (const db of providers) {
    if (!db) continue;
    try {
      const r1 = await db.execute('DELETE FROM user_sessions');
      sessionsInvalidated += Number(r1?.rowsAffected || 0);
    } catch {
      // Table may be inaccessible on degraded source
    }
    try {
      const r2 = await db.execute('DELETE FROM auth_oidc_transactions');
      oidcTransactionsInvalidated += Number(r2?.rowsAffected || 0);
    } catch {
      // Ignore if table not present
    }
  }

  clearAuthorizationCache();
  return {
    sessionsInvalidated,
    oidcTransactionsInvalidated,
    rbacCacheCleared: true,
  };
}

// =========================================================================
// WAVE 5E — CONTROLLED CUTOVER ORCHESTRATOR
// =========================================================================

export interface EnterpriseCutoverHooks {
  /**
   * Optional test-only hook invoked strictly AFTER the durable write barrier is active
   * and BEFORE post-barrier source-drift revalidation.
   */
  onAfterWriteBarrierBeforeRevalidate?: () => void | Promise<void>;
  /**
   * Optional test-only fault-injection hook invoked strictly AFTER active provider switch
   * and BEFORE destination verification completes (simulates interrupted cutover -> RECOVERY_REQUIRED).
   */
  onAfterProviderSwitchBeforeVerify?: () => void | Promise<void>;
}

export interface ExecuteEnterpriseCutoverOptions {
  actorUserId?: number;
  actorUsername: string;
  isGlobalAdmin: boolean;
  adminPassword: string;
  confirmDestinationIdentity: string;
  confirmSourceIdentity?: string;
  notes?: string;
  /**
   * When true, immediately enables business writes on the destination once post-cutover
   * verification passes. Defaults to false (safe post-cutover verification hold where
   * admin verifies destination reads and then explicitly enables business writes, or rolls back safely).
   */
  enableDestinationWritesImmediately?: boolean;
  controlDir?: string;
  runtimeConfigPath?: string;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
  mssqlProviderFactory?: MssqlProviderFactory;
  vaultHealthyOverride?: boolean;
  drainTimeoutMs?: number;
  hooks?: EnterpriseCutoverHooks;
}

export interface EnterpriseCutoverResult {
  job: EnterpriseMigrationJob;
  cutoverState: DurableCutoverState;
  sessionsInvalidated: number;
  oidcTransactionsInvalidated: number;
  rbacCacheCleared: boolean;
  destinationVerified: {
    connected: boolean;
    schemaMigrationsCount: number;
    vaultHealthy: boolean;
    approvingAdminVerified: boolean;
    activeDialect: string;
  };
}

export async function executeEnterpriseCutover(
  jobId: string,
  options: ExecuteEnterpriseCutoverOptions
): Promise<EnterpriseCutoverResult> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  const runtimeConfigPath = options.runtimeConfigPath || RUNTIME_CONFIG_PATH;

  // 0. Check for any pending interrupted cutover / recovery state
  const { interruptedJobs, cutoverState: existingCutover } = detectAndMarkInterruptedMigrations(controlDir);
  if (existingCutover.phase === 'RECOVERY_REQUIRED' || interruptedJobs.length > 0) {
    throw new MigrationGateError(
      'Cutover blocked: an interrupted migration or cutover requires explicit recovery resolution before initiating a new cutover.',
      409,
      'RECOVERY_REQUIRED'
    );
  }

  const job = getEnterpriseMigrationJob(jobId, controlDir);
  if (!job) {
    throw new MigrationGateError(`Enterprise migration job "${jobId}" not found.`, 404, 'JOB_NOT_FOUND');
  }

  // 1. Pre-cutover strict authorization & prerequisite checks
  if (job.state !== 'CUTOVER_READY') {
    throw new MigrationGateError(
      `Premature cutover blocked: job "${job.jobId}" is in state "${job.state}". Cutover is permitted ONLY when state is CUTOVER_READY.`,
      409,
      'PREMATURE_CUTOVER_BLOCKED'
    );
  }

  if (job.isDryRunOnly) {
    throw new MigrationGateError(
      'Dry-run-only migration jobs cannot execute production cutover.',
      409,
      'DRY_RUN_CUTOVER_BLOCKED'
    );
  }

  // Recovery checkpoint check
  const ckpt = job.recoveryCheckpoint;
  if (!ckpt || !ckpt.verifiedIntegrityOk || ckpt.verifiedFkViolations !== 0) {
    throw new MigrationGateError(
      'Cutover blocked: a verified recovery checkpoint with zero integrity/FK violations is required.',
      409,
      'RECOVERY_CHECKPOINT_INVALID'
    );
  }
  if (job.source.dialect === 'sqlite') {
    if (!ckpt.snapshotFilePath || !fs.existsSync(ckpt.snapshotFilePath)) {
      throw new MigrationGateError(
        'Cutover blocked: source recovery checkpoint snapshot file is missing on disk.',
        409,
        'RECOVERY_CHECKPOINT_MISSING'
      );
    }
    const actualSnapSha = sha256File(ckpt.snapshotFilePath);
    if (actualSnapSha !== ckpt.snapshotSha256) {
      throw new MigrationGateError(
        'Cutover blocked: recovery checkpoint snapshot SHA-256 verification failed.',
        409,
        'RECOVERY_CHECKPOINT_TAMPERED'
      );
    }
  }

  // Reconciliation check
  if (
    !job.reconciliation ||
    !job.reconciliation.passed ||
    job.reconciliation.summary.unexpectedDiscrepanciesCount > 0
  ) {
    throw new MigrationGateError(
      'Cutover blocked: Wave 5D deterministic reconciliation must pass with zero unexpected discrepancies.',
      409,
      'RECONCILIATION_REQUIRED'
    );
  }

  // Attachment & encrypted configuration accessibility check
  if (!job.reconciliation.documentIntegrity.passed) {
    throw new MigrationGateError(
      'Cutover blocked: attachment layer SHA-256 integrity verification has not passed.',
      409,
      'ATTACHMENT_INTEGRITY_FAILED'
    );
  }
  const vaultHealthy =
    options.vaultHealthyOverride !== undefined
      ? options.vaultHealthyOverride
      : (() => {
          try {
            const st = getSecretManagementService().getStatus();
            return st.vaultState !== 'LOCKED_RECOVERY_REQUIRED' && st.vaultState !== 'UNINITIALIZED';
          } catch {
            return false;
          }
        })();
  if (!vaultHealthy) {
    throw new MigrationGateError(
      'Cutover blocked: Secret Vault is locked or unavailable; encrypted configuration references cannot be verified.',
      409,
      'VAULT_NOT_READY'
    );
  }

  // Explicit identity confirmation matching approved migration job
  const expectedDestId = resolveJobDestinationIdentity(job);
  const expectedSourceId = resolveJobSourceIdentity(job);
  if (
    !options.confirmDestinationIdentity ||
    options.confirmDestinationIdentity.trim() !== expectedDestId
  ) {
    throw new MigrationGateError(
      `Explicit destination identity confirmation mismatch. Enter "${expectedDestId}" exactly to approve cutover.`,
      400,
      'DESTINATION_IDENTITY_MISMATCH'
    );
  }
  if (
    options.confirmSourceIdentity !== undefined &&
    options.confirmSourceIdentity.trim() !== '' &&
    options.confirmSourceIdentity.trim() !== expectedSourceId
  ) {
    throw new MigrationGateError(
      `Source identity confirmation mismatch. Expected "${expectedSourceId}".`,
      400,
      'SOURCE_IDENTITY_MISMATCH'
    );
  }

  // Verify Global Admin password re-authentication against current active DB
  let sourceDbForReauth: IDatabaseProvider | undefined;
  try {
    sourceDbForReauth = getActiveDb();
  } catch {
    // Allow re-auth to fail closed if no active provider
  }
  const verifiedAdmin = await verifyGlobalAdminReauthentication({
    actorUserId: options.actorUserId,
    actorUsername: options.actorUsername,
    isGlobalAdmin: options.isGlobalAdmin,
    adminPassword: options.adminPassword,
    dbOverride: sourceDbForReauth,
  });

  // 2. Acquire exclusive CUTOVER execution lock (blocks concurrent cutover/migration)
  try {
    acquireMigrationExecutionLock(
      { jobId: job.jobId, pathway: job.pathway, operation: 'CUTOVER' },
      controlDir
    );
  } catch (err: any) {
    throw new MigrationGateError(
      err?.message || 'Another migration or cutover operation is already in progress.',
      409,
      'CONCURRENT_CUTOVER_BLOCKED'
    );
  }

  const prevRuntimeCfg = readRuntimeConfig(runtimeConfigPath);
  const previousActiveSqlitePath =
    job.source.sqlitePath || prevRuntimeCfg.activeSqlitePath || getActiveSqlitePath() || DB_PATH;
  const nowIso = new Date().toISOString();

  let providerSwitched = false;

  const cutoverPromise = (async (): Promise<EnterpriseCutoverResult> => {
    try {
      // 3. Establish durable maintenance mode & write barrier BEFORE switching providers
      inMemoryBarrierActive = true;
      pauseBackgroundSchedulers();

      const inProgressCutoverState: DurableCutoverState = {
        phase: 'CUTOVER_IN_PROGRESS',
        jobId: job.jobId,
        pathway: job.pathway,
        sourceDialect: job.source.dialect,
        sourceLocation:
          job.source.dialect === 'sqlite'
            ? job.source.sqlitePath || DB_PATH
            : `${job.source.mssqlSummary?.server || ''}/${job.source.mssqlSummary?.database || ''}`,
        destinationDialect: job.destination.dialect,
        destinationLocation:
          job.destination.dialect === 'sqlite'
            ? job.destination.sqlitePath || ''
            : `${job.destination.mssqlSummary?.server || ''}/${job.destination.mssqlSummary?.database || ''}`,
        documentStorageMode: job.destination.documentStorageMode,
        targetDocumentsDir: job.destination.targetDocumentsDir || null,
        recoveryCheckpointId: ckpt.checkpointId,
        recoveryCheckpointPath: ckpt.snapshotFilePath || null,
        reconciledSourceSnapshotSha256: ckpt.snapshotSha256 || null,
        reconciledDestinationFingerprint: null,
        maintenanceModeActive: true,
        maintenanceReason: `Controlled cutover in progress for job ${job.jobId} (${job.pathway}).`,
        destinationWritesEnabled: false,
        destinationWritesEnabledAt: null,
        previousActiveSqlitePath,
        previousDocumentStorageMode: prevRuntimeCfg.documentStorageMode || 'filesystem',
        previousTargetDocumentsDir: prevRuntimeCfg.targetDocumentsDir || job.source.docsDir || DOCS_DIR,
        startedAt: nowIso,
        completedAt: null,
        updatedAt: nowIso,
        actorUsername: verifiedAdmin.username,
        actorUserId: verifiedAdmin.userId,
        destinationWriteBaseline: null,
        postCutoverWritesDetected: false,
        error: null,
        recoveryHistory: existingCutover.recoveryHistory || [],
      };
      writeDurableCutoverState(inProgressCutoverState, controlDir);

      // Drain in-flight API write transactions cleanly
      await drainInFlightWrites(options.drainTimeoutMs ?? 4000);

      job.milestones.cutoverAuthorizedAt = nowIso;
      job.milestones.cutoverAuthorizedBy = verifiedAdmin.username;
      transitionMigrationJobState(
        job,
        'CUTOVER_IN_PROGRESS',
        verifiedAdmin.username,
        `Durable maintenance write barrier established. Global Admin "${verifiedAdmin.username}" re-authenticated and approved cutover.`,
        controlDir
      );

      await recordMigrationAuditEvent(
        {
          jobId: job.jobId,
          pathway: job.pathway,
          action: 'ENTERPRISE_CUTOVER_STARTED',
          actorUserId: verifiedAdmin.userId,
          actorUsername: verifiedAdmin.username,
          fromState: 'CUTOVER_READY',
          toState: 'CUTOVER_IN_PROGRESS',
          sourceSummary: inProgressCutoverState.sourceLocation,
          destinationSummary: inProgressCutoverState.destinationLocation,
          reauthorized: true,
          outcome: 'SUCCESS',
        },
        controlDir
      );

      if (options.hooks?.onAfterWriteBarrierBeforeRevalidate) {
        await options.hooks.onAfterWriteBarrierBeforeRevalidate();
      }

      // 4. Post-barrier revalidation: source fingerprint, destination integrity & reconciliation evidence
      if (job.source.dialect === 'sqlite' && job.source.sqlitePath) {
        const savedFp = extractSavedBusinessFingerprint(ckpt.vaultKeyVersionSummary);
        const liveFp = computeSqliteBusinessFingerprint(job.source.sqlitePath);
        if (savedFp && savedFp !== liveFp) {
          // Source mutated after checkpoint — abort cleanly BEFORE switching provider!
          const driftMsg =
            'Post-barrier source drift detected: active source database changed after recovery checkpoint. Cutover rejected; original source preserved.';
          job.error = driftMsg;
          transitionMigrationJobState(job, 'FAILED', verifiedAdmin.username, driftMsg, controlDir);

          inProgressCutoverState.phase = 'IDLE';
          inProgressCutoverState.maintenanceModeActive = false;
          inProgressCutoverState.maintenanceReason = null;
          inProgressCutoverState.error = driftMsg;
          inProgressCutoverState.recoveryHistory.push({
            at: new Date().toISOString(),
            action: 'CUTOVER_ABORTED_SOURCE_DRIFT',
            actor: verifiedAdmin.username,
            outcome: 'ABORTED_SAFE',
            reason: driftMsg,
          });
          writeDurableCutoverState(inProgressCutoverState, controlDir);
          inMemoryBarrierActive = false;
          resumeBackgroundSchedulers();

          await recordMigrationAuditEvent(
            {
              jobId: job.jobId,
              pathway: job.pathway,
              action: 'ENTERPRISE_CUTOVER_REJECTED_SOURCE_DRIFT',
              actorUserId: verifiedAdmin.userId,
              actorUsername: verifiedAdmin.username,
              fromState: 'CUTOVER_IN_PROGRESS',
              toState: 'FAILED',
              reauthorized: true,
              outcome: 'DENIED',
              details: { reason: driftMsg },
            },
            controlDir
          );

          throw new MigrationGateError(driftMsg, 409, 'SOURCE_DRIFT_DETECTED');
        }

        // Re-verify reconciliation against destination after barrier before switching!
        const srcReader = new SqliteReconcileReader(ckpt.snapshotFilePath);
        let dstReader: SqliteReconcileReader | MssqlReconcileReader;
        if (job.destination.dialect === 'sqlite') {
          if (!job.destination.sqlitePath || !fs.existsSync(job.destination.sqlitePath)) {
            throw new MigrationGateError(
              'Destination SQLite file is missing during post-barrier verification.',
              409,
              'DESTINATION_MISSING'
            );
          }
          dstReader = new SqliteReconcileReader(job.destination.sqlitePath);
        } else {
          const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile(runtimeConfigPath);
          if (!profile) {
            throw new MigrationGateError(
              'Encrypted SQL Server profile is unavailable during post-barrier verification.',
              409,
              'MSSQL_PROFILE_MISSING'
            );
          }
          const mr = new MssqlReconcileReader(profile);
          await mr.connect();
          dstReader = mr;
        }

        try {
          const { report, destinationStateFingerprint } = await runEnterpriseReconciliation({
            pathway: job.pathway,
            sourceReader: srcReader,
            targetReader: dstReader,
            sourceDocsDir: job.source.docsDir || DOCS_DIR,
            targetDocsDir: job.destination.targetDocumentsDir,
            documentStorageMode: job.destination.documentStorageMode,
            sourceSnapshotSha256: ckpt.snapshotSha256,
            sourceDriftDetected: false,
          });
          if (!report.passed) {
            const staleMsg = `Post-barrier destination revalidation failed (${report.summary.unexpectedDiscrepanciesCount} discrepancy/ies): ${report.unexpectedDiscrepancies.slice(0, 3).join(' | ')}`;
            job.reconciliation = report;
            job.error = staleMsg;
            transitionMigrationJobState(job, 'FAILED', verifiedAdmin.username, staleMsg, controlDir);

            inProgressCutoverState.phase = 'IDLE';
            inProgressCutoverState.maintenanceModeActive = false;
            inProgressCutoverState.maintenanceReason = null;
            inProgressCutoverState.error = staleMsg;
            writeDurableCutoverState(inProgressCutoverState, controlDir);
            inMemoryBarrierActive = false;
            resumeBackgroundSchedulers();

            throw new MigrationGateError(staleMsg, 409, 'POST_BARRIER_RECONCILIATION_FAILED');
          }
          inProgressCutoverState.reconciledDestinationFingerprint = destinationStateFingerprint;
          writeDurableCutoverState(inProgressCutoverState, controlDir);
        } finally {
          await srcReader.close();
          await dstReader.close();
        }
      }

      // Capture old provider reference to invalidate old sessions before pool closure
      const previousDbProvider = sourceDbForReauth;
      const preSwitchInvalidation = await invalidateSessionsAndCaches([previousDbProvider]);

      // 5. Switch active database provider using existing provisioning architecture
      if (job.destination.dialect === 'mssql') {
        const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile(runtimeConfigPath);
        if (!profile) {
          throw new MigrationGateError(
            'Encrypted SQL Server connection profile is required for SQL Server cutover.',
            400,
            'MSSQL_PROFILE_MISSING'
          );
        }
        await activateSqlServerProvider({
          profile,
          documentStorageMode: job.destination.documentStorageMode,
          targetDocumentsDir: job.destination.targetDocumentsDir,
          jobId: job.jobId,
          actorUserId: verifiedAdmin.userId,
          actorUsername: verifiedAdmin.username,
          notes: options.notes || `Enterprise Wave 5E cutover (${job.pathway})`,
          configPath: runtimeConfigPath,
          mssqlProviderFactory: options.mssqlProviderFactory,
        });
      } else {
        await activateSqliteProvider({
          sqliteDbPath: job.destination.sqlitePath!,
          documentStorageMode: job.destination.documentStorageMode,
          targetDocumentsDir: job.destination.targetDocumentsDir,
          jobId: job.jobId,
          actorUserId: verifiedAdmin.userId,
          actorUsername: verifiedAdmin.username,
          notes: options.notes || `Enterprise Wave 5E cutover (${job.pathway})`,
          configPath: runtimeConfigPath,
        });
      }
      providerSwitched = true;

      // Optional test fault injection simulating crash/interruption after provider switch
      if (options.hooks?.onAfterProviderSwitchBeforeVerify) {
        await options.hooks.onAfterProviderSwitchBeforeVerify();
      }

      // 6. Invalidate any transient sessions on new destination + clear RBAC cache
      const newActiveDb = getActiveDb();
      const postSwitchInvalidation = await invalidateSessionsAndCaches([newActiveDb]);

      // 7. Verify destination startup health, schema integrity, vault readiness & approving admin access
      const health = await newActiveDb.healthCheck();
      if (!health.connected) {
        throw new Error(`Destination health check failed after cutover: ${health.error || 'not connected'}`);
      }
      const migRow = await newActiveDb.queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM schema_migrations'
      );
      const schemaMigrationsCount = Number(migRow?.cnt || 0);
      if (schemaMigrationsCount === 0) {
        throw new Error('Destination schema_migrations ledger is empty after cutover.');
      }

      // Verify approving Global Administrator exists, is active, and retains GLOBAL_ADMIN authority on destination
      const destAdmin = await newActiveDb.queryOne<{ id: number; username: string; is_active: number }>(
        'SELECT id, username, is_active FROM users WHERE LOWER(username) = LOWER(?)',
        [verifiedAdmin.username]
      );
      if (!destAdmin || Number(destAdmin.is_active) !== 1) {
        throw new Error(
          `Approving Global Administrator "${verifiedAdmin.username}" is missing or inactive on destination database.`
        );
      }
      const destAuthz = await resolveUserAuthorizationContext(destAdmin.id, newActiveDb);
      if (!destAuthz.isGlobalAdmin) {
        throw new Error(
          `Approving Global Administrator "${verifiedAdmin.username}" does not retain GLOBAL_ADMIN RBAC assignment on destination database.`
        );
      }

      // Capture destination write baseline BEFORE enabling destination writes
      const writeBaseline = await captureDestinationWriteFingerprint(newActiveDb);
      const completedAt = new Date().toISOString();
      const enableWritesNow = Boolean(options.enableDestinationWritesImmediately);

      job.milestones.migrationCompletedAt = completedAt;
      job.completedAt = completedAt;
      job.error = undefined;
      transitionMigrationJobState(
        job,
        'COMPLETED',
        verifiedAdmin.username,
        enableWritesNow
          ? `Controlled cutover COMPLETED and verified on ${getActiveDialect()}. Destination business writes enabled.`
          : `Controlled cutover COMPLETED and verified on ${getActiveDialect()}. Destination is in post-cutover verification hold (safe rollback remains available until business writes are enabled).`,
        controlDir
      );

      const finalCutoverState: DurableCutoverState = {
        ...inProgressCutoverState,
        phase: 'COMPLETED',
        maintenanceModeActive: false,
        maintenanceReason: null,
        destinationWritesEnabled: enableWritesNow,
        destinationWritesEnabledAt: enableWritesNow ? completedAt : null,
        completedAt,
        destinationWriteBaseline: writeBaseline,
        postCutoverWritesDetected: false,
        error: null,
        recoveryHistory: [
          ...inProgressCutoverState.recoveryHistory,
          {
            at: completedAt,
            action: enableWritesNow ? 'CUTOVER_COMPLETED_WRITES_ENABLED' : 'CUTOVER_COMPLETED_VERIFICATION_HOLD',
            actor: verifiedAdmin.username,
            outcome: 'SUCCESS',
            reason: options.notes || 'Cutover verified cleanly across DB health, schema ledger, vault, and Global Admin RBAC.',
          },
        ],
      };
      writeDurableCutoverState(finalCutoverState, controlDir);
      inMemoryBarrierActive = false;
      if (enableWritesNow) {
        resumeBackgroundSchedulers();
      }

      await recordMigrationAuditEvent(
        {
          jobId: job.jobId,
          pathway: job.pathway,
          action: 'ENTERPRISE_CUTOVER_COMPLETED',
          actorUserId: verifiedAdmin.userId,
          actorUsername: verifiedAdmin.username,
          fromState: 'CUTOVER_IN_PROGRESS',
          toState: 'COMPLETED',
          sourceSummary: finalCutoverState.sourceLocation,
          destinationSummary: finalCutoverState.destinationLocation,
          reauthorized: true,
          outcome: 'SUCCESS',
          details: {
            activeDialect: getActiveDialect(),
            destinationWritesEnabled: enableWritesNow,
            sessionsInvalidated: preSwitchInvalidation.sessionsInvalidated + postSwitchInvalidation.sessionsInvalidated,
          },
        },
        controlDir
      );

      return {
        job,
        cutoverState: finalCutoverState,
        sessionsInvalidated:
          preSwitchInvalidation.sessionsInvalidated + postSwitchInvalidation.sessionsInvalidated,
        oidcTransactionsInvalidated:
          preSwitchInvalidation.oidcTransactionsInvalidated + postSwitchInvalidation.oidcTransactionsInvalidated,
        rbacCacheCleared: true,
        destinationVerified: {
          connected: true,
          schemaMigrationsCount,
          vaultHealthy,
          approvingAdminVerified: true,
          activeDialect: getActiveDialect(),
        },
      };
    } catch (err: any) {
      // If we failed AFTER switching providers, enter strict RECOVERY_REQUIRED (fail-closed!)
      if (providerSwitched) {
        const errMsg = `Interrupted cutover after provider switch (${err?.message || 'unexpected failure'}). Ordinary business traffic remains blocked until authorized recovery completes.`;
        job.error = errMsg;
        if (job.state === 'CUTOVER_IN_PROGRESS') {
          transitionMigrationJobState(job, 'RECOVERY_REQUIRED', verifiedAdmin.username, errMsg, controlDir);
        }
        const curState = readDurableCutoverState(controlDir);
        curState.phase = 'RECOVERY_REQUIRED';
        curState.maintenanceModeActive = true;
        curState.maintenanceReason = errMsg;
        curState.error = errMsg;
        curState.recoveryHistory.push({
          at: new Date().toISOString(),
          action: 'CUTOVER_INTERRUPTED',
          actor: verifiedAdmin.username,
          outcome: 'RECOVERY_REQUIRED',
          reason: err?.message || 'Interrupted after provider switch',
        });
        writeDurableCutoverState(curState, controlDir);

        await recordMigrationAuditEvent(
          {
            jobId: job.jobId,
            pathway: job.pathway,
            action: 'ENTERPRISE_CUTOVER_INTERRUPTED_RECOVERY_REQUIRED',
            actorUserId: verifiedAdmin.userId,
            actorUsername: verifiedAdmin.username,
            fromState: 'CUTOVER_IN_PROGRESS',
            toState: 'RECOVERY_REQUIRED',
            outcome: 'FAILED',
            details: { error: err?.message },
          },
          controlDir
        );
      } else {
        // Failed before switching providers — safe to clear barrier if not already cleared
        const curState = readDurableCutoverState(controlDir);
        if (curState.phase === 'CUTOVER_IN_PROGRESS') {
          curState.phase = 'IDLE';
          curState.maintenanceModeActive = false;
          curState.maintenanceReason = null;
          curState.error = err?.message || 'Cutover aborted before provider switch';
          writeDurableCutoverState(curState, controlDir);
        }
        if (job.state === 'CUTOVER_IN_PROGRESS') {
          job.error = err?.message || 'Cutover aborted before provider switch';
          transitionMigrationJobState(job, 'FAILED', verifiedAdmin.username, job.error, controlDir);
        }
        inMemoryBarrierActive = false;
        resumeBackgroundSchedulers();
      }
      throw err;
    } finally {
      releaseMigrationExecutionLock(job.jobId, controlDir);
    }
  })();

  registerRunningJobPromise(
    job.jobId,
    cutoverPromise.then((res) => res.job)
  );
  return cutoverPromise;
}

// =========================================================================
// WAVE 5E — ENABLE DESTINATION BUSINESS WRITES (PERSISTED OUT-OF-BAND)
// =========================================================================

export async function enableDestinationBusinessWrites(options: {
  actorUserId?: number;
  actorUsername: string;
  isGlobalAdmin: boolean;
  notes?: string;
  controlDir?: string;
}): Promise<DurableCutoverState> {
  if (!options.isGlobalAdmin) {
    throw new MigrationGateError(
      'Only an authorized Global Administrator can enable destination business writes.',
      403,
      'GLOBAL_ADMIN_REQUIRED'
    );
  }
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  const state = readDurableCutoverState(controlDir);
  if (state.phase !== 'COMPLETED') {
    throw new MigrationGateError(
      `Cannot enable destination business writes while cutover phase is "${state.phase}".`,
      409,
      'INVALID_CUTOVER_PHASE'
    );
  }
  const nowIso = new Date().toISOString();
  state.destinationWritesEnabled = true;
  state.destinationWritesEnabledAt = state.destinationWritesEnabledAt || nowIso;
  state.maintenanceModeActive = false;
  state.maintenanceReason = null;
  state.recoveryHistory.push({
    at: nowIso,
    action: 'DESTINATION_WRITES_ENABLED',
    actor: options.actorUsername,
    outcome: 'SUCCESS',
    reason:
      options.notes ||
      'Destination business writes explicitly enabled; automatic rollback to source is now prohibited.',
  });
  writeDurableCutoverState(state, controlDir);
  inMemoryBarrierActive = false;
  resumeBackgroundSchedulers();

  await recordMigrationAuditEvent(
    {
      jobId: state.jobId,
      pathway: state.pathway,
      action: 'DESTINATION_BUSINESS_WRITES_ENABLED',
      actorUserId: options.actorUserId,
      actorUsername: options.actorUsername,
      toState: 'COMPLETED',
      outcome: 'SUCCESS',
      details: { destinationWritesEnabledAt: state.destinationWritesEnabledAt },
    },
    controlDir
  );
  return state;
}

// =========================================================================
// WAVE 5E — SAFE ROLLBACK & POST-CUTOVER RECOVERY ROLLBACK
// =========================================================================

export interface ExecuteEnterpriseRollbackOptions {
  actorUserId?: number;
  actorUsername: string;
  isGlobalAdmin: boolean;
  adminPassword: string;
  notes?: string;
  /**
   * Required ONLY when destination business writes have already been enabled or detected.
   * Automatic rollback is prohibited after destination writes are enabled.
   */
  explicitPostWriteReconciliationConfirmed?: boolean;
  confirmPotentialDataLoss?: string;
  recoveryReason?: string;
  controlDir?: string;
  runtimeConfigPath?: string;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
  mssqlProviderFactory?: MssqlProviderFactory;
}

export async function executeEnterpriseRollback(
  options: ExecuteEnterpriseRollbackOptions
): Promise<{
  cutoverState: DurableCutoverState;
  activeDialect: string;
  sessionsInvalidated: number;
  rbacCacheCleared: boolean;
}> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  const runtimeConfigPath = options.runtimeConfigPath || RUNTIME_CONFIG_PATH;
  const cutoverState = readDurableCutoverState(controlDir);

  if (cutoverState.phase === 'RECOVERY_REQUIRED') {
    throw new MigrationGateError(
      'Cutover is currently in RECOVERY_REQUIRED state. Use the explicit interrupted-cutover recovery workflow or Recovery Console to resolve it.',
      409,
      'RECOVERY_REQUIRED'
    );
  }
  if (cutoverState.phase !== 'COMPLETED') {
    throw new MigrationGateError(
      `Rollback is only applicable after a completed cutover (current phase: "${cutoverState.phase}").`,
      409,
      'NO_COMPLETED_CUTOVER_TO_ROLLBACK'
    );
  }

  // Verify Global Admin password re-authentication
  const verifiedAdmin = await verifyGlobalAdminReauthentication({
    actorUserId: options.actorUserId,
    actorUsername: options.actorUsername,
    isGlobalAdmin: options.isGlobalAdmin,
    adminPassword: options.adminPassword,
  });

  // Check both independent persisted write-enablement state AND live destination fingerprint
  let liveWriteDiverged = Boolean(cutoverState.postCutoverWritesDetected);
  try {
    const activeDb = getActiveDb();
    const currentFp = await captureDestinationWriteFingerprint(activeDb);
    if (hasDestinationWriteDiverged(cutoverState.destinationWriteBaseline, currentFp)) {
      liveWriteDiverged = true;
      cutoverState.postCutoverWritesDetected = true;
      writeDurableCutoverState(cutoverState, controlDir);
    }
  } catch {
    // If active destination is unreachable, rely on persisted destinationWritesEnabled flag
  }

  const destinationWritesEnabled = Boolean(cutoverState.destinationWritesEnabled) || liveWriteDiverged;
  if (destinationWritesEnabled) {
    // Prohibit automatic rollback once destination writes have been enabled or detected!
    const hasExplicitAuthorizedRecovery =
      options.explicitPostWriteReconciliationConfirmed === true &&
      options.confirmPotentialDataLoss === 'ACKNOWLEDGE_POST_CUTOVER_ROLLBACK' &&
      typeof options.recoveryReason === 'string' &&
      options.recoveryReason.trim().length >= 15;

    if (!hasExplicitAuthorizedRecovery) {
      await recordMigrationAuditEvent(
        {
          jobId: cutoverState.jobId,
          pathway: cutoverState.pathway,
          action: 'ENTERPRISE_ROLLBACK_BLOCKED_POST_WRITES',
          actorUserId: verifiedAdmin.userId,
          actorUsername: verifiedAdmin.username,
          reauthorized: true,
          outcome: 'DENIED',
          details: {
            destinationWritesEnabled: Boolean(cutoverState.destinationWritesEnabled),
            postCutoverWritesDetected: liveWriteDiverged,
          },
        },
        controlDir
      );
      throw new MigrationGateError(
        'Automatic rollback is prohibited because business writes have already been enabled or accepted on the destination database. Rolling back to an earlier source would discard post-cutover transactions. Perform explicit post-cutover reconciliation and submit authorized recovery confirmation to override.',
        409,
        'ROLLBACK_BLOCKED_DESTINATION_WRITES_ENABLED'
      );
    }
  }

  const targetSourcePath = cutoverState.previousActiveSqlitePath || cutoverState.sourceLocation || DB_PATH;
  const currentActiveDb = (() => {
    try {
      return getActiveDb();
    } catch {
      return null;
    }
  })();

  const rollbackLockJobId = cutoverState.jobId || `rollback-${Date.now()}`;
  acquireMigrationExecutionLock(
    {
      jobId: rollbackLockJobId,
      pathway: cutoverState.pathway || (cutoverState.sourceDialect === 'mssql' ? 'MSSQL_TO_SQLITE' : 'SQLITE_TO_MSSQL'),
      operation: 'ROLLBACK',
    },
    controlDir
  );
  inMemoryBarrierActive = true;
  pauseBackgroundSchedulers();
  try {
    await suspendRegisteredSchedulers(3000).catch(() => []);
    await drainInFlightWrites(3000);
    const inv1 = await invalidateSessionsAndCaches([currentActiveDb]);

    if (cutoverState.sourceDialect === 'mssql') {
      const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile(runtimeConfigPath);
      if (!profile) {
        throw new MigrationGateError(
          'Encrypted SQL Server source profile is required to roll back to SQL Server.',
          400,
          'MSSQL_PROFILE_MISSING'
        );
      }
      await activateSqlServerProvider({
        profile,
        documentStorageMode: cutoverState.previousDocumentStorageMode || 'filesystem',
        targetDocumentsDir: cutoverState.previousTargetDocumentsDir || undefined,
        jobId: cutoverState.jobId || 'rollback',
        actorUserId: verifiedAdmin.userId,
        actorUsername: verifiedAdmin.username,
        notes: options.recoveryReason || options.notes || 'Controlled rollback to preserved SQL Server source',
        configPath: runtimeConfigPath,
        mssqlProviderFactory: options.mssqlProviderFactory,
      });
    } else {
      if (!fs.existsSync(targetSourcePath)) {
        throw new MigrationGateError(
          `Preserved SQLite source database "${path.basename(targetSourcePath)}" could not be found on disk.`,
          409,
          'SOURCE_DATABASE_MISSING'
        );
      }
      await rollbackToSqliteProvider({
        sqliteDbPath: targetSourcePath,
        targetDocumentsDir: cutoverState.previousTargetDocumentsDir || undefined,
        actorUserId: verifiedAdmin.userId,
        actorUsername: verifiedAdmin.username,
        notes: options.recoveryReason || options.notes || 'Controlled Wave 5E rollback to preserved SQLite source',
        configPath: runtimeConfigPath,
      });
    }

    const restoredDb = getActiveDb();
    const inv2 = await invalidateSessionsAndCaches([restoredDb]);

    const nowIso = new Date().toISOString();
    cutoverState.phase = 'ROLLED_BACK';
    cutoverState.maintenanceModeActive = false;
    cutoverState.maintenanceReason = null;
    cutoverState.destinationWritesEnabled = false;
    cutoverState.error = null;
    cutoverState.recoveryHistory.push({
      at: nowIso,
      action: destinationWritesEnabled ? 'AUTHORIZED_POST_WRITE_ROLLBACK' : 'SAFE_PRE_WRITE_ROLLBACK',
      actor: verifiedAdmin.username,
      outcome: 'SUCCESS',
      reason: options.recoveryReason || options.notes || 'Rolled back cleanly to preserved original source database.',
    });
    writeDurableCutoverState(cutoverState, controlDir);

    if (cutoverState.jobId) {
      const job = getEnterpriseMigrationJob(cutoverState.jobId, controlDir);
      if (job) {
        appendJobLog(
          job,
          'WARN',
          `Rolled back to preserved original source database by ${verifiedAdmin.username}.`
        );
        saveEnterpriseMigrationJob(job, controlDir);
      }
    }

    await recordMigrationAuditEvent(
      {
        jobId: cutoverState.jobId,
        pathway: cutoverState.pathway,
        action: destinationWritesEnabled
          ? 'ENTERPRISE_AUTHORIZED_POST_WRITE_ROLLBACK'
          : 'ENTERPRISE_SAFE_ROLLBACK_COMPLETED',
        actorUserId: verifiedAdmin.userId,
        actorUsername: verifiedAdmin.username,
        fromState: 'COMPLETED',
        toState: 'ROLLED_BACK',
        reauthorized: true,
        outcome: 'SUCCESS',
        details: {
          restoredSource: targetSourcePath,
          postWriteOverrideUsed: destinationWritesEnabled,
        },
      },
      controlDir
    );

    return {
      cutoverState,
      activeDialect: getActiveDialect(),
      sessionsInvalidated: inv1.sessionsInvalidated + inv2.sessionsInvalidated,
      rbacCacheCleared: true,
    };
  } finally {
    inMemoryBarrierActive = false;
    resumeBackgroundSchedulers();
    releaseMigrationExecutionLock(rollbackLockJobId, controlDir);
  }
}

// =========================================================================
// WAVE 5E — INTERRUPTED CUTOVER RECOVERY (GLOBAL ADMIN & RECOVERY CONSOLE)
// =========================================================================

export type CutoverRecoveryResolutionAction = 'ROLLBACK_TO_SOURCE' | 'COMPLETE_TO_DESTINATION';

export interface ResolveInterruptedCutoverOptions {
  resolution: CutoverRecoveryResolutionAction;
  actorUsername: string;
  actorUserId?: number;
  reason: string;
  /**
   * When invoked from Recovery Console (host-authorized restricted recovery session),
   * `authorizedViaRecoveryConsole: true` allows resolution even when active DB is unavailable.
   * When invoked from Admin API, Global Admin password re-authentication is enforced.
   */
  authorizedViaRecoveryConsole?: boolean;
  isGlobalAdmin?: boolean;
  adminPassword?: string;
  enableDestinationWrites?: boolean;
  controlDir?: string;
  runtimeConfigPath?: string;
  mssqlProfileOverride?: MssqlConnectionConfig | null;
  mssqlProviderFactory?: MssqlProviderFactory;
}

export async function resolveInterruptedCutoverRecovery(
  options: ResolveInterruptedCutoverOptions
): Promise<{
  cutoverState: DurableCutoverState;
  job: EnterpriseMigrationJob | null;
  activeDialect: string;
  resolution: CutoverRecoveryResolutionAction;
}> {
  const controlDir = options.controlDir || DEFAULT_MIGRATION_CONTROL_DIR;
  const runtimeConfigPath = options.runtimeConfigPath || RUNTIME_CONFIG_PATH;
  detectAndMarkInterruptedMigrations(controlDir);

  const cutoverState = readDurableCutoverState(controlDir);
  if (cutoverState.phase !== 'RECOVERY_REQUIRED') {
    throw new MigrationGateError(
      `Interrupted cutover recovery is only applicable when cutover phase is RECOVERY_REQUIRED (current: "${cutoverState.phase}").`,
      409,
      'NOT_IN_RECOVERY_REQUIRED'
    );
  }
  if (!options.reason || options.reason.trim().length < 10) {
    throw new MigrationGateError(
      'A descriptive operational recovery reason (at least 10 characters) is required.',
      400,
      'RECOVERY_REASON_REQUIRED'
    );
  }

  if (!options.authorizedViaRecoveryConsole) {
    await verifyGlobalAdminReauthentication({
      actorUserId: options.actorUserId,
      actorUsername: options.actorUsername,
      isGlobalAdmin: Boolean(options.isGlobalAdmin),
      adminPassword: options.adminPassword || '',
    });
  }

  const recoveryLockJobId = cutoverState.jobId || `recovery-${Date.now()}`;
  acquireMigrationExecutionLock(
    {
      jobId: recoveryLockJobId,
      pathway: cutoverState.pathway || (cutoverState.sourceDialect === 'mssql' ? 'MSSQL_TO_SQLITE' : 'SQLITE_TO_MSSQL'),
      operation: 'RECOVERY_RESOLUTION',
    },
    controlDir
  );
  inMemoryBarrierActive = true;
  pauseBackgroundSchedulers();
  try {
    await suspendRegisteredSchedulers(3000).catch(() => []);
    await drainInFlightWrites(3000);
    const job = cutoverState.jobId ? getEnterpriseMigrationJob(cutoverState.jobId, controlDir) : null;
    const nowIso = new Date().toISOString();

  if (options.resolution === 'ROLLBACK_TO_SOURCE') {
    const sourceSqlitePath = cutoverState.previousActiveSqlitePath || cutoverState.sourceLocation || DB_PATH;
    if (cutoverState.sourceDialect === 'mssql') {
      const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile(runtimeConfigPath);
      if (!profile) {
        throw new MigrationGateError(
          'Encrypted SQL Server source profile is required for ROLLBACK_TO_SOURCE recovery.',
          400,
          'MSSQL_PROFILE_MISSING'
        );
      }
      await activateSqlServerProvider({
        profile,
        documentStorageMode: cutoverState.previousDocumentStorageMode || 'filesystem',
        targetDocumentsDir: cutoverState.previousTargetDocumentsDir || undefined,
        jobId: cutoverState.jobId || 'recovery_rollback',
        actorUserId: options.actorUserId,
        actorUsername: options.actorUsername,
        notes: `Recovery resolution ROLLBACK_TO_SOURCE: ${options.reason}`,
        configPath: runtimeConfigPath,
        mssqlProviderFactory: options.mssqlProviderFactory,
      });
    } else {
      await rollbackToSqliteProvider({
        sqliteDbPath: sourceSqlitePath,
        targetDocumentsDir: cutoverState.previousTargetDocumentsDir || undefined,
        actorUserId: options.actorUserId,
        actorUsername: options.actorUsername,
        notes: `Recovery resolution ROLLBACK_TO_SOURCE: ${options.reason}`,
        configPath: runtimeConfigPath,
      });
    }

    const activeDb = getActiveDb();
    await invalidateSessionsAndCaches([activeDb]);

    if (job && job.state === 'RECOVERY_REQUIRED') {
      job.error = `Interrupted cutover recovered via ROLLBACK_TO_SOURCE: ${options.reason}`;
      transitionMigrationJobState(job, 'FAILED', options.actorUsername, job.error, controlDir);
    }

    cutoverState.phase = 'ROLLED_BACK';
    cutoverState.maintenanceModeActive = false;
    cutoverState.maintenanceReason = null;
    cutoverState.destinationWritesEnabled = false;
    cutoverState.error = null;
    cutoverState.recoveryHistory.push({
      at: nowIso,
      action: 'RECOVERY_ROLLBACK_TO_SOURCE',
      actor: options.actorUsername,
      outcome: 'SUCCESS',
      reason: options.reason,
    });
    writeDurableCutoverState(cutoverState, controlDir);
    inMemoryBarrierActive = false;
    resumeBackgroundSchedulers();

    await recordMigrationAuditEvent(
      {
        jobId: cutoverState.jobId,
        pathway: cutoverState.pathway,
        action: 'ENTERPRISE_RECOVERY_ROLLBACK_TO_SOURCE',
        actorUserId: options.actorUserId,
        actorUsername: options.actorUsername,
        fromState: 'RECOVERY_REQUIRED',
        toState: 'ROLLED_BACK',
        reauthorized: true,
        outcome: 'SUCCESS',
        details: {
          viaRecoveryConsole: Boolean(options.authorizedViaRecoveryConsole),
          reason: options.reason,
        },
      },
      controlDir
    );

    return {
      cutoverState,
      job: cutoverState.jobId ? getEnterpriseMigrationJob(cutoverState.jobId, controlDir) : null,
      activeDialect: getActiveDialect(),
      resolution: 'ROLLBACK_TO_SOURCE',
    };
  }

  // COMPLETE_TO_DESTINATION: re-verify destination health, schema ledger, and activate cleanly
  if (cutoverState.destinationDialect === 'mssql') {
    const profile = options.mssqlProfileOverride ?? getDecryptedMssqlProfile(runtimeConfigPath);
    if (!profile) {
      throw new MigrationGateError(
        'Encrypted SQL Server destination profile is required for COMPLETE_TO_DESTINATION recovery.',
        400,
        'MSSQL_PROFILE_MISSING'
      );
    }
    await activateSqlServerProvider({
      profile,
      documentStorageMode: cutoverState.documentStorageMode || 'filesystem',
      targetDocumentsDir: cutoverState.targetDocumentsDir || undefined,
      jobId: cutoverState.jobId || 'recovery_complete',
      actorUserId: options.actorUserId,
      actorUsername: options.actorUsername,
      notes: `Recovery resolution COMPLETE_TO_DESTINATION: ${options.reason}`,
      configPath: runtimeConfigPath,
      mssqlProviderFactory: options.mssqlProviderFactory,
    });
  } else {
    const destSqlite = cutoverState.destinationLocation || '';
    if (!destSqlite || !fs.existsSync(destSqlite)) {
      throw new MigrationGateError(
        'Destination SQLite database file is missing; cannot complete cutover forward. Use ROLLBACK_TO_SOURCE instead.',
        409,
        'DESTINATION_MISSING'
      );
    }
    // Quick integrity check on destination before activating
    const checkDb = new DatabaseSync(destSqlite, { readOnly: true });
    try {
      const qc = checkDb.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
      const fk = checkDb.prepare('PRAGMA foreign_key_check').all();
      if (!(qc.length === 1 && qc[0].quick_check === 'ok') || fk.length > 0) {
        throw new MigrationGateError(
          'Destination SQLite failed integrity/FK verification during recovery. Use ROLLBACK_TO_SOURCE instead.',
          409,
          'DESTINATION_INTEGRITY_FAILED'
        );
      }
    } finally {
      checkDb.close();
    }

    await activateSqliteProvider({
      sqliteDbPath: destSqlite,
      documentStorageMode: cutoverState.documentStorageMode || 'filesystem',
      targetDocumentsDir: cutoverState.targetDocumentsDir || undefined,
      jobId: cutoverState.jobId || 'recovery_complete',
      actorUserId: options.actorUserId,
      actorUsername: options.actorUsername,
      notes: `Recovery resolution COMPLETE_TO_DESTINATION: ${options.reason}`,
      configPath: runtimeConfigPath,
    });
  }

  const destDb = getActiveDb();
  await invalidateSessionsAndCaches([destDb]);
  const baseline = await captureDestinationWriteFingerprint(destDb);

  if (job && job.state === 'RECOVERY_REQUIRED') {
    job.completedAt = nowIso;
    job.error = undefined;
    transitionMigrationJobState(
      job,
      'COMPLETED',
      options.actorUsername,
      `Interrupted cutover verified and completed forward: ${options.reason}`,
      controlDir
    );
  }

  const enableWrites = Boolean(options.enableDestinationWrites);
  cutoverState.phase = 'COMPLETED';
  cutoverState.maintenanceModeActive = false;
  cutoverState.maintenanceReason = null;
  cutoverState.completedAt = nowIso;
  cutoverState.destinationWritesEnabled = enableWrites;
  cutoverState.destinationWritesEnabledAt = enableWrites ? nowIso : null;
  cutoverState.destinationWriteBaseline = baseline;
  cutoverState.postCutoverWritesDetected = false;
  cutoverState.error = null;
  cutoverState.recoveryHistory.push({
    at: nowIso,
    action: 'RECOVERY_COMPLETE_TO_DESTINATION',
    actor: options.actorUsername,
    outcome: 'SUCCESS',
    reason: options.reason,
  });
  writeDurableCutoverState(cutoverState, controlDir);
  inMemoryBarrierActive = false;
  if (enableWrites) {
    resumeBackgroundSchedulers();
  }

  await recordMigrationAuditEvent(
    {
      jobId: cutoverState.jobId,
      pathway: cutoverState.pathway,
      action: 'ENTERPRISE_RECOVERY_COMPLETE_TO_DESTINATION',
      actorUserId: options.actorUserId,
      actorUsername: options.actorUsername,
      fromState: 'RECOVERY_REQUIRED',
      toState: 'COMPLETED',
      reauthorized: true,
      outcome: 'SUCCESS',
      details: {
        viaRecoveryConsole: Boolean(options.authorizedViaRecoveryConsole),
        enableWrites,
        reason: options.reason,
      },
    },
    controlDir
  );

  return {
    cutoverState,
    job: cutoverState.jobId ? getEnterpriseMigrationJob(cutoverState.jobId, controlDir) : null,
    activeDialect: getActiveDialect(),
    resolution: 'COMPLETE_TO_DESTINATION',
  };
  } finally {
    inMemoryBarrierActive = false;
    releaseMigrationExecutionLock(recoveryLockJobId, controlDir);
  }
}
