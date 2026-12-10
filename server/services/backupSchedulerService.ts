/**
 * AssetPlus Enterprise Edition — Wave 6K Automated Backup Scheduler & Retention Engine
 *
 * Completes recurring scheduled backups using the existing `backup_schedules` table and
 * unified `createVerifiedBackupSnapshot` engine:
 *  - Consistent SQLite `VACUUM INTO` snapshots (including full `.inasset-backup` archives with documents).
 *  - Automatic post-creation deep verification (SHA-256, SQLite integrity, foreign-key validation).
 *  - Versioned archives (never overwrites the last valid backup).
 *  - Safe retention pruning by count AND duration (`retention_count` & `retention_days`) that
 *    NEVER purges the last verified recoverable backup copy.
 *  - Configurable server-side destination directory with honest ephemeral vs. persistent classification.
 *  - Failure notifications integrated with Wave 6I `publishEnterpriseEvent` + audit logging.
 *  - Suspends automatically during point-in-time restores and maintenance barriers.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { IDatabaseProvider } from '../database/types.ts';
import { getActiveDb, getProviderStatus } from '../database/providerRegistry.ts';
import { getActiveDataDir, isBusinessApiReady } from '../database/startupBootstrap.ts';
import {
  classifyStoragePath,
  resolveRuntimeStoragePaths,
  sanitizePathForDisplay,
  StorageClassificationInfo,
  validateRuntimeDataDirectory,
} from '../database/paths.ts';
import {
  createVerifiedBackupSnapshot,
  isRestoreInProgress,
  registerRestoreSchedulerParticipant,
  resolveConfinedPath,
} from './backupRestoreService.ts';
import { isMigrationMaintenanceBarrierActive } from '../migration/migrationEngine.ts';
import { publishEnterpriseEvent } from './automationIntegrationService.ts';
import { appendAuditLog } from './auditLedgerService.ts';
import { HttpError } from '../authHelpers.ts';

const POLL_INTERVAL_MS = 60_000;

let backupSchedulerTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;
let tickInFlight = false;
let lastTickAt: string | null = null;
let lastRunSummary: string | null = null;

export interface BackupDestinationValidation {
  valid: boolean;
  resolvedPath: string;
  sanitizedPathDisplay: string;
  isDefaultBackupsDir: boolean;
  writable: boolean;
  classification: StorageClassificationInfo;
  error?: string;
}

const DISALLOWED_SYSTEM_ROOTS_POSIX = [
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/lib',
  '/lib64',
  '/root',
];

function isPathEqualOrInside(candidate: string, root: string): boolean {
  const normCandidate = path.resolve(candidate);
  const normRoot = path.resolve(root);
  if (process.platform === 'win32') {
    const cLower = normCandidate.toLowerCase();
    const rLower = normRoot.toLowerCase();
    return cLower === rLower || cLower.startsWith(rLower + path.sep);
  }
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + path.sep);
}

export function validateBackupDestinationDir(
  rawDestinationDir: string | null | undefined,
  activeDataDir?: string
): BackupDestinationValidation {
  const paths = resolveRuntimeStoragePaths(activeDataDir);
  const trimmed = String(rawDestinationDir || '').trim();
  const isDefault = !trimmed;

  if (trimmed) {
    if (trimmed.includes('\0') || trimmed.split(/[\\/]/).some((seg) => seg === '..')) {
      throw new HttpError(400, 'Invalid backup destination directory: traversal or NUL characters are not permitted.');
    }
  }

  const targetDir = isDefault ? paths.backupsDir : path.resolve(trimmed);

  // Restrict non-default backup destinations: block system directories, application source/build/webroot folders,
  // and enforce INASSET_ALLOWED_BACKUP_ROOTS allowlist when configured.
  if (!isDefault) {
    const cwd = path.resolve(process.cwd());
    const disallowedAppDirs = [
      path.join(cwd, 'src'),
      path.join(cwd, 'server'),
      path.join(cwd, 'dist'),
      path.join(cwd, 'public'),
      path.join(cwd, 'node_modules'),
      path.join(cwd, '.git'),
    ];
    for (const blocked of disallowedAppDirs) {
      if (isPathEqualOrInside(targetDir, blocked)) {
        throw new HttpError(
          400,
          'Backup destination directory cannot point inside application source, build, or public webroot directories.'
        );
      }
    }

    if (process.platform === 'win32') {
      const winBlockedRoots = [
        process.env.SystemRoot || 'C:\\Windows',
        process.env.ProgramFiles || 'C:\\Program Files',
        process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      ].filter(Boolean);
      for (const blocked of winBlockedRoots) {
        if (isPathEqualOrInside(targetDir, blocked)) {
          throw new HttpError(400, 'Backup destination directory cannot point inside Windows system directories.');
        }
      }
    } else {
      for (const sysRoot of DISALLOWED_SYSTEM_ROOTS_POSIX) {
        if (isPathEqualOrInside(targetDir, sysRoot)) {
          throw new HttpError(400, `Backup destination directory cannot point inside system directory "${sysRoot}".`);
        }
      }
    }

    const configuredAllowRoots = String(process.env.INASSET_ALLOWED_BACKUP_ROOTS || '')
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => path.resolve(s));

    if (configuredAllowRoots.length > 0) {
      const permittedRoots = [paths.backupsDir, paths.dataDir, ...configuredAllowRoots];
      const allowed = permittedRoots.some((root) => isPathEqualOrInside(targetDir, root));
      if (!allowed) {
        throw new HttpError(
          403,
          'Backup destination directory is outside the administrator-configured INASSET_ALLOWED_BACKUP_ROOTS allowlist.'
        );
      }
    }
  }

  const validation = validateRuntimeDataDirectory({
    dataDir: targetDir,
    createIfMissing: true,
    explicitEnvConfigured: !isDefault,
  });

  return {
    valid: validation.ready,
    resolvedPath: targetDir,
    sanitizedPathDisplay: sanitizePathForDisplay(targetDir),
    isDefaultBackupsDir: isDefault,
    writable: validation.writable,
    classification: validation.classification,
    error: validation.errors.length > 0 ? validation.errors.join(' ') : undefined,
  };
}

export function computeNextBackupRunIso(
  frequency: string,
  timeOfDay = '02:00',
  fromDate = new Date()
): string {
  const freq = String(frequency || 'DAILY').toUpperCase();
  const [hhRaw, mmRaw] = String(timeOfDay || '02:00').split(':');
  const hh = Number.isFinite(Number(hhRaw)) ? Math.min(23, Math.max(0, Number(hhRaw))) : 2;
  const mm = Number.isFinite(Number(mmRaw)) ? Math.min(59, Math.max(0, Number(mmRaw))) : 0;

  const next = new Date(fromDate.getTime());
  if (freq === 'HOURLY') {
    next.setUTCMinutes(mm, 0, 0);
    if (next.getTime() <= fromDate.getTime()) {
      next.setUTCHours(next.getUTCHours() + 1);
    }
    return next.toISOString();
  }
  if (freq === 'WEEKLY') {
    next.setUTCHours(hh, mm, 0, 0);
    next.setUTCDate(next.getUTCDate() + 7);
    return next.toISOString();
  }
  if (freq === 'MONTHLY') {
    next.setUTCHours(hh, mm, 0, 0);
    next.setUTCMonth(next.getUTCMonth() + 1, 1);
    return next.toISOString();
  }
  // DAILY default
  next.setUTCHours(hh, mm, 0, 0);
  if (next.getTime() <= fromDate.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.toISOString();
}

function isScheduleDue(schedule: any, nowMs: number): boolean {
  if (!schedule || !Number(schedule.is_enabled)) return false;
  if (!schedule.next_run_at) return true;
  const parsed = Date.parse(String(schedule.next_run_at));
  if (Number.isNaN(parsed)) {
    // Legacy descriptive string (e.g. "Tomorrow at 02:00 UTC") — normalize via last_run_at
    if (!schedule.last_run_at) return false;
    const lastMs = Date.parse(String(schedule.last_run_at));
    if (Number.isNaN(lastMs)) return false;
    const freq = String(schedule.frequency || 'DAILY').toUpperCase();
    const minIntervalMs =
      freq === 'HOURLY'
        ? 3600_000
        : freq === 'WEEKLY'
        ? 7 * 86400_000
        : freq === 'MONTHLY'
        ? 28 * 86400_000
        : 86400_000;
    return nowMs - lastMs >= minIntervalMs;
  }
  return parsed <= nowMs;
}

function persistDurableSchedulerState(dataDir: string, payload: Record<string, unknown>): void {
  try {
    const paths = resolveRuntimeStoragePaths(dataDir);
    const tmp = `${paths.schedulerStatePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, paths.schedulerStatePath);
  } catch {
    // Best-effort durable telemetry
  }
}

/**
 * Counts how many currently verified, on-disk recoverable backups exist in the catalog.
 */
