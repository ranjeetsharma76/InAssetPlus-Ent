/**
 * AssetPlus Enterprise Edition — Wave 5A Out-of-Band Durable Migration Job & Control Store
 *
 * Persists migration job state, batch checkpoints, exclusive execution locks, cutover
 * recovery state, and an append-only control audit log strictly OUTSIDE the database being
 * migrated (in `data/migration-jobs/`), ensuring uninterrupted availability during provider
 * cutover, database outages, and crash recovery.
 *
 * Guarantees:
 *  - Atomic write-temp-then-rename persistence with mode 0o600.
 *  - Zero plaintext passwords or connection secrets ever persisted in job files or logs.
 *  - Exclusive process lock preventing duplicate concurrent migration execution.
 *  - Automatic interruption detection on startup / status check -> marks orphaned active
 *    `MIGRATING` or `CUTOVER_IN_PROGRESS` jobs as `RECOVERY_REQUIRED`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DB_DIR } from '../database/paths.ts';
import { getActiveDb, getProviderStatus } from '../database/providerRegistry.ts';
import { appendAuditLog } from '../services/auditLedgerService.ts';
import {
  assertValidMigrationTransition,
  DurableCutoverState,
  EnterpriseMigrationJob,
  EnterpriseMigrationJobState,
  MigrationAuditEventInput,
  MigrationPathwayId,
  SupportedMigrationPathway,
} from './migrationTypes.ts';

export const DEFAULT_MIGRATION_CONTROL_DIR = path.resolve(DB_DIR, 'migration-jobs');

interface ActiveExecutionLock {
  jobId: string;
  pid: number;
  pathway: MigrationPathwayId;
  operation: 'MIGRATION' | 'CUTOVER' | 'DRY_RUN' | 'ROLLBACK' | 'RECOVERY_RESOLUTION';
  startedAt: string;
  heartbeatAt: string;
}

const inProcessCancellationFlags = new Set<string>();
const inProcessRunningJobs = new Map<string, Promise<EnterpriseMigrationJob>>();

export function resolveControlPaths(controlDir = DEFAULT_MIGRATION_CONTROL_DIR) {
  const base = path.resolve(controlDir);
  return {
    base,
    jobsDir: path.join(base, 'enterprise-jobs'),
    checkpointsDir: path.join(base, 'checkpoints'),
    stagingDir: path.join(base, 'staging'),
    lockFile: path.join(base, '.migration-active.lock.json'),
    cutoverStateFile: path.join(base, 'cutover-state.json'),
    auditLogFile: path.join(base, 'migration-control-audit.jsonl'),
  };
}

export function ensureMigrationControlDirs(controlDir = DEFAULT_MIGRATION_CONTROL_DIR): void {
  const p = resolveControlPaths(controlDir);
  for (const dir of [p.base, p.jobsDir, p.checkpointsDir, p.stagingDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function resolveJobFilePath(jobId: string, controlDir = DEFAULT_MIGRATION_CONTROL_DIR): string {
  const safeId = String(jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId || safeId !== jobId) {
    throw new Error('Invalid migration job identifier.');
  }
  const { jobsDir } = resolveControlPaths(controlDir);
  const target = path.resolve(jobsDir, `${safeId}.json`);
  if (!target.startsWith(jobsDir + path.sep)) {
    throw new Error('Migration job path escaped authorized control directory.');
  }
  return target;
}

export function generateMigrationJobId(prefix = 'w5mig'): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `${prefix}_${stamp}_${crypto.randomBytes(4).toString('hex')}`;
}

export function getSupportedMigrationPathways(hasConfiguredMssql: boolean): SupportedMigrationPathway[] {
  return [
    {
      pathwayId: 'SQLITE_TO_MSSQL',
      label: 'SQLite -> Microsoft SQL Server',
      sourceDialect: 'sqlite',
      destinationDialect: 'mssql',
      supported: true,
      runtimeAvailability: hasConfiguredMssql ? 'AVAILABLE' : 'REQUIRES_LIVE_MSSQL',
      requiresMaintenanceWindow: true,
      zeroDowntimeSupported: false,
      description:
        'Primary enterprise upgrade pathway migrating all relational business, financial, RBAC, and identity data from SQLite to Microsoft SQL Server.',
      notes: [
        'Requires a controlled maintenance window during final transfer and cutover (zero-downtime CDC is not claimed).',
        'Live execution requires a reachable Microsoft SQL Server instance and Vault-stored credentials.',
        'Source SQLite database is opened read-only and preserved intact.',
      ],
    },
    {
      pathwayId: 'MSSQL_TO_SQLITE',
      label: 'Microsoft SQL Server -> SQLite',
      sourceDialect: 'mssql',
      destinationDialect: 'sqlite',
      supported: true,
      runtimeAvailability: hasConfiguredMssql ? 'AVAILABLE' : 'REQUIRES_LIVE_MSSQL',
      requiresMaintenanceWindow: true,
      zeroDowntimeSupported: false,
      description:
        'Controlled reverse migration exporting persistent data from Microsoft SQL Server into an authorized local SQLite database.',
      notes: [
        'Requires a reachable Microsoft SQL Server source and explicit destination safety validation.',
        'Intended for controlled archive/branch extraction or environment consolidation.',
      ],
    },
    {
      pathwayId: 'SQLITE_TO_SQLITE_RELOCATE',
      label: 'SQLite -> SQLite (Controlled Relocation / Staging)',
      sourceDialect: 'sqlite',
      destinationDialect: 'sqlite',
      supported: true,
      runtimeAvailability: 'AVAILABLE',
      requiresMaintenanceWindow: true,
      zeroDowntimeSupported: false,
      description:
        'Same-provider controlled migration, isolated rehearsal, or authorized server-side SQLite relocation reusing native backup and snapshot verification.',
      notes: [
        'Runs end-to-end schema discovery, bounded batching, session exclusion, and exact deterministic reconciliation locally.',
        'Does not modify the active operational database during rehearsal.',
      ],
    },
  ];
}

export function saveEnterpriseMigrationJob(
  job: EnterpriseMigrationJob,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): EnterpriseMigrationJob {
  ensureMigrationControlDirs(controlDir);
  job.updatedAt = new Date().toISOString();
  const target = resolveJobFilePath(job.jobId, controlDir);
  writeJsonAtomic(target, job);
  return job;
}

export function getEnterpriseMigrationJob(
  jobId: string,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): EnterpriseMigrationJob | null {
  try {
    const target = resolveJobFilePath(jobId, controlDir);
    if (!fs.existsSync(target)) return null;
    return JSON.parse(fs.readFileSync(target, 'utf8')) as EnterpriseMigrationJob;
  } catch {
    return null;
  }
}

export function listEnterpriseMigrationJobs(
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): EnterpriseMigrationJob[] {
  const { jobsDir } = resolveControlPaths(controlDir);
  if (!fs.existsSync(jobsDir)) return [];
  const files = fs.readdirSync(jobsDir).filter((f) => f.endsWith('.json'));
  const jobs: EnterpriseMigrationJob[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(path.join(jobsDir, file), 'utf8')
      ) as EnterpriseMigrationJob;
      if (parsed && parsed.jobId && parsed.state) {
        jobs.push(parsed);
      }
    } catch {
      // Ignore partial/corrupt files
    }
  }
  return jobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function appendJobLog(
  job: EnterpriseMigrationJob,
  level: 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS',
  message: string,
  stateOverride?: EnterpriseMigrationJobState
): void {
  job.logs.push({
    timestamp: new Date().toISOString(),
    level,
    state: stateOverride || job.state,
    message,
  });
  if (job.logs.length > 600) {
    job.logs = job.logs.slice(-600);
  }
}

export function transitionMigrationJobState(
  job: EnterpriseMigrationJob,
  nextState: EnterpriseMigrationJobState,
  actor: string,
  reason?: string,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): EnterpriseMigrationJob {
  const prev = job.state;
  assertValidMigrationTransition(prev, nextState);
  if (prev !== nextState) {
    job.state = nextState;
    job.stateHistory.push({
      from: prev,
      to: nextState,
      at: new Date().toISOString(),
      actor,
      reason,
    });
  }
  if (reason) {
    appendJobLog(
      job,
      nextState === 'FAILED' || nextState === 'RECOVERY_REQUIRED'
        ? 'ERROR'
        : nextState === 'CANCELLED'
        ? 'WARN'
        : nextState === 'COMPLETED' || nextState === 'CUTOVER_READY'
        ? 'SUCCESS'
        : 'INFO',
      reason,
      nextState
    );
  }
  return saveEnterpriseMigrationJob(job, controlDir);
}

// =========================================================================
// EXCLUSIVE EXECUTION LOCK & INTERRUPTED PROCESS DETECTION
// =========================================================================

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readActiveExecutionLock(
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): ActiveExecutionLock | null {
  const { lockFile } = resolveControlPaths(controlDir);
  if (!fs.existsSync(lockFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(lockFile, 'utf8')) as ActiveExecutionLock;
  } catch {
    return null;
  }
}

export function acquireMigrationExecutionLock(
  params: {
    jobId: string;
    pathway: MigrationPathwayId;
    operation: 'MIGRATION' | 'CUTOVER' | 'DRY_RUN' | 'ROLLBACK' | 'RECOVERY_RESOLUTION';
  },
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): void {
  ensureMigrationControlDirs(controlDir);
  const { lockFile } = resolveControlPaths(controlDir);
  const existing = readActiveExecutionLock(controlDir);
  if (existing) {
    const alive = existing.pid === process.pid ? inProcessRunningJobs.has(existing.jobId) : isPidAlive(existing.pid);
    if (alive) {
      throw new Error(
        `Another migration operation (${existing.operation} for job ${existing.jobId}) is already in progress. Duplicate execution is blocked.`
      );
    }
    // Stale lock from an interrupted process — require recovery inspection before starting another job
    const orphanedJob = getEnterpriseMigrationJob(existing.jobId, controlDir);
    if (
      orphanedJob &&
      (orphanedJob.state === 'MIGRATING' || orphanedJob.state === 'CUTOVER_IN_PROGRESS') &&
      existing.jobId !== params.jobId
    ) {
      throw new Error(
        `Interrupted migration job "${existing.jobId}" requires explicit recovery before starting a new migration.`
      );
    }
  }

  const now = new Date().toISOString();
  const lock: ActiveExecutionLock = {
    jobId: params.jobId,
    pid: process.pid,
    pathway: params.pathway,
    operation: params.operation,
    startedAt: now,
    heartbeatAt: now,
  };
  writeJsonAtomic(lockFile, lock);
}

export function releaseMigrationExecutionLock(
  jobId: string,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): void {
  const { lockFile } = resolveControlPaths(controlDir);
  const existing = readActiveExecutionLock(controlDir);
  if (existing && existing.jobId === jobId && fs.existsSync(lockFile)) {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // Ignore cleanup race
    }
  }
}

export function registerRunningJobPromise(jobId: string, promise: Promise<EnterpriseMigrationJob>): void {
  inProcessRunningJobs.set(jobId, promise);
  void promise.then(
    () => {
      inProcessRunningJobs.delete(jobId);
    },
    () => {
      inProcessRunningJobs.delete(jobId);
    }
  );
}

export function isJobRunningInProcess(jobId: string): boolean {
  return inProcessRunningJobs.has(jobId);
}

export function requestInProcessCancellation(jobId: string): void {
  inProcessCancellationFlags.add(jobId);
}

export function consumeInProcessCancellation(jobId: string): boolean {
  if (inProcessCancellationFlags.has(jobId)) {
    inProcessCancellationFlags.delete(jobId);
    return true;
  }
  return false;
}

/**
 * Inspects durable lock & job states to detect interrupted processes (e.g., power loss / crash
 * during MIGRATING or CUTOVER_IN_PROGRESS) and transitions them cleanly into RECOVERY_REQUIRED.
 */
export function detectAndMarkInterruptedMigrations(
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): {
  interruptedJobs: EnterpriseMigrationJob[];
  cutoverState: DurableCutoverState;
} {
  ensureMigrationControlDirs(controlDir);
  const jobs = listEnterpriseMigrationJobs(controlDir);
  const interruptedJobs: EnterpriseMigrationJob[] = [];
  const lock = readActiveExecutionLock(controlDir);

  for (const job of jobs) {
    const isActiveInFlightState =
      job.state === 'MIGRATING' ||
      job.state === 'RECONCILING' ||
      job.state === 'CUTOVER_IN_PROGRESS' ||
      job.state === 'DRY_RUN';
    if (!isActiveInFlightState) continue;

    const runningHere = inProcessRunningJobs.has(job.jobId);
    const lockBelongsToAliveOtherPid =
      lock && lock.jobId === job.jobId && lock.pid !== process.pid && isPidAlive(lock.pid);
    if (runningHere || lockBelongsToAliveOtherPid) {
      continue;
    }

    // Detected an orphaned/interrupted job!
    if (job.state === 'DRY_RUN') {
      transitionMigrationJobState(
        job,
        'FAILED',
        'system:interruption-detector',
        'Dry-run rehearsal was interrupted by process restart before completion. Safe to re-run.',
        controlDir
      );
    } else {
      job.error =
        job.error ||
        `Process interruption detected while job was in state ${job.state}. Explicit administrator recovery decision is required.`;
      transitionMigrationJobState(
        job,
        'RECOVERY_REQUIRED',
        'system:interruption-detector',
        job.error,
        controlDir
      );
      interruptedJobs.push(job);
    }
    if (lock && lock.jobId === job.jobId) {
      releaseMigrationExecutionLock(job.jobId, controlDir);
    }
  }

  const cutoverState = readDurableCutoverState(controlDir);
  if (
    cutoverState.phase === 'CUTOVER_IN_PROGRESS' &&
    (!cutoverState.jobId || !inProcessRunningJobs.has(cutoverState.jobId))
  ) {
    cutoverState.phase = 'RECOVERY_REQUIRED';
    cutoverState.error =
      cutoverState.error ||
      'Provider cutover was interrupted before completion. Ordinary business traffic remains blocked until authorized recovery completes.';
    cutoverState.updatedAt = new Date().toISOString();
    writeDurableCutoverState(cutoverState, controlDir);
  }

  return { interruptedJobs, cutoverState };
}