export async function countVerifiedRecoverableBackups(activeDb: IDatabaseProvider): Promise<number> {
  const rows = await activeDb.queryAll<any>(
    `SELECT id, file_path, verification_status, status
     FROM backups
     WHERE status = 'COMPLETED'
     ORDER BY id DESC`
  );
  let count = 0;
  for (const r of rows) {
    const isVerified =
      String(r.verification_status || '').toUpperCase() === 'VERIFIED' ||
      Boolean(r.last_verified_at);
    if (isVerified && r.file_path && fs.existsSync(String(r.file_path))) {
      count++;
    }
  }
  return count;
}

/**
 * Safely prunes expired SCHEDULED backups according to `retention_count` and `retention_days`,
 * guaranteeing that the last verified recoverable backup copy is NEVER deleted.
 */
export async function pruneScheduledBackupsSafely(
  activeDb: IDatabaseProvider,
  schedule: { retention_count?: number; retention_days?: number; frequency?: string },
  allowedBackupsDir: string
): Promise<{ prunedCount: number; protectedLastVerified: boolean }> {
  const retentionCount = Math.max(1, Number(schedule.retention_count || 7));
  const retentionDays = Math.max(1, Number(schedule.retention_days || 30));
  const cutoffMs = Date.now() - retentionDays * 86400_000;

  const scheduledBackups = await activeDb.queryAll<any>(
    `SELECT id, filename, file_path, scope, includes_documents, created_at, verification_status, last_verified_at
     FROM backups
     WHERE backup_type = 'SCHEDULED' AND status = 'COMPLETED'
     ORDER BY id DESC`
  );

  // Count ALL verified recoverable backups AND separately track verified FULL backups (DB + documents)
  const allCompleted = await activeDb.queryAll<any>(
    `SELECT id, file_path, scope, includes_documents, verification_status, last_verified_at
     FROM backups
     WHERE status = 'COMPLETED'`
  );
  const verifiedOnDiskIds = new Set<number>();
  const verifiedFullOnDiskIds = new Set<number>();
  for (const b of allCompleted) {
    const verUpper = String(b.verification_status || '').toUpperCase();
    const isVer =
      verUpper === 'VERIFIED' ||
      verUpper === 'VERIFIED_FULL' ||
      verUpper === 'VERIFIED_DB_ONLY' ||
      Boolean(b.last_verified_at);
    if (isVer && b.file_path && fs.existsSync(String(b.file_path))) {
      const idNum = Number(b.id);
      verifiedOnDiskIds.add(idNum);
      if (
        String(b.scope || '').toUpperCase() === 'FULL' &&
        (Number(b.includes_documents) === 1 || String(b.file_path).endsWith('.inasset-backup'))
      ) {
        verifiedFullOnDiskIds.add(idNum);
      }
    }
  }

  let prunedCount = 0;
  let protectedLastVerified = false;
  const resolvedAllowedDir = path.resolve(allowedBackupsDir);

  for (let i = 0; i < scheduledBackups.length; i++) {
    const b = scheduledBackups[i];
    const bId = Number(b.id);
    const createdMs = Date.parse(String(b.created_at || ''));
    const exceedsCount = i >= retentionCount;
    const exceedsAge = !Number.isNaN(createdMs) && createdMs < cutoffMs;

    if (!exceedsCount && !exceedsAge) {
      continue;
    }

    // NEVER delete the last verified recoverable backup copy OR the last verified FULL backup copy!
    if (
      (verifiedOnDiskIds.has(bId) && verifiedOnDiskIds.size <= 1) ||
      (verifiedFullOnDiskIds.has(bId) && verifiedFullOnDiskIds.size <= 1)
    ) {
      protectedLastVerified = true;
      continue;
    }

    try {
      const targetPath = String(b.file_path || '');
      if (targetPath && fs.existsSync(targetPath)) {
        const safePath = resolveConfinedPath(resolvedAllowedDir, targetPath, 'scheduled backup prune');
        fs.unlinkSync(safePath);
      }
      await activeDb.execute('DELETE FROM backups WHERE id = ?', [bId]);
      verifiedOnDiskIds.delete(bId);
      verifiedFullOnDiskIds.delete(bId);
      prunedCount++;
    } catch {
      // Do not fail schedule execution if an older file in a different directory cannot be pruned
    }
  }

  return { prunedCount, protectedLastVerified };
}