// =========================================================================
// DURABLE OUT-OF-BAND CUTOVER STATE
// =========================================================================

const DEFAULT_CUTOVER_STATE: DurableCutoverState = {
  phase: 'IDLE',
  jobId: null,
  pathway: null,
  sourceDialect: null,
  sourceLocation: null,
  destinationDialect: null,
  destinationLocation: null,
  documentStorageMode: 'filesystem',
  updatedAt: new Date(0).toISOString(),
  recoveryHistory: [],
};

export function readDurableCutoverState(
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): DurableCutoverState {
  const { cutoverStateFile } = resolveControlPaths(controlDir);
  if (!fs.existsSync(cutoverStateFile)) {
    return { ...DEFAULT_CUTOVER_STATE, recoveryHistory: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cutoverStateFile, 'utf8')) as DurableCutoverState;
    return {
      ...DEFAULT_CUTOVER_STATE,
      ...parsed,
      recoveryHistory: Array.isArray(parsed.recoveryHistory) ? parsed.recoveryHistory : [],
    };
  } catch {
    return {
      ...DEFAULT_CUTOVER_STATE,
      phase: 'RECOVERY_REQUIRED',
      error: 'Cutover state file is unreadable or corrupted. Host recovery inspection is required.',
      updatedAt: new Date().toISOString(),
      recoveryHistory: [],
    };
  }
}

export function writeDurableCutoverState(
  state: DurableCutoverState,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): DurableCutoverState {
  ensureMigrationControlDirs(controlDir);
  state.updatedAt = new Date().toISOString();
  const { cutoverStateFile } = resolveControlPaths(controlDir);
  writeJsonAtomic(cutoverStateFile, state);
  return state;
}

// =========================================================================
// DUAL AUDIT LOGGING (OUT-OF-BAND JSONL + IN-DATABASE TABLE)
// =========================================================================

const SENSITIVE_KEY_PATTERN = /(password|secret|token|key_material|private_key|authorization|cookie)/i;

export function sanitizeAuditDetails(obj: unknown): unknown {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeAuditDetails);
  if (typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '***REDACTED***';
      } else {
        out[k] = sanitizeAuditDetails(v);
      }
    }
    return out;
  }
  return obj;
}

export async function recordMigrationAuditEvent(
  input: MigrationAuditEventInput,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): Promise<void> {
  ensureMigrationControlDirs(controlDir);
  const occurredAt = new Date().toISOString();
  const sanitizedDetails = input.details ? sanitizeAuditDetails(input.details) : null;
  const entry = {
    jobId: input.jobId ?? null,
    pathway: input.pathway ?? null,
    action: input.action,
    actorUserId: input.actorUserId ?? null,
    actorUsername: input.actorUsername ?? 'system',
    fromState: input.fromState ?? null,
    toState: input.toState ?? null,
    sourceSummary: input.sourceSummary ?? null,
    destinationSummary: input.destinationSummary ?? null,
    reauthorized: Boolean(input.reauthorized),
    outcome: input.outcome || 'SUCCESS',
    details: sanitizedDetails,
    occurredAt,
  };

  // 1. Out-of-band JSONL ledger (always succeeds even during cutover or DB outage)
  try {
    const { auditLogFile } = resolveControlPaths(controlDir);
    fs.appendFileSync(auditLogFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Non-fatal fallback
  }

  // 2. Best-effort in-database audit ledger (db_migration_audit_events + audit_logs)
  try {
    if (getProviderStatus() === 'READY') {
      const db = getActiveDb();
      await db
        .execute(
          `INSERT INTO db_migration_audit_events (
             job_id, pathway, action, actor_user_id, actor_username,
             from_state, to_state, source_summary, destination_summary,
             reauthorized, outcome, details_json, occurred_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.jobId,
            entry.pathway,
            entry.action,
            entry.actorUserId,
            entry.actorUsername,
            entry.fromState,
            entry.toState,
            entry.sourceSummary,
            entry.destinationSummary,
            entry.reauthorized ? 1 : 0,
            entry.outcome,
            sanitizedDetails ? JSON.stringify(sanitizedDetails) : null,
            occurredAt,
          ]
        )
        .catch(() => {});

      await appendAuditLog(db, {
        companyId: null,
        targetType: 'DB_MIGRATION',
        targetId: 0,
        eventType: `DB_MIGRATION_${entry.action}`.slice(0, 60),
        actorUserId: entry.actorUserId ?? null,
        occurredAt,
        reason: `[${entry.outcome}] ${entry.action} (job=${entry.jobId || 'n/a'}, pathway=${entry.pathway || 'n/a'}, ${
          entry.fromState || '-'
        }->${entry.toState || '-'})`,
      }).catch(() => {});
    }
  } catch {
    // Out-of-band JSONL already captured this audit event safely
  }
}

export function listOutOfBandMigrationAuditEvents(
  limit = 100,
  controlDir = DEFAULT_MIGRATION_CONTROL_DIR
): Array<Record<string, unknown>> {
  const { auditLogFile } = resolveControlPaths(controlDir);
  if (!fs.existsSync(auditLogFile)) return [];
  try {
    const lines = fs
      .readFileSync(auditLogFile, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const tail = lines.slice(-Math.max(1, Math.min(500, limit)));
    return tail
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x): x is Record<string, unknown> => x !== null)
      .reverse();
  } catch {
    return [];
  }
}