async function emitBackupFailureNotification(
  activeDb: IDatabaseProvider,
  schedule: any,
  errorMessage: string
): Promise<void> {
  try {
    const firstCompany = await activeDb.queryOne<{ id: number }>(
      'SELECT id FROM companies ORDER BY id ASC LIMIT 1'
    );
    if (!firstCompany?.id) return;
    await publishEnterpriseEvent(activeDb, {
      companyId: Number(firstCompany.id),
      eventType: 'BACKUP_SCHEDULE_FAILED',
      severity: 'CRITICAL',
      title: `Automated ${schedule.frequency} backup failed`,
      message: `Scheduled backup #${schedule.id} (${schedule.frequency}) failed: ${errorMessage}`,
      entityType: 'BACKUP_SCHEDULE',
      entityId: Number(schedule.id),
      payload: {
        scheduleId: Number(schedule.id),
        frequency: schedule.frequency,
        scope: schedule.scope,
        error: errorMessage,
        occurredAt: new Date().toISOString(),
      },
    });
  } catch {
    // Non-blocking notification failure
  }
}

export async function executeBackupScheduleById(
  activeDb: IDatabaseProvider,
  scheduleId: number,
  options?: {
    actorUserId?: number | null;
    triggerType?: 'SCHEDULED' | 'MANUAL';
    activeDataDir?: string;
    docsDir?: string;
  }
): Promise<{
  success: boolean;
  backupId: number;
  filename: string;
  verifiedAt: string;
  nextRunAt: string;
  destinationClassification: string;
  prunedCount: number;
  protectedLastVerified: boolean;
}> {
  const sched = await activeDb.queryOne<any>('SELECT * FROM backup_schedules WHERE id = ?', [scheduleId]);
  if (!sched) {
    throw new HttpError(404, 'Backup schedule not found.');
  }
  if (activeDb.dialect !== 'sqlite') {
    throw new HttpError(
      501,
      'Scheduled local SQLite snapshot execution is only available when SQLite is the active database engine. For Microsoft SQL Server, configure SQL Server Agent or managed cloud backup policies.'
    );
  }

  const dataDir = options?.activeDataDir || getActiveDataDir();
  const runtimePaths = resolveRuntimeStoragePaths(dataDir);
  const docsDir = options?.docsDir || runtimePaths.docsDir;
  const now = new Date();
  const nowIso = now.toISOString();
  const nextRunAt = computeNextBackupRunIso(sched.frequency, sched.time_of_day, now);

  try {
    const destValidation = validateBackupDestinationDir(sched.destination_dir, dataDir);
    if (!destValidation.valid) {
      throw new HttpError(
        500,
        `Backup destination directory is unavailable or unwritable (${destValidation.sanitizedPathDisplay}): ${destValidation.error || 'write check failed'}`
      );
    }

    const timestamp = nowIso.replace(/[:.]/g, '-');
    const safeFreq = String(sched.frequency || 'SCHEDULED').replace(/[^a-zA-Z0-9_-]/g, '_');
    const triggerLabel = options?.triggerType === 'MANUAL' ? 'ManualTrigger' : 'Auto';
    const snapshot = await createVerifiedBackupSnapshot({
      activeDb,
      backupsDir: destValidation.resolvedPath,
      docsDir,
      backupType: 'SCHEDULED',
      scope: String(sched.scope || 'FULL'),
      includesDocuments: Boolean(sched.includes_documents),
      backupName: `AssetPlus_Scheduled_${safeFreq}_${triggerLabel}_${timestamp}`,
      notes: `${options?.triggerType === 'MANUAL' ? 'Manual trigger' : 'Automated execution'} for ${sched.frequency} backup policy (destination: ${destValidation.classification.classification})`,
      actorUserId: options?.actorUserId ?? null,
      sourceOrigin: options?.triggerType === 'MANUAL' ? 'SCHEDULED_MANUAL' : 'SCHEDULED_AUTO',
    });

    const pruneRes = await pruneScheduledBackupsSafely(
      activeDb,
      sched,
      destValidation.resolvedPath
    );

    await activeDb.execute(
      `UPDATE backup_schedules
       SET last_run_at = ?,
           last_run_status = 'SUCCESS',
           last_verified_at = ?,
           last_error = NULL,
           consecutive_failures = 0,
           next_run_at = ?,
           updated_at = ?
       WHERE id = ?`,
      [nowIso, snapshot.verifiedAt, nextRunAt, nowIso, scheduleId]
    );

    persistDurableSchedulerState(dataDir, {
      lastTickAt: nowIso,
      lastScheduleId: scheduleId,
      lastStatus: 'SUCCESS',
      lastBackupFilename: snapshot.filename,
      lastVerifiedAt: snapshot.verifiedAt,
      destinationClassification: destValidation.classification.classification,
    });

    return {
      success: true,
      backupId: snapshot.backupId,
      filename: snapshot.filename,
      verifiedAt: snapshot.verifiedAt,
      nextRunAt,
      destinationClassification: destValidation.classification.classification,
      prunedCount: pruneRes.prunedCount,
      protectedLastVerified: pruneRes.protectedLastVerified,
    };
  } catch (err: any) {
    const errMsg = String(err?.message || 'Scheduled backup execution failed.').slice(0, 900);
    await activeDb
      .execute(
        `UPDATE backup_schedules
         SET last_run_at = ?,
             last_run_status = 'FAILED',
             last_error = ?,
             consecutive_failures = COALESCE(consecutive_failures, 0) + 1,
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
        [nowIso, errMsg, nextRunAt, nowIso, scheduleId]
      )
      .catch(() => {});

    await appendAuditLog(activeDb, {
      companyId: null,
      targetType: 'BACKUP_SCHEDULE',
      targetId: scheduleId,
      eventType: 'BACKUP_SCHEDULE_FAILED',
      actorUserId: options?.actorUserId ?? null,
      occurredAt: nowIso,
      reason: `Scheduled backup failed: ${errMsg}`,
    }).catch(() => {});

    persistDurableSchedulerState(dataDir, {
      lastTickAt: nowIso,
      lastScheduleId: scheduleId,
      lastStatus: 'FAILED',
      lastError: errMsg,
    });

    await emitBackupFailureNotification(activeDb, sched, errMsg);
    throw err;
  }
}

export async function runDueBackupSchedules(
  activeDb: IDatabaseProvider,
  options?: { activeDataDir?: string; docsDir?: string; now?: Date }
): Promise<{
  evaluated: number;
  executed: number;
  failed: number;
  results: Array<{ scheduleId: number; status: 'SUCCESS' | 'FAILED'; filename?: string; error?: string }>;
}> {
  if (activeDb.dialect !== 'sqlite') {
    return { evaluated: 0, executed: 0, failed: 0, results: [] };
  }
  const now = options?.now || new Date();
  const nowMs = now.getTime();
  const schedules = await activeDb.queryAll<any>(
    'SELECT * FROM backup_schedules WHERE is_enabled = 1 ORDER BY id ASC'
  );

  const results: Array<{ scheduleId: number; status: 'SUCCESS' | 'FAILED'; filename?: string; error?: string }> = [];
  let executed = 0;
  let failed = 0;

  for (const sched of schedules) {
    if (!isScheduleDue(sched, nowMs)) {
      // Normalize legacy descriptive next_run_at strings into deterministic ISO timestamps on first sweep
      if (sched.next_run_at && Number.isNaN(Date.parse(String(sched.next_run_at)))) {
        const normalizedNext = computeNextBackupRunIso(sched.frequency, sched.time_of_day, now);
        await activeDb
          .execute('UPDATE backup_schedules SET next_run_at = ?, updated_at = ? WHERE id = ?', [
            normalizedNext,
            now.toISOString(),
            sched.id,
          ])
          .catch(() => {});
      }
      continue;
    }

    try {
      const res = await executeBackupScheduleById(activeDb, Number(sched.id), {
        actorUserId: null,
        triggerType: 'SCHEDULED',
        activeDataDir: options?.activeDataDir,
        docsDir: options?.docsDir,
      });
      executed++;
      results.push({ scheduleId: Number(sched.id), status: 'SUCCESS', filename: res.filename });
    } catch (err: any) {
      failed++;
      results.push({
        scheduleId: Number(sched.id),
        status: 'FAILED',
        error: err?.message || 'Scheduled backup error',
      });
    }
  }

  return {
    evaluated: schedules.length,
    executed,
    failed,
    results,
  };
}

async function runBackupSchedulerTick(): Promise<void> {
  if (tickInFlight || isRestoreInProgress() || !isBusinessApiReady()) return;
  if (getProviderStatus() !== 'READY') return;
  if (isMigrationMaintenanceBarrierActive().active) return;

  tickInFlight = true;
  try {
    const activeDb = getActiveDb();
    if (activeDb.dialect !== 'sqlite') return;
    const summary = await runDueBackupSchedules(activeDb);
    lastTickAt = new Date().toISOString();
    lastRunSummary = `Evaluated ${summary.evaluated}, executed ${summary.executed}, failed ${summary.failed}`;
  } catch (err: any) {
    lastTickAt = new Date().toISOString();
    lastRunSummary = `Tick error: ${err?.message || 'unknown'}`;
  } finally {
    tickInFlight = false;
  }
}

export function startBackupScheduler(): void {
  if (schedulerRunning) return;
  schedulerRunning = true;
  backupSchedulerTimer = setInterval(() => {
    void runBackupSchedulerTick();
  }, POLL_INTERVAL_MS);
  if (typeof backupSchedulerTimer.unref === 'function') {
    backupSchedulerTimer.unref();
  }
}

export function stopBackupScheduler(): void {
  schedulerRunning = false;
  if (backupSchedulerTimer) {
    clearInterval(backupSchedulerTimer);
    backupSchedulerTimer = null;
  }
}

export function getBackupSchedulerStatus() {
  return {
    running: schedulerRunning,
    tickInFlight,
    pollIntervalMs: POLL_INTERVAL_MS,
    lastTickAt,
    lastRunSummary,
  };
}

// Register with Wave 1 restore exclusivity coordinator so scheduled backups pause cleanly during restores
registerRestoreSchedulerParticipant({
  name: 'backup_scheduler',
  isRunning: () => schedulerRunning,
  isTickInFlight: () => tickInFlight,
  stop: () => stopBackupScheduler(),
  start: () => startBackupScheduler(),
});
