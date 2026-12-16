/**
 * Safe Staged Point-in-Time Backup Validation & Restore Service (DEF-05 P0)
 *
 * Enforces fail-closed validation, archive path-traversal defense, maintenance-mode /
 * concurrency exclusivity, pre-restore safety snapshots, single-transaction DB application
 * with deferred foreign-key enforcement, strict session invalidation, explicit post-restore
 * integrity + foreign-key verification, and automatic rollback on any failure.
 */

import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';
import { HttpError } from '../authHelpers.ts';
import { resolveRuntimeStoragePaths } from '../database/paths.ts';
import type { IDatabaseProvider } from '../database/types.ts';
import { SqliteDatabaseProvider } from '../database/sqliteProvider.ts';
import {
  SQLITE_MIGRATIONS,
  computeMigrationChecksum,
  runPendingMigrations,
} from '../database/versionedMigrations.ts';
import { classifyPasswordHashFormat } from '../middleware/authMiddleware.ts';
import { ensureEnterpriseRbacSeeded } from '../rbac/rbacSeedAndMigration.ts';
import { clearAuthorizationCache } from '../rbac/authorizationEngine.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import { appendAuditLog, createAuditCheckpoint, verifyAuditLedger } from './auditLedgerService.ts';

const REQUIRED_CORE_TABLES = [
  'users',
  'companies',
  'assets',
  'schema_migrations',
  'system_security_settings',
  'audit_logs',
  'user_sessions',
] as const;

const PRESERVED_CATALOG_TABLES = new Set(['backups']);
const SESSION_TABLES = new Set(['user_sessions']);
const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ARCHIVE_ENTRIES = 50_000;
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const STAGED_UPLOAD_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SAFE_UPLOAD_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

export function getMaxBackupUploadBytes(): number {
  const configuredMb = Number(process.env.INASSET_MAX_BACKUP_UPLOAD_MB || 512);
  const clampedMb = Number.isFinite(configuredMb)
    ? Math.max(1, Math.min(4096, configuredMb))
    : 512;
  return Math.floor(clampedMb * 1024 * 1024);
}

export function getMaxBackupUncompressedBytes(): number {
  const configuredMb = Number(process.env.INASSET_MAX_BACKUP_UNCOMPRESSED_MB || 2048);
  const clampedMb = Number.isFinite(configuredMb)
    ? Math.max(2, Math.min(16384, configuredMb))
    : 2048;
  return Math.floor(clampedMb * 1024 * 1024);
}

let restoreInProgress = false;

export interface RestoreSchedulerParticipant {
  name: string;
  isRunning: () => boolean;
  isTickInFlight: () => boolean;
  stop: () => void;
  start: () => void;
}

const schedulerParticipants = new Map<string, RestoreSchedulerParticipant>();

export function registerRestoreSchedulerParticipant(participant: RestoreSchedulerParticipant): void {
  schedulerParticipants.set(participant.name, participant);
}

export interface InterruptedRestoreMarker {
  startedAt: string;
  updatedAt: string;
  pid: number;
  backupId: number;
  backupFilename: string;
  backupFilePath?: string | null;
  docsDir?: string | null;
  includesDocuments?: boolean;
  dbCommitted?: boolean;
  priorMaintenanceMode?: number;
  phase:
    | 'PREPARING_SAFETY_SNAPSHOT'
    | 'APPLYING_DB_TRANSACTION'
    | 'VERIFYING_DATABASE'
    | 'SWAPPING_DOCUMENTS'
    | 'VERIFYING_CONSISTENCY'
    | 'ROLLING_BACK'
    | 'RECOVERING_ROLLBACK'
    | 'RECOVERING_FORWARD';
  safetyFilePath: string | null;
  docsBackupSwapDir: string | null;
  stagedDocsTempDir?: string | null;
  recoveryAttemptCount?: number;
}

const RESTORE_MARKER_FILENAME = '.restore-in-progress.json';

function resolveRestoreMarkerPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), RESTORE_MARKER_FILENAME);
}

function writeRestoreMarkerAtomic(dataDir: string, marker: InterruptedRestoreMarker): void {
  const markerPath = resolveRestoreMarkerPath(dataDir);
  const tmpPath = `${markerPath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(tmpPath, JSON.stringify(marker, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, markerPath);
}

export function getInterruptedRestoreMarker(dataDir: string): InterruptedRestoreMarker | null {
  const markerPath = resolveRestoreMarkerPath(dataDir);
  if (!fs.existsSync(markerPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(markerPath, 'utf8')) as InterruptedRestoreMarker;
  } catch {
    return {
      startedAt: 'unknown',
      updatedAt: 'unknown',
      pid: -1,
      backupId: -1,
      backupFilename: 'unreadable_marker',
      backupFilePath: null,
      docsDir: null,
      priorMaintenanceMode: 0,
      phase: 'APPLYING_DB_TRANSACTION',
      safetyFilePath: null,
      docsBackupSwapDir: null,
    };
  }
}

export function hasInterruptedRestore(dataDir: string): boolean {
  return getInterruptedRestoreMarker(dataDir) !== null;
}

export function clearInterruptedRestoreMarker(dataDir: string): boolean {
  const markerPath = resolveRestoreMarkerPath(dataDir);
  if (!fs.existsSync(markerPath)) return false;
  fs.unlinkSync(markerPath);
  return true;
}

export async function waitForSchedulersToDrain(waitTimeoutMs = 5000): Promise<{ drained: boolean; active: string[] }> {
  const deadline = Date.now() + Math.max(50, waitTimeoutMs);
  while (Date.now() < deadline) {
    const active = Array.from(schedulerParticipants.values())
      .filter((p) => p.isTickInFlight())
      .map((p) => p.name);
    if (active.length === 0) {
      return { drained: true, active: [] };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const active = Array.from(schedulerParticipants.values())
    .filter((p) => p.isTickInFlight())
    .map((p) => p.name);
  return { drained: active.length === 0, active };
}

export async function suspendRegisteredSchedulers(waitTimeoutMs = 5000): Promise<string[]> {
  const suspended: string[] = [];
  for (const participant of schedulerParticipants.values()) {
    if (participant.isRunning()) {
      participant.stop();
      suspended.push(participant.name);
    }
  }
  await waitForSchedulersToDrain(waitTimeoutMs);
  return suspended;
}

export function resumeRegisteredSchedulers(names?: string[]): void {
  const targets = names && names.length > 0 ? names : Array.from(schedulerParticipants.keys());
  for (const name of targets) {
    const participant = schedulerParticipants.get(name);
    if (participant && !participant.isRunning()) {
      try {
        participant.start();
      } catch {
        // Non-fatal
      }
    }
  }
}

export function resumeAllRegisteredSchedulers(): string[] {
  const resumed: string[] = [];
  for (const participant of schedulerParticipants.values()) {
    if (!participant.isRunning()) {
      participant.start();
      resumed.push(participant.name);
    }
  }
  return resumed;
}

export interface RestoreTestHooks {
  beforeCommit?: () => void | Promise<void>;
  afterDbCommitBeforeDocsSwap?: () => void | Promise<void>;
  simulateProcessCrashAfterDbCommit?: boolean;
  simulateCrashBeforeMarkerAfterDbCommit?: boolean;
  simulateCrashDuringDocsRename?: boolean;
  simulateCrashBeforeFinalConsistencyCheck?: boolean;
  simulateCrashDuringRecovery?: 'AFTER_DB_ROLLBACK_BEFORE_DOCS' | 'AFTER_DOCS_SWAP_BEFORE_VERIFY' | null;
}

let activeTestHooks: RestoreTestHooks | null = null;

export function setRestoreTestHooksForTests(hooks: RestoreTestHooks | null): void {
  if (
    process.env.NODE_ENV !== 'test' &&
    process.env.INASSET_ENABLE_RESTORE_TEST_HOOKS !== 'true'
  ) {
    throw new Error('Restore test hooks may only be configured in test environments.');
  }
  activeTestHooks = hooks;
}

export function isRestoreInProgress(): boolean {
  return restoreInProgress;
}

const INTERRUPTED_RESTORE_ALLOWED_PATHS = new Set([
  '/health',
  '/api/health',
  '/auth/login',
  '/api/auth/login',
  '/auth/me',
  '/api/auth/me',
  '/auth/logout',
  '/api/auth/logout',
  '/admin/backups/recovery-status',
  '/api/admin/backups/recovery-status',
  '/admin/backups/recovery-reconcile',
  '/api/admin/backups/recovery-reconcile',
  '/admin/backups/attachment-consistency',
  '/api/admin/backups/attachment-consistency',
]);

export function isInterruptedRestoreRecoveryPath(reqPath: string): boolean {
  if (INTERRUPTED_RESTORE_ALLOWED_PATHS.has(reqPath)) return true;
  if (
    reqPath === '/provisioning' ||
    reqPath.startsWith('/provisioning/') ||
    reqPath === '/api/provisioning' ||
    reqPath.startsWith('/api/provisioning/')
  ) {
    return true;
  }
  return false;
}

export function createRestoreLockMiddleware(resolveDataDir?: () => string | null) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (restoreInProgress) {
      if (req.path === '/health' || req.path === '/api/health') {
        return next();
      }
      return res.status(503).json({
        success: false,
        error: 'System maintenance in progress: point-in-time database restore is executing. Retry shortly.',
        code: 'RESTORE_IN_PROGRESS',
      });
    }

    const dataDir = resolveDataDir ? resolveDataDir() : null;
    if (dataDir) {
      const marker = getInterruptedRestoreMarker(dataDir);
      if (marker) {
        if (isInterruptedRestoreRecoveryPath(req.path)) {
          return next();
        }
        return res.status(503).json({
          success: false,
          error:
            'System maintenance mode active: an interrupted point-in-time restore was detected. An Administrator must reconcile recovery (rollback or complete forward) before business operations resume.',
          code: 'INTERRUPTED_RESTORE_RECOVERY_REQUIRED',
          interruptedRestore: {
            backupId: marker.backupId,
            backupFilename: marker.backupFilename,
            phase: marker.phase,
            startedAt: marker.startedAt,
            updatedAt: marker.updatedAt,
            hasSafetySnapshot: Boolean(marker.safetyFilePath && fs.existsSync(marker.safetyFilePath)),
            hasDocsRollbackCopy: Boolean(marker.docsBackupSwapDir && fs.existsSync(marker.docsBackupSwapDir)),
          },
        });
      }
    }

    return next();
  };
}

export class RestoreFailureError extends HttpError {
  public readonly code: string;
  public readonly rolledBack: boolean;
  public readonly safetyBackupId?: number | null;
  public readonly safetyFileName?: string | null;

  constructor(
    status: number,
    message: string,
    opts: {
      code: string;
      rolledBack: boolean;
      safetyBackupId?: number | null;
      safetyFileName?: string | null;
    }
  ) {
    super(status, message);
    this.code = opts.code;
    this.rolledBack = opts.rolledBack;
    this.safetyBackupId = opts.safetyBackupId;
    this.safetyFileName = opts.safetyFileName;
  }
}

export function resolveConfinedPath(baseDir: string, candidatePath: string, label: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!resolvedCandidate.startsWith(resolvedBase + path.sep)) {
    throw new HttpError(400, `Invalid ${label} path outside permitted storage directory.`);
  }
  return resolvedCandidate;
}

export function calculateFileSha256Raw(filePath: string): string {
  // A-08: hash in 1 MB chunks so large archives are never loaded into memory in one piece
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** A-08: streaming, non-blocking SHA-256 for request handlers (backup download and listing checks). */
export function calculateFileSha256Async(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (data) => hash.update(data));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function timingSafeHexMatch(actualHex: string, expectedHex: string): boolean {
  const a = String(actualHex || '').trim().toLowerCase();
  const b = String(expectedHex || '').trim().toLowerCase();
  if (!a || !b || a.length !== b.length || !/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function escapeSqlitePathLiteral(filePath: string): string {
  return filePath.replace(/'/g, "''");
}

function assertExplicitIntegrityOk(rows: Array<Record<string, any>>, contextLabel: string): void {
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error(
      `${contextLabel}: PRAGMA integrity_check did not return a single 'ok' result (received ${rows?.length ?? 0} rows).`
    );
  }
  const value = rows[0]?.integrity_check;
  if (typeof value !== 'string' || value.toLowerCase() !== 'ok') {
    throw new Error(`${contextLabel}: PRAGMA integrity_check failed (${String(value ?? 'empty')}).`);
  }
}

function assertZeroForeignKeyViolations(rows: Array<Record<string, any>>, contextLabel: string): void {
  if (!Array.isArray(rows) || rows.length > 0) {
    throw new Error(
      `${contextLabel}: PRAGMA foreign_key_check detected ${rows?.length ?? 'unknown'} referential integrity violation(s).`
    );
  }
}

function detectBackupFormat(filePath: string): 'sqlite' | 'tar_gz' | 'unknown' {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead >= 16 && header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
      return 'sqlite';
    }
    if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
      return 'tar_gz';
    }
    return 'unknown';
  } finally {
    fs.closeSync(fd);
  }
}

function parseTarVerboseDeclaredSizeBytes(verboseLine: string): number {
  // GNU tar -tzvf:  -rw-r--r-- user/group     12345 2026-12-08 01:02 path
  // BSD tar -tzvf:  -rw-r--r--  0 user group  12345 Dec  8 01:02 path
  const match = verboseLine.match(/^[a-zA-Z-]{10}\s+(?:\d+\s+)?\S+(?:\s+\S+)?\s+(\d+)\s+/);
  if (!match) return 0;
  const size = Number(match[1]);
  return Number.isFinite(size) && size >= 0 ? size : 0;
}

async function validateGzipStreamBounded(archivePath: string, maxUncompressedBytes: number): Promise<void> {
  // Enforce a hard decompressed-size ceiling BEFORE invoking tar so decompression bombs or deceptive
  // gzip streams are aborted deterministically. Audit A-08: streamed, so the archive is never held in
  // memory and the event loop keeps serving other users while large backups are checked.
  const tarOverheadSlack = 16 * 1024 * 1024;
  const hardOutputCeiling = maxUncompressedBytes + tarOverheadSlack;
  const tooLarge = () =>
    new HttpError(
      400,
      `Unsafe backup archive rejected: decompressed gzip stream exceeds maximum extraction limit (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB; possible decompression bomb).`
    );
  await new Promise<void>((resolve, reject) => {
    let inflatedBytes = 0;
    let settled = false;
    const source = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      if (!err) return resolve();
      if (err instanceof HttpError) return reject(err);
      reject(
        new HttpError(
          400,
          `Backup archive is corrupted or not a valid gzip stream: ${(err as any)?.message || 'gunzip validation failed'}`
        )
      );
    };
    gunzip.on('data', (chunk: Buffer) => {
      inflatedBytes += chunk.length;
      if (inflatedBytes > hardOutputCeiling) finish(tooLarge());
    });
    gunzip.on('end', () => finish());
    gunzip.on('error', finish);
    source.on('error', finish);
    source.pipe(gunzip);
  });
}

function runTar(args: string[], opts: { capture?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    child_process.execFile(
      'tar',
      args,
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(opts.capture ? String(stdout) : ''))
    );
  });
}

async function inspectAndExtractTarGzSafely(archivePath: string, extractDir: string): Promise<void> {
  const resolvedExtract = path.resolve(extractDir);
  const maxCompressedBytes = getMaxBackupUploadBytes();
  const maxUncompressedBytes = getMaxBackupUncompressedBytes();

  const archiveStat = fs.statSync(archivePath);
  if (archiveStat.size > maxCompressedBytes) {
    throw new HttpError(
      413,
      `Backup archive exceeds maximum permitted compressed size (${Math.round(maxCompressedBytes / (1024 * 1024))} MB).`
    );
  }

  await validateGzipStreamBounded(archivePath, maxUncompressedBytes);

  let verboseListing = '';
  let plainListing = '';
  try {
    verboseListing = await runTar(['-tzvf', archivePath], { capture: true });
    plainListing = await runTar(['-tzf', archivePath], { capture: true });
  } catch (err: any) {
    throw new HttpError(
      400,
      `Backup archive is corrupted or not a valid gzip tar archive: ${err?.message || 'tar inspection failed'}`
    );
  }

  const verboseLines = verboseListing
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  const plainEntries = plainListing
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);

  if (plainEntries.length === 0) {
    throw new HttpError(400, 'Backup archive is empty and cannot be restored.');
  }
  if (plainEntries.length > MAX_ARCHIVE_ENTRIES) {
    throw new HttpError(400, `Backup archive exceeds maximum permitted entry count (${MAX_ARCHIVE_ENTRIES}).`);
  }

  let declaredTotalUncompressed = 0;
  for (const line of verboseLines) {
    const typeChar = line[0];
    // Allow ONLY regular files ('-') and directories ('d'). Reject symlinks ('l'), hardlinks ('h'), devices, FIFOs.
    if (typeChar !== '-' && typeChar !== 'd') {
      throw new HttpError(
        400,
        `Unsafe backup archive rejected: contains disallowed tar entry type '${typeChar}'.`
      );
    }
    if (typeChar === '-') {
      declaredTotalUncompressed += parseTarVerboseDeclaredSizeBytes(line);
      if (declaredTotalUncompressed > maxUncompressedBytes) {
        throw new HttpError(
          400,
          `Unsafe backup archive rejected: declared uncompressed size exceeds maximum extraction limit (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB; possible decompression bomb).`
        );
      }
    }
  }

  for (const rawEntry of plainEntries) {
    if (rawEntry.includes('\0')) {
      throw new HttpError(400, 'Unsafe backup archive rejected: entry contains NUL byte.');
    }
    const normalizedSlashes = rawEntry.replace(/\\/g, '/');
    if (
      normalizedSlashes.startsWith('/') ||
      /^[A-Za-z]:/.test(normalizedSlashes)
    ) {
      throw new HttpError(400, `Unsafe backup archive rejected: absolute path entry "${rawEntry}".`);
    }
    const segments = normalizedSlashes.split('/').filter((s) => s.length > 0);
    if (segments.some((seg) => seg === '..')) {
      throw new HttpError(400, `Unsafe backup archive rejected: path traversal entry "${rawEntry}".`);
    }
    const targetPath = path.resolve(resolvedExtract, normalizedSlashes);
    if (targetPath !== resolvedExtract && !targetPath.startsWith(resolvedExtract + path.sep)) {
      throw new HttpError(400, `Unsafe backup archive rejected: entry escapes staging root "${rawEntry}".`);
    }
  }

  try {
    await runTar(['-xzf', archivePath, '-C', resolvedExtract]);
  } catch (err: any) {
    throw new HttpError(400, `Failed to extract backup archive into staging directory: ${err?.message || 'extract error'}`);
  }

  // Post-extraction verification: ensure zero symlinks, strict confinement, and actual uncompressed byte ceiling
  let actualExtractedBytes = 0;
  const realRoot = fs.realpathSync(resolvedExtract);
  const walkVerify = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
        throw new HttpError(400, 'Unsafe backup archive rejected: extracted symlink detected.');
      }
      const realFull = fs.realpathSync(fullPath);
      if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) {
        throw new HttpError(400, 'Unsafe backup archive rejected: extracted file escapes staging boundary.');
      }
      if (lstat.isDirectory()) {
        walkVerify(fullPath);
      } else if (lstat.isFile()) {
        actualExtractedBytes += lstat.size;
        if (actualExtractedBytes > maxUncompressedBytes) {
          throw new HttpError(
            400,
            `Unsafe backup archive rejected: extracted payload exceeds maximum uncompressed size limit (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB; possible decompression bomb).`
          );
        }
      }
    }
  };
  walkVerify(resolvedExtract);
}

interface StagedBackupPayload {
  format: 'sqlite' | 'tar_gz';
  stagedDbPath: string;
  stagedDocsDir: string | null;
  stagedAuditCheckpointPath: string | null;
  stageRootDir: string;
  manifest?: Record<string, any> | null;
}

async function stageBackupPayload(backupFilePath: string, docsDirName: string): Promise<StagedBackupPayload> {
  const format = detectBackupFormat(backupFilePath);
  if (format === 'unknown') {
    throw new HttpError(
      400,
      'Backup archive format unrecognized or corrupted. Expected a valid SQLite snapshot or .inasset-backup archive.'
    );
  }

  const stageRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inasset-restore-stage-'));
  try {
    fs.chmodSync(stageRootDir, 0o700);
  } catch {
    // Non-POSIX filesystems
  }

  try {
    if (format === 'sqlite') {
      const stagedDbPath = path.join(stageRootDir, 'staged_restore.db');
      fs.copyFileSync(backupFilePath, stagedDbPath);
      return { format, stagedDbPath, stagedDocsDir: null, stagedAuditCheckpointPath: null, stageRootDir };
    }

    const extractDir = path.join(stageRootDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
    await inspectAndExtractTarGzSafely(backupFilePath, extractDir);

    const topLevelEntries = fs.readdirSync(extractDir, { withFileTypes: true });
    const dbCandidates = topLevelEntries
      .filter((e) => e.isFile() && /\.(db|inasset-db|sqlite|sqlite3)$/i.test(e.name))
      .map((e) => path.join(extractDir, e.name));

    if (dbCandidates.length !== 1) {
      throw new HttpError(
        400,
        `Invalid .inasset-backup archive: expected exactly 1 SQLite database snapshot at archive root, found ${dbCandidates.length}.`
      );
    }

    const stagedDbPath = dbCandidates[0];
    if (detectBackupFormat(stagedDbPath) !== 'sqlite') {
      throw new HttpError(400, 'Invalid .inasset-backup archive: embedded database file is not a valid SQLite 3 database.');
    }

    const candidateDocsDir = path.join(extractDir, docsDirName);
    const stagedDocsDir =
      fs.existsSync(candidateDocsDir) && fs.lstatSync(candidateDocsDir).isDirectory()
        ? candidateDocsDir
        : null;

    // Validate archive manifest when present (JSON schema, embedded DB filename, embedded DB SHA-256, document presence)
    const manifestCandidates = topLevelEntries
      .filter((e) => e.isFile() && /^manifest.*\.json$/i.test(e.name))
      .map((e) => path.join(extractDir, e.name));

    if (manifestCandidates.length > 1) {
      throw new HttpError(400, 'Invalid .inasset-backup archive: multiple manifest JSON files found at archive root.');
    }
    let manifestObj: Record<string, any> | null = null;
    if (manifestCandidates.length === 1) {
      let parsedManifest: Record<string, any>;
      try {
        parsedManifest = JSON.parse(fs.readFileSync(manifestCandidates[0], 'utf8'));
      } catch {
        throw new HttpError(400, 'Invalid .inasset-backup archive: manifest JSON is malformed.');
      }
      if (!parsedManifest || typeof parsedManifest !== 'object' || Array.isArray(parsedManifest)) {
        throw new HttpError(400, 'Invalid .inasset-backup archive: manifest payload must be a JSON object.');
      }
      manifestObj = parsedManifest;
      if (typeof parsedManifest.db_filename === 'string' && parsedManifest.db_filename.trim()) {
        if (path.basename(stagedDbPath) !== path.basename(parsedManifest.db_filename)) {
          throw new HttpError(
            400,
            `Invalid .inasset-backup archive: manifest db_filename "${parsedManifest.db_filename}" does not match embedded database "${path.basename(stagedDbPath)}".`
          );
        }
      }
      if (typeof parsedManifest.db_sha256 === 'string' && parsedManifest.db_sha256.trim()) {
        const embeddedDbSha256 = await calculateFileSha256Async(stagedDbPath);
        if (!timingSafeHexMatch(embeddedDbSha256, parsedManifest.db_sha256)) {
          throw new HttpError(
            400,
            'Backup archive manifest verification failed: embedded SQLite database SHA-256 does not match manifest db_sha256.'
          );
        }
      }
      if (parsedManifest.includes_documents === true && !stagedDocsDir) {
        throw new HttpError(
          400,
          `Invalid .inasset-backup archive: manifest declares includes_documents=true but "${docsDirName}/" is absent.`
        );
      }
      if (
        parsedManifest.document_checksums &&
        typeof parsedManifest.document_checksums === 'object' &&
        !Array.isArray(parsedManifest.document_checksums)
      ) {
        if (!stagedDocsDir) {
          throw new HttpError(
            400,
            'Invalid .inasset-backup archive: manifest contains document_checksums but documents directory is absent.'
          );
        }
        const resolvedStagedDocs = path.resolve(stagedDocsDir);
        for (const [relPath, expectedDocSha] of Object.entries(
          parsedManifest.document_checksums as Record<string, unknown>
        )) {
          if (typeof expectedDocSha !== 'string' || !expectedDocSha.trim()) continue;
          const cleanRel = relPath.replace(/\\/g, '/');
          if (cleanRel.startsWith('/') || cleanRel.includes('..') || cleanRel.includes('\0')) {
            throw new HttpError(400, `Invalid .inasset-backup manifest: unsafe document path "${relPath}".`);
          }
          const docFilePath = path.resolve(resolvedStagedDocs, cleanRel);
          if (!docFilePath.startsWith(resolvedStagedDocs + path.sep) || !fs.existsSync(docFilePath)) {
            throw new HttpError(
              400,
              `Backup archive attachment manifest mismatch: declared file "${cleanRel}" is missing from archive.`
            );
          }
          const actualDocSha = await calculateFileSha256Async(docFilePath);
          if (!timingSafeHexMatch(actualDocSha, expectedDocSha)) {
            throw new HttpError(
              400,
              `Backup archive attachment checksum mismatch for "${cleanRel}". Archive may be corrupted or tampered.`
            );
          }
        }
      }
      if (typeof parsedManifest.audit_checkpoint_sha256 === 'string' && parsedManifest.audit_checkpoint_sha256.trim()) {
        const candidateCp = path.join(extractDir, 'audit-ledger-checkpoints.json');
        if (!fs.existsSync(candidateCp) || !fs.lstatSync(candidateCp).isFile()) {
          throw new HttpError(
            400,
            'Backup archive manifest declares audit_checkpoint_sha256 but audit-ledger-checkpoints.json is absent.'
          );
        }
        const actualCpSha = await calculateFileSha256Async(candidateCp);
        if (!timingSafeHexMatch(actualCpSha, parsedManifest.audit_checkpoint_sha256)) {
          throw new HttpError(
            400,
            'Backup archive audit checkpoint checksum mismatch. Archive may be corrupted or tampered.'
          );
        }
      }
    }

    const candidateCheckpointPath = path.join(extractDir, 'audit-ledger-checkpoints.json');
    const stagedAuditCheckpointPath =
      fs.existsSync(candidateCheckpointPath) && fs.lstatSync(candidateCheckpointPath).isFile()
        ? candidateCheckpointPath
        : null;

    return {
      format,
      stagedDbPath,
      stagedDocsDir,
      stagedAuditCheckpointPath,
      stageRootDir,
      manifest: manifestObj,
    };
  } catch (err) {
    fs.rmSync(stageRootDir, { recursive: true, force: true });
    throw err;
  }
}

interface ValidatedStagedTablePlan {
  tableName: string;
  columns: string[];
}

async function validateStagedDatabaseAndBuildPlan(
  stagedDbPath: string,
  liveDb: IDatabaseProvider,
  options?: { allowStageMigrationUpgrade?: boolean }
): Promise<{
  stagedDb: DatabaseSync;
  tablePlans: ValidatedStagedTablePlan[];
  liveRestorableTables: string[];
  migrationsUpgraded: string[];
  legacyCredentialsQuarantined: number;
}> {
  const allowStageMigrationUpgrade = options?.allowStageMigrationUpgrade !== false;
  let migrationsUpgraded: string[] = [];
  let legacyCredentialsQuarantined = 0;

  // Step A: Initial read-only integrity, FK, core-table & migration checksum inspection
  {
    let preDb: DatabaseSync;
    try {
      preDb = new DatabaseSync(stagedDbPath, { readOnly: true });
    } catch (err: any) {
      throw new HttpError(400, `Staged backup database could not be opened: ${err?.message || 'corrupt SQLite file'}`);
    }

    let needsMigrationUpgrade = false;
    try {
      const integrityRows = preDb.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
      assertExplicitIntegrityOk(integrityRows, 'Staged backup validation');

      const fkRows = preDb.prepare('PRAGMA foreign_key_check;').all() as Array<Record<string, any>>;
      assertZeroForeignKeyViolations(fkRows, 'Staged backup validation');

      const stagedTablesRaw = preDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
        .all() as Array<{ name: string }>;
      const stagedTableSet = new Set(stagedTablesRaw.map((t) => t.name));

      for (const reqTable of REQUIRED_CORE_TABLES) {
        if (!stagedTableSet.has(reqTable)) {
          throw new HttpError(
            400,
            `Staged backup database is missing required core table "${reqTable}" and cannot be restored.`
          );
        }
      }

      // Verify historical migration checksums and detect older supported backups needing staged upgrade
      const recordedMigrations = preDb
        .prepare('SELECT version, name, checksum_sha256 FROM schema_migrations ORDER BY version ASC')
        .all() as Array<{ version: string; name: string; checksum_sha256: string }>;

      const knownByVersion = new Map(SQLITE_MIGRATIONS.map((m) => [m.version, m]));
      const recordedVersions = new Set<string>();
      for (const rec of recordedMigrations) {
        recordedVersions.add(rec.version);
        const def = knownByVersion.get(rec.version);
        if (!def) {
          throw new HttpError(
            400,
            `Staged backup contains unrecognized or newer migration version "${rec.version}" that cannot be restored safely.`
          );
        }
        const expectedChecksum = computeMigrationChecksum(def);
        const accepted = new Set([expectedChecksum, ...(def.acceptedLegacyChecksums || [])]);
        if (!accepted.has(rec.checksum_sha256)) {
          throw new HttpError(
            400,
            `Staged backup migration checksum mismatch for version "${rec.version}"; archive schema appears tampered.`
          );
        }
      }

      needsMigrationUpgrade = SQLITE_MIGRATIONS.some((m) => !recordedVersions.has(m.version));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, (err as any)?.message || 'Staged backup validation failed.');
    } finally {
      try {
        preDb.close();
      } catch {}
    }

    // Step B: Upgrade older supported backup snapshots in-place inside isolated staging temp file
    if (needsMigrationUpgrade && allowStageMigrationUpgrade) {
      const rwDb = new DatabaseSync(stagedDbPath);
      rwDb.exec('PRAGMA foreign_keys = ON;');
      const stagedProvider = new SqliteDatabaseProvider(rwDb, stagedDbPath, true);
      try {
        const upgradeRes = await runPendingMigrations(stagedProvider, {
          appliedBy: 'restore_stage_upgrade',
        });
        migrationsUpgraded = upgradeRes.applied;
        // When upgrading pre-Wave-2 backups through 2026.11.008, seed Enterprise RBAC tables
        // and conservatively migrate legacy users so administrators are never locked out post-restore.
        await ensureEnterpriseRbacSeeded(stagedProvider);
        const postUpgradeIntegrity = rwDb.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
        assertExplicitIntegrityOk(postUpgradeIntegrity, 'Staged backup migration upgrade');
        const postUpgradeFk = rwDb.prepare('PRAGMA foreign_key_check;').all() as Array<Record<string, any>>;
        assertZeroForeignKeyViolations(postUpgradeFk, 'Staged backup migration upgrade');
      } catch (upgradeErr: any) {
        throw new HttpError(
          400,
          `Older backup snapshot failed staged schema migration upgrade: ${upgradeErr?.message || 'migration error'}`
        );
      } finally {
        await stagedProvider.close();
      }
    }

    // Step C: Sanitize/quarantine any restored legacy non-scrypt local password hashes in isolated staging DB
    if (allowStageMigrationUpgrade) {
      const rwDb = new DatabaseSync(stagedDbPath);
      rwDb.exec('PRAGMA foreign_keys = ON;');
      try {
        const users = rwDb
          .prepare('SELECT id, auth_provider, password_hash, is_active FROM users')
          .all() as Array<{ id: number; auth_provider?: string | null; password_hash?: string | null; is_active: number }>;
        for (const u of users) {
          const provider = String(u.auth_provider || 'LOCAL').toUpperCase();
          if (provider !== 'LOCAL') continue;
          const format = classifyPasswordHashFormat(u.password_hash);
          if (format !== 'scrypt') {
            rwDb
              .prepare(
                "UPDATE users SET is_active = 0, password_hash = 'LOCKED_LEGACY_CREDENTIAL_RESET_REQUIRED' WHERE id = ?"
              )
              .run(u.id);
            legacyCredentialsQuarantined++;
          }
        }
      } finally {
        rwDb.close();
      }
    }
  }

  let stagedDb: DatabaseSync;
  try {
    stagedDb = new DatabaseSync(stagedDbPath, { readOnly: true });
  } catch (err: any) {
    throw new HttpError(400, `Staged backup database could not be opened: ${err?.message || 'corrupt SQLite file'}`);
  }

  try {
    // 1. Explicit SQLite integrity check (never default missing result to 'ok')
    const integrityRows = stagedDb.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
    assertExplicitIntegrityOk(integrityRows, 'Staged backup validation');

    // 2. Explicit foreign key integrity check on staged snapshot
    const fkRows = stagedDb.prepare('PRAGMA foreign_key_check;').all() as Array<Record<string, any>>;
    assertZeroForeignKeyViolations(fkRows, 'Staged backup validation');

    // 3. Required core tables must exist
    const stagedTablesRaw = stagedDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    const stagedTableNames = stagedTablesRaw.map((t) => t.name);
    const stagedTableSet = new Set(stagedTableNames);

    for (const reqTable of REQUIRED_CORE_TABLES) {
      if (!stagedTableSet.has(reqTable)) {
        throw new HttpError(
          400,
          `Staged backup database is missing required core table "${reqTable}" and cannot be restored.`
        );
      }
    }

    // 4. Verify at least one active Administrator with a valid salted scrypt credential remains in the staged backup
    const activeAdmins = stagedDb
      .prepare("SELECT id, auth_provider, password_hash FROM users WHERE role_code = 'Administrator' AND is_active = 1")
      .all() as Array<{ id: number; auth_provider?: string | null; password_hash?: string | null }>;
    const hasValidActiveAdmin = activeAdmins.some((a) => {
      const provider = String(a.auth_provider || 'LOCAL').toUpperCase();
      if (provider !== 'LOCAL') return true;
      return classifyPasswordHashFormat(a.password_hash) === 'scrypt';
    });
    if (!hasValidActiveAdmin) {
      throw new HttpError(
        400,
        'Staged backup database contains no active Administrator account with valid hardened credentials; restore blocked to prevent lockout or legacy credential downgrade.'
      );
    }

    // 5. Verify schema compatibility against live database
    const liveTables = await liveDb.listTables();
    const liveTableSet = new Set(liveTables);
    const liveRestorableTables = liveTables.filter(
      (t) => SAFE_SQL_IDENTIFIER.test(t) && !PRESERVED_CATALOG_TABLES.has(t) && !SESSION_TABLES.has(t)
    );

    const tablePlans: ValidatedStagedTablePlan[] = [];
    for (const tableName of stagedTableNames) {
      if (PRESERVED_CATALOG_TABLES.has(tableName) || SESSION_TABLES.has(tableName)) {
        continue;
      }
      if (!SAFE_SQL_IDENTIFIER.test(tableName)) {
        throw new HttpError(400, `Staged backup contains unsafe SQL table identifier "${tableName}".`);
      }
      if (!liveTableSet.has(tableName)) {
        throw new HttpError(
          400,
          `Staged backup table "${tableName}" does not exist in active schema; restore aborted fail-closed.`
        );
      }

      const stagedCols = (stagedDb.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>).map(
        (c) => c.name
      );
      const liveCols = (
        await liveDb.queryAll<{ name: string }>(`PRAGMA table_info("${tableName}")`)
      ).map((c) => c.name);
      const liveColSet = new Set(liveCols);

      for (const col of stagedCols) {
        if (!SAFE_SQL_IDENTIFIER.test(col)) {
          throw new HttpError(400, `Staged backup contains unsafe column identifier "${tableName}.${col}".`);
        }
        if (!liveColSet.has(col)) {
          throw new HttpError(
            400,
            `Schema incompatibility detected: staged backup column "${tableName}.${col}" is absent from active database.`
          );
        }
      }

      tablePlans.push({ tableName, columns: stagedCols });
    }

    return {
      stagedDb,
      tablePlans,
      liveRestorableTables,
      migrationsUpgraded,
      legacyCredentialsQuarantined,
    };
  } catch (err) {
    try {
      stagedDb.close();
    } catch {}
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, (err as any)?.message || 'Staged backup validation failed.');
  }
}

async function applyDatabaseFromSnapshotTransactionally(params: {
  liveDb: IDatabaseProvider;
  sourceDb: DatabaseSync;
  tablePlans: ValidatedStagedTablePlan[];
  liveRestorableTables: string[];
  auditEvent?: {
    targetId: number;
    actorUserId: number;
    reason: string;
    eventType: string;
  };
  beforeCommitHook?: () => void | Promise<void>;
}): Promise<{ tablesRestored: number; rowsRestored: number }> {
  const { liveDb, sourceDb, tablePlans, liveRestorableTables, auditEvent, beforeCommitHook } = params;

  return liveDb.withTransaction(async (tx) => {
    // Keep foreign_keys ON while deferring enforcement to COMMIT so parent/child ordering is atomic
    // and any FK violation aborts COMMIT with an automatic rollback.
    await tx.execBatch('PRAGMA defer_foreign_keys = ON;');

    // Strictly invalidate ALL active & historical sessions — NEVER preserve sessions across restore!
    await tx.execute('DELETE FROM "user_sessions";');

    // Clear all restorable live tables inside the transaction (never before validation!)
    for (const liveTable of liveRestorableTables) {
      await tx.execute(`DELETE FROM "${liveTable}";`);
    }

    let tablesRestored = 0;
    let rowsRestored = 0;

    for (const plan of tablePlans) {
      const colListSql = plan.columns.map((c) => `"${c}"`).join(', ');
      const placeholders = plan.columns.map(() => '?').join(', ');
      const sourceRows = sourceDb
        .prepare(`SELECT ${colListSql} FROM "${plan.tableName}"`)
        .all() as Array<Record<string, any>>;

      const insertSql = `INSERT INTO "${plan.tableName}" (${colListSql}) VALUES (${placeholders})`;
      for (const row of sourceRows) {
        const values = plan.columns.map((c) => (row[c] === undefined ? null : row[c]));
        await tx.execute(insertSql, values);
        rowsRestored++;
      }
      tablesRestored++;
    }

    if (beforeCommitHook) {
      await beforeCommitHook();
    }

    // Explicit in-transaction FK verification before COMMIT
    const fkViolations = await tx.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
    assertZeroForeignKeyViolations(fkViolations, 'Pre-commit restore verification');

    if (auditEvent) {
      // Ensure actor_user_id exists in the restored users table before inserting audit_logs row (FK safety)
      const actorExists = await tx.queryOne<{ id: number }>(
        'SELECT id FROM users WHERE id = ?',
        [auditEvent.actorUserId]
      );
      await appendAuditLog(tx, {
        companyId: null,
        targetType: 'SYSTEM_RESTORE',
        targetId: auditEvent.targetId,
        eventType: auditEvent.eventType,
        actorUserId: actorExists ? auditEvent.actorUserId : null,
        reason: auditEvent.reason,
      });
    }

    return { tablesRestored, rowsRestored };
  });
}

async function copyDirectoryRecursive(srcDir: string, destDir: string): Promise<void> {
  await fs.promises.mkdir(destDir, { recursive: true });
  for (const entry of await fs.promises.readdir(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = await fs.promises.lstat(srcPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink during document restore: ${entry.name}`);
    }
    if (stat.isDirectory()) {
      await copyDirectoryRecursive(srcPath, destPath);
    } else if (stat.isFile()) {
      await fs.promises.copyFile(srcPath, destPath);
    }
  }
}

export interface SafeRestoreParams {
  activeDb: IDatabaseProvider;
  backupRecord: {
    id: number;
    filename: string;
    file_path: string;
    sha256_hash: string;
    includes_documents?: number;
  };
  actorUserId: number;
  backupsDir: string;
  docsDir: string;
}

export interface AttachmentConsistencyIssue {
  documentId: number;
  assetId: number;
  companyId: number;
  originalFilename: string;
  storageKey: string;
  storageSource: 'DATABASE_BLOB' | 'FILESYSTEM' | 'NONE';
  issueType: 'MISSING_FILE' | 'SIZE_MISMATCH' | 'CHECKSUM_MISMATCH';
  expectedSha256: string;
  actualSha256: string | null;
  expectedSizeBytes: number;
  actualSizeBytes: number | null;
}

export interface AttachmentConsistencyReport {
  checkedAt: string;
  consistent: boolean;
  totalActiveDocuments: number;
  verifiedCount: number;
  missingCount: number;
  corruptedCount: number;
  orphanedFilesystemFiles: string[];
  issues: AttachmentConsistencyIssue[];
}

export interface DeepBackupVerificationResult {
  verified: boolean;
  verificationClassification: 'VERIFIED_FULL' | 'VERIFIED_DB_ONLY' | 'FAILED';
  format: 'sqlite' | 'tar_gz' | 'unknown';
  fileSha256Match: boolean;
  expectedHash: string;
  actualHash: string;
  fileSize: number;
  manifestFormatVersion: number | null;
  dbIntegrityOk: boolean;
  foreignKeyViolations: number;
  includesDocuments: boolean;
  stagedDocumentFilesCount: number;
  documentCompleteness?: {
    dbReferencedCount: number;
    archivePresentCount: number;
    missingFromArchive: string[];
    orphanInArchive: string[];
    complete: boolean;
  };
  error: string | null;
  checkedAt: string;
}

export interface RecoveryLayerSeparationItem {
  layer: 'DATABASE' | 'ATTACHMENTS' | 'ENCRYPTED_CONFIGURATION' | 'INSTALLATION_STATE' | 'PROTECTED_KEY_BACKUP';
  label: string;
  includedInStandardBackup: boolean;
  presentOnDisk: boolean;
  artifactSummary: string;
  handlingGuidance: string;
}

export interface SafeRestoreResult {
  success: true;
  message: string;
  safetyBackupId: number | null;
  safetyFileName: string;
  integrityCheck: 'ok';
  foreignKeyViolations: 0;
  sessionsInvalidated: true;
  reauthenticationRequired: true;
  tablesRestored: number;
  rowsRestored: number;
  documentsRestored: boolean;
  backupFormat: 'sqlite' | 'tar_gz';
  migrationsUpgraded: string[];
  legacyCredentialsQuarantined: number;
  schedulersSuspendedAndResumed: string[];
  attachmentConsistency: AttachmentConsistencyReport;
  auditCheckpointStatus: {
    externalAnchorRestored: boolean;
    postRestoreCheckpointCreated: boolean;
    checkpointKeyMismatchWarning: string | null;
  };
}

export async function executeSafePointInTimeRestore(
  params: SafeRestoreParams
): Promise<SafeRestoreResult> {
  const { activeDb, backupRecord, actorUserId, backupsDir, docsDir } = params;

  if (activeDb.dialect !== 'sqlite') {
    throw new RestoreFailureError(
      501,
      'Local SQLite point-in-time restore is only available when SQLite is the active database engine. For Microsoft SQL Server, restore using SQL Server RESTORE DATABASE or managed cloud restore workflows.',
      { code: 'RESTORE_UNSUPPORTED_FOR_DIALECT', rolledBack: false }
    );
  }

  if (restoreInProgress) {
    throw new RestoreFailureError(
      409,
      'A point-in-time restore operation is already in progress. Concurrent restore requests are rejected.',
      { code: 'RESTORE_IN_PROGRESS', rolledBack: false }
    );
  }

  // 1. Validate backup archive path confinement, existence & SHA-256 BEFORE mutating anything
  const safeBackupPath = resolveConfinedPath(backupsDir, backupRecord.file_path, 'backup archive');
  if (!fs.existsSync(safeBackupPath)) {
    throw new HttpError(404, 'Target backup archive not found on disk.');
  }

  const actualSha256 = await calculateFileSha256Async(safeBackupPath);
  if (!timingSafeHexMatch(actualSha256, backupRecord.sha256_hash)) {
    throw new RestoreFailureError(
      400,
      'Backup archive integrity verification failed: SHA-256 checksum does not match registered digest. Restore aborted.',
      { code: 'BACKUP_CHECKSUM_MISMATCH', rolledBack: false }
    );
  }

  // 2. Stage and pre-validate archive + SQLite snapshot BEFORE acquiring maintenance lockout or modifying live DB
  const docsDirName = path.basename(path.resolve(docsDir));
  const stagedPayload = await stageBackupPayload(safeBackupPath, docsDirName);
  let stagedDb: DatabaseSync | null = null;

  const markerDataDir = path.dirname(path.resolve(backupsDir));
  const restoreStartedAt = new Date().toISOString();
  let safetyBackupId: number | null = null;
  let safetyFileName = '';
  let safetyFilePath = '';
  let priorMaintenanceMode = 0;
  let maintenanceModeModified = false;
  let dbCommitted = false;
  let docsBackupSwapDir: string | null = null;
  let stagedDocsTempDir: string | null = null;
  let docsSwapped = false;
  let suspendedSchedulers: string[] = [];
  let markerWritten = false;
  let keepMarkerForCrashSimulation = false;

  const updateMarker = (phase: InterruptedRestoreMarker['phase']) => {
    writeRestoreMarkerAtomic(markerDataDir, {
      startedAt: restoreStartedAt,
      updatedAt: new Date().toISOString(),
      pid: process.pid,
      backupId: Number(backupRecord.id),
      backupFilename: backupRecord.filename,
      backupFilePath: safeBackupPath,
      docsDir: path.resolve(docsDir),
      includesDocuments: Boolean(stagedPayload.stagedDocsDir),
      dbCommitted,
      priorMaintenanceMode,
      phase,
      safetyFilePath: safetyFilePath || null,
      docsBackupSwapDir,
      stagedDocsTempDir,
      recoveryAttemptCount: 0,
    });
    markerWritten = true;
  };

  try {
    const validated = await validateStagedDatabaseAndBuildPlan(stagedPayload.stagedDbPath, activeDb);
    stagedDb = validated.stagedDb;

    // 3. Acquire exclusive in-process restore lock, suspend background schedulers & enable maintenance mode
    restoreInProgress = true;
    suspendedSchedulers = await suspendRegisteredSchedulers();
    updateMarker('PREPARING_SAFETY_SNAPSHOT');

    const currentSettings = await activeDb.queryOne<{ emergency_maintenance_mode?: number }>(
      'SELECT emergency_maintenance_mode FROM system_security_settings WHERE id = 1'
    );
    priorMaintenanceMode = Number(currentSettings?.emergency_maintenance_mode ?? 0);
    if (priorMaintenanceMode !== 1) {
      await activeDb.execute(
        'UPDATE system_security_settings SET emergency_maintenance_mode = 1, updated_at = ? WHERE id = 1',
        [new Date().toISOString()]
      );
      maintenanceModeModified = true;
    }

    // 4. Mandatory Pre-Restore Safety Snapshot (verified with explicit PRAGMA integrity_check === 'ok')
    if (!fs.existsSync(backupsDir)) {
      fs.mkdirSync(backupsDir, { recursive: true });
    }
    const safetyTimestamp = new Date().toISOString().replace(/[:.]/g, '-');
    safetyFileName = `PRE_RESTORE_SAFETY_${safetyTimestamp}_${crypto.randomBytes(3).toString('hex')}.inasset-db`;
    safetyFilePath = resolveConfinedPath(backupsDir, path.resolve(backupsDir, safetyFileName), 'safety snapshot');

    await activeDb.execute(`VACUUM INTO '${escapeSqlitePathLiteral(safetyFilePath)}';`);

    // Explicitly validate the pre-restore safety snapshot before modifying live DB
    const safetyVerifyDb = new DatabaseSync(safetyFilePath, { readOnly: true });
    try {
      const safetyIntegrity = safetyVerifyDb.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
      assertExplicitIntegrityOk(safetyIntegrity, 'Pre-restore safety snapshot verification');
    } finally {
      safetyVerifyDb.close();
    }

    const safetyStats = fs.statSync(safetyFilePath);
    const safetyHash = await calculateFileSha256Async(safetyFilePath);

    const actorRowBeforeRestore =
      Number.isInteger(actorUserId) && actorUserId > 0
        ? await activeDb.queryOne<{ id: number }>('SELECT id FROM users WHERE id = ?', [actorUserId])
        : null;
    const safePreRestoreActorId = actorRowBeforeRestore ? actorUserId : null;

    safetyBackupId = await activeDb.executeInsert(
      `INSERT INTO backups (
         filename, file_path, file_size_bytes, sha256_hash, backup_type,
         scope, includes_documents, notes, created_by_user_id, created_at, status
       ) VALUES (?, ?, ?, ?, 'SAFETY_SNAPSHOT', 'FULL', 0, ?, ?, ?, 'COMPLETED')`,
      [
        safetyFileName,
        safetyFilePath,
        safetyStats.size,
        safetyHash,
        `Automated pre-restore safety snapshot created prior to restoring backup #${Number(backupRecord.id)} (${backupRecord.filename})`,
        safePreRestoreActorId,
        new Date().toISOString(),
      ]
    );

    // 5. Execute single atomic database transaction applying staged snapshot + clearing ALL sessions
    updateMarker('APPLYING_DB_TRANSACTION');
    const applyStats = await applyDatabaseFromSnapshotTransactionally({
      liveDb: activeDb,
      sourceDb: stagedDb,
      tablePlans: validated.tablePlans,
      liveRestorableTables: validated.liveRestorableTables,
      auditEvent: {
        targetId: Number(backupRecord.id),
        actorUserId,
        eventType: 'RESTORE_EXECUTED',
        reason: `Verified point-in-time restore executed for ${backupRecord.filename}. Pre-restore safety snapshot #${safetyBackupId} created; all active sessions invalidated.`,
      },
      beforeCommitHook: activeTestHooks?.beforeCommit,
    });
    dbCommitted = true;

    if (activeTestHooks?.simulateCrashBeforeMarkerAfterDbCommit) {
      keepMarkerForCrashSimulation = true;
      throw new RestoreFailureError(
        500,
        'Simulated abrupt process termination immediately after database commit before marker update.',
        { code: 'SIMULATED_PROCESS_CRASH', rolledBack: false, safetyBackupId, safetyFileName }
      );
    }

    // 6. Post-restore explicit verification (NEVER default missing result to 'ok')
    updateMarker('VERIFYING_DATABASE');
    const postIntegrity = await activeDb.queryAll<Record<string, any>>('PRAGMA integrity_check;');
    assertExplicitIntegrityOk(postIntegrity, 'Post-restore database verification');

    const postFk = await activeDb.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
    assertZeroForeignKeyViolations(postFk, 'Post-restore database verification');

    const remainingSessions = await activeDb.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM user_sessions WHERE revoked_at IS NULL'
    );
    if (Number(remainingSessions?.cnt ?? 0) !== 0) {
      throw new Error('Post-restore session invalidation check failed: active sessions still remain.');
    }

    if (activeTestHooks?.simulateProcessCrashAfterDbCommit) {
      updateMarker('SWAPPING_DOCUMENTS');
      keepMarkerForCrashSimulation = true;
      throw new RestoreFailureError(
        500,
        'Simulated abrupt process termination after database commit before document swap.',
        { code: 'SIMULATED_PROCESS_CRASH', rolledBack: false, safetyBackupId, safetyFileName }
      );
    }

    if (activeTestHooks?.afterDbCommitBeforeDocsSwap) {
      await activeTestHooks.afterDbCommitBeforeDocsSwap();
    }

    // 7. Recoverable attachment directory swap (persist rollback & staging paths BEFORE any irreversible rename!)
    let documentsRestored = false;
    if (stagedPayload.stagedDocsDir) {
      const resolvedDocsDir = path.resolve(docsDir);
      const docsParent = path.dirname(resolvedDocsDir);
      fs.mkdirSync(docsParent, { recursive: true });
      const stagingCopyNextToDocs = path.join(
        docsParent,
        `.inasset-docs-staged-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
      );
      await copyDirectoryRecursive(stagedPayload.stagedDocsDir, stagingCopyNextToDocs);
      stagedDocsTempDir = stagingCopyNextToDocs;

      const hasExistingDocsDir = fs.existsSync(resolvedDocsDir);
      if (hasExistingDocsDir) {
        docsBackupSwapDir = path.join(
          docsParent,
          `.inasset-docs-rollback-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
        );
      }

      // Persist durable recovery metadata BEFORE renaming the live documents directory
      updateMarker('SWAPPING_DOCUMENTS');

      if (hasExistingDocsDir && docsBackupSwapDir) {
        fs.renameSync(resolvedDocsDir, docsBackupSwapDir);
      }

      if (activeTestHooks?.simulateCrashDuringDocsRename) {
        keepMarkerForCrashSimulation = true;
        throw new RestoreFailureError(
          500,
          'Simulated abrupt process termination during attachment directory rename.',
          { code: 'SIMULATED_PROCESS_CRASH', rolledBack: false, safetyBackupId, safetyFileName }
        );
      }

      try {
        fs.renameSync(stagingCopyNextToDocs, resolvedDocsDir);
        stagedDocsTempDir = null;
        docsSwapped = true;
        documentsRestored = true;
      } catch (swapErr) {
        if (fs.existsSync(stagingCopyNextToDocs)) {
          fs.rmSync(stagingCopyNextToDocs, { recursive: true, force: true });
        }
        stagedDocsTempDir = null;
        throw swapErr;
      }
    }

    // 8. Final consistency verification BEFORE removing rollback artifacts or clearing the durable restore marker!
    updateMarker('VERIFYING_CONSISTENCY');

    if (activeTestHooks?.simulateCrashBeforeFinalConsistencyCheck) {
      keepMarkerForCrashSimulation = true;
      throw new RestoreFailureError(
        500,
        'Simulated abrupt process termination before final consistency validation.',
        { code: 'SIMULATED_PROCESS_CRASH', rolledBack: false, safetyBackupId, safetyFileName }
      );
    }

    const attachmentConsistency = await verifyAttachmentConsistency(activeDb, docsDir);
    if (
      stagedPayload.stagedDocsDir &&
      (attachmentConsistency.missingCount > 0 || attachmentConsistency.corruptedCount > 0)
    ) {
      throw new RestoreFailureError(
        500,
        `Post-restore attachment consistency verification failed (${attachmentConsistency.missingCount} missing, ${attachmentConsistency.corruptedCount} corrupted). Rolling back restore.`,
        {
          code: 'POST_RESTORE_ATTACHMENT_CONSISTENCY_FAILED',
          rolledBack: false,
          safetyBackupId,
          safetyFileName,
        }
      );
    }

    // Audit ledger external checkpoint continuity: preserve prior anchor as .pre-restore backup,
    // restore bundled checkpoint anchor when present, and emit a synchronized post-restore checkpoint.
    let auditCheckpointStatus: {
      externalAnchorRestored: boolean;
      postRestoreCheckpointCreated: boolean;
      checkpointKeyMismatchWarning: string | null;
    } = {
      externalAnchorRestored: false,
      postRestoreCheckpointCreated: false,
      checkpointKeyMismatchWarning: null,
    };
    try {
      const checkpointPath = resolveRuntimeStoragePaths(markerDataDir).auditCheckpointPath;
      if (stagedPayload.stagedAuditCheckpointPath && fs.existsSync(stagedPayload.stagedAuditCheckpointPath)) {
        fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
        if (fs.existsSync(checkpointPath)) {
          const preservedAnchorPath = `${checkpointPath}.pre-restore-${Date.now()}.bak`;
          fs.copyFileSync(checkpointPath, preservedAnchorPath);
        }
        const tmpAnchorPath = `${checkpointPath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
        fs.copyFileSync(stagedPayload.stagedAuditCheckpointPath, tmpAnchorPath);
        fs.renameSync(tmpAnchorPath, checkpointPath);
        auditCheckpointStatus.externalAnchorRestored = true;
      }
      const postRestoreActorRow =
        Number.isInteger(actorUserId) && actorUserId > 0
          ? await activeDb.queryOne<{ id: number }>('SELECT id FROM users WHERE id = ?', [actorUserId]).catch(() => null)
          : null;
      const createdCp = await createAuditCheckpoint(activeDb, {
        actorUserId: postRestoreActorRow ? Number(postRestoreActorRow.id) : null,
        options: { externalAnchorPath: checkpointPath },
      }).catch(() => null);
      auditCheckpointStatus.postRestoreCheckpointCreated = createdCp !== null;
      const verificationAfterRestore = await verifyAuditLedger(activeDb, {
        externalAnchorPath: checkpointPath,
      }).catch(() => null);
      const cpMismatchAnomaly = verificationAfterRestore?.anomalies.find(
        (a) => a.code === 'CHECKPOINT_SIGNATURE_INVALID' || a.code === 'EXTERNAL_ANCHOR_SIGNATURE_INVALID'
      );
      if (cpMismatchAnomaly) {
        auditCheckpointStatus.checkpointKeyMismatchWarning = cpMismatchAnomaly.message;
      }
    } catch (cpErr: any) {
      auditCheckpointStatus.checkpointKeyMismatchWarning =
        cpErr?.message || 'Audit checkpoint re-synchronization did not complete (Secret Vault or HMAC key unavailable).';
    }

    // Remove temporary rollback copy of old documents ONLY after ALL consistency checks succeeded
    if (docsBackupSwapDir && fs.existsSync(docsBackupSwapDir)) {
      fs.rmSync(docsBackupSwapDir, { recursive: true, force: true });
      docsBackupSwapDir = null;
    }

    if (markerWritten) {
      clearInterruptedRestoreMarker(markerDataDir);
      markerWritten = false;
    }

    return {
      success: true,
      message: `System successfully restored to snapshot "${backupRecord.filename}". All active sessions were invalidated and re-authentication is required. Pre-restore safety snapshot preserved as "${safetyFileName}".`,
      safetyBackupId,
      safetyFileName,
      integrityCheck: 'ok',
      foreignKeyViolations: 0,
      sessionsInvalidated: true,
      reauthenticationRequired: true,
      tablesRestored: applyStats.tablesRestored,
      rowsRestored: applyStats.rowsRestored,
      documentsRestored,
      backupFormat: stagedPayload.format,
      migrationsUpgraded: validated.migrationsUpgraded,
      legacyCredentialsQuarantined: validated.legacyCredentialsQuarantined,
      schedulersSuspendedAndResumed: suspendedSchedulers,
      attachmentConsistency,
      auditCheckpointStatus,
    };
  } catch (err: any) {
    if (keepMarkerForCrashSimulation) {
      throw err;
    }

    let rolledBack = false;
    if (markerWritten) {
      try {
        updateMarker('ROLLING_BACK');
      } catch {}
    }

    // Roll back documents if they were swapped
    if (docsBackupSwapDir && fs.existsSync(docsBackupSwapDir)) {
      try {
        const resolvedDocsDir = path.resolve(docsDir);
        if (docsSwapped && fs.existsSync(resolvedDocsDir)) {
          fs.rmSync(resolvedDocsDir, { recursive: true, force: true });
        }
        fs.renameSync(docsBackupSwapDir, resolvedDocsDir);
        docsBackupSwapDir = null;
      } catch (docRollbackErr) {
        console.error('[Restore Rollback] Failed to restore documents directory:', docRollbackErr);
      }
    }

    // If DB was already committed before a post-commit failure, automatically roll back from safety snapshot!
    if (dbCommitted && safetyFilePath && fs.existsSync(safetyFilePath)) {
      try {
        const safetyValidated = await validateStagedDatabaseAndBuildPlan(safetyFilePath, activeDb, {
          allowStageMigrationUpgrade: false,
        });
        try {
          await applyDatabaseFromSnapshotTransactionally({
            liveDb: activeDb,
            sourceDb: safetyValidated.stagedDb,
            tablePlans: safetyValidated.tablePlans,
            liveRestorableTables: safetyValidated.liveRestorableTables,
            auditEvent: {
              targetId: Number(backupRecord.id),
              actorUserId,
              eventType: 'RESTORE_FAILED_ROLLED_BACK',
              reason: `Point-in-time restore of ${backupRecord.filename} failed after commit and was automatically rolled back from safety snapshot ${safetyFileName}. Error: ${String(err?.message || err).slice(0, 240)}`,
            },
          });
          // Restore prior maintenance mode state on rollback
          await activeDb.execute(
            'UPDATE system_security_settings SET emergency_maintenance_mode = ?, updated_at = ? WHERE id = 1',
            [priorMaintenanceMode, new Date().toISOString()]
          );
          const rbIntegrity = await activeDb.queryAll<Record<string, any>>('PRAGMA integrity_check;');
          assertExplicitIntegrityOk(rbIntegrity, 'Rollback verification');
          const rbFk = await activeDb.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
          assertZeroForeignKeyViolations(rbFk, 'Rollback verification');
          rolledBack = true;
        } finally {
          safetyValidated.stagedDb.close();
        }
      } catch (rbErr) {
        console.error('[Restore Rollback] CRITICAL: Automatic DB rollback failed:', rbErr);
      }
    } else if (!dbCommitted) {
      // Live DB transaction was rolled back by SQLite (or never began); restore prior maintenance mode
      rolledBack = true;
      if (maintenanceModeModified) {
        try {
          await activeDb.execute(
            'UPDATE system_security_settings SET emergency_maintenance_mode = ?, updated_at = ? WHERE id = 1',
            [priorMaintenanceMode, new Date().toISOString()]
          );
        } catch {}
      }
      try {
        const failActorRow =
          Number.isInteger(actorUserId) && actorUserId > 0
            ? await activeDb.queryOne<{ id: number }>('SELECT id FROM users WHERE id = ?', [actorUserId])
            : null;
        await appendAuditLog(activeDb, {
          companyId: null,
          targetType: 'SYSTEM_RESTORE',
          targetId: Number(backupRecord.id),
          eventType: 'RESTORE_FAILED_ROLLED_BACK',
          actorUserId: failActorRow ? actorUserId : null,
          reason: `Point-in-time restore of ${backupRecord.filename} failed and was safely aborted with zero operational state changes. Error: ${String(err?.message || err).slice(0, 240)}`,
        });
      } catch {}
    }

    if (rolledBack && markerWritten) {
      try {
        clearInterruptedRestoreMarker(markerDataDir);
        markerWritten = false;
      } catch {}
    }

    if (err instanceof RestoreFailureError) {
      throw err;
    }
    const status = err instanceof HttpError ? err.status : 500;
    throw new RestoreFailureError(
      status,
      `Point-in-time restore failed${rolledBack ? ' and was safely rolled back' : ''}: ${err?.message || 'Unexpected restore error'}`,
      {
        code: status === 400 ? 'RESTORE_VALIDATION_FAILED' : 'RESTORE_EXECUTION_FAILED',
        rolledBack,
        safetyBackupId,
        safetyFileName: safetyFileName || null,
      }
    );
  } finally {
    restoreInProgress = false;
    clearAuthorizationCache();
    // CRITICAL: NEVER resume background schedulers if an interrupted restore marker remains on disk!
    if (!getInterruptedRestoreMarker(markerDataDir)) {
      resumeRegisteredSchedulers(suspendedSchedulers);
    }
    if (stagedDb) {
      try {
        stagedDb.close();
      } catch {}
    }
    if (fs.existsSync(stagedPayload.stageRootDir)) {
      fs.rmSync(stagedPayload.stageRootDir, { recursive: true, force: true });
    }
  }
}

/**
 * Verifies consistency between active `asset_documents` rows, `asset_document_blobs` (if populated),
 * and filesystem attachment files under `docsDir` (existence, byte size, SHA-256 integrity, and orphans).
 */
export async function verifyAttachmentConsistency(
  activeDb: IDatabaseProvider,
  docsDir: string
): Promise<AttachmentConsistencyReport> {
  const checkedAt = new Date().toISOString();
  const issues: AttachmentConsistencyIssue[] = [];
  const orphanedFilesystemFiles: string[] = [];

  const hasDocsTable = await activeDb.tableExists('asset_documents');
  if (!hasDocsTable) {
    return {
      checkedAt,
      consistent: true,
      totalActiveDocuments: 0,
      verifiedCount: 0,
      missingCount: 0,
      corruptedCount: 0,
      orphanedFilesystemFiles: [],
      issues: [],
    };
  }

  const hasBlobsTable = await activeDb.tableExists('asset_document_blobs');
  const activeDocs = await activeDb.queryAll<{
    id: number;
    company_id: number;
    asset_id: number;
    original_filename: string;
    storage_key: string;
    file_size_bytes: number;
    sha256_hash: string;
  }>(
    `SELECT id, company_id, asset_id, original_filename, storage_key, file_size_bytes, sha256_hash
     FROM asset_documents
     WHERE deleted_at IS NULL
     ORDER BY id ASC`
  );

  const blobMap = new Map<number, { blob_content: Buffer | Uint8Array; sha256_hash?: string; file_size_bytes?: number }>();
  if (hasBlobsTable && activeDocs.length > 0) {
    const blobs = await activeDb.queryAll<any>(
      'SELECT document_id, blob_content, sha256_hash, file_size_bytes FROM asset_document_blobs'
    );
    for (const b of blobs) {
      if (b && b.document_id !== undefined && b.blob_content != null) {
        blobMap.set(Number(b.document_id), b);
      }
    }
  }

  const resolvedDocsDir = path.resolve(docsDir);
  const referencedKeys = new Set<string>();
  let verifiedCount = 0;
  let missingCount = 0;
  let corruptedCount = 0;

  for (const doc of activeDocs) {
    const docId = Number(doc.id);
    const storageKey = String(doc.storage_key || '');
    const expectedSha = String(doc.sha256_hash || '').trim().toLowerCase();
    const expectedSize = Number(doc.file_size_bytes ?? 0);
    if (storageKey) {
      referencedKeys.add(storageKey);
    }

    const blobRec = blobMap.get(docId);
    if (blobRec && blobRec.blob_content) {
      const buf = Buffer.isBuffer(blobRec.blob_content)
        ? blobRec.blob_content
        : Buffer.from(blobRec.blob_content);
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (expectedSha && !timingSafeHexMatch(actualSha, expectedSha)) {
        corruptedCount++;
        issues.push({
          documentId: docId,
          assetId: Number(doc.asset_id),
          companyId: Number(doc.company_id),
          originalFilename: String(doc.original_filename || ''),
          storageKey,
          storageSource: 'DATABASE_BLOB',
          issueType: 'CHECKSUM_MISMATCH',
          expectedSha256: expectedSha,
          actualSha256: actualSha,
          expectedSizeBytes: expectedSize,
          actualSizeBytes: buf.length,
        });
      } else if (expectedSize > 0 && buf.length !== expectedSize) {
        corruptedCount++;
        issues.push({
          documentId: docId,
          assetId: Number(doc.asset_id),
          companyId: Number(doc.company_id),
          originalFilename: String(doc.original_filename || ''),
          storageKey,
          storageSource: 'DATABASE_BLOB',
          issueType: 'SIZE_MISMATCH',
          expectedSha256: expectedSha,
          actualSha256: actualSha,
          expectedSizeBytes: expectedSize,
          actualSizeBytes: buf.length,
        });
      } else {
        verifiedCount++;
      }
      continue;
    }

    // Check filesystem attachment
    let candidatePath: string | null = null;
    try {
      candidatePath = storageKey
        ? resolveConfinedPath(resolvedDocsDir, path.resolve(resolvedDocsDir, storageKey), 'attachment')
        : null;
    } catch {
      candidatePath = null;
    }

    if (!candidatePath || !fs.existsSync(candidatePath)) {
      missingCount++;
      issues.push({
        documentId: docId,
        assetId: Number(doc.asset_id),
        companyId: Number(doc.company_id),
        originalFilename: String(doc.original_filename || ''),
        storageKey,
        storageSource: 'NONE',
        issueType: 'MISSING_FILE',
        expectedSha256: expectedSha,
        actualSha256: null,
        expectedSizeBytes: expectedSize,
        actualSizeBytes: null,
      });
      continue;
    }

    const stats = fs.statSync(candidatePath);
    const actualSha = await calculateFileSha256Async(candidatePath);
    if (expectedSha && !timingSafeHexMatch(actualSha, expectedSha)) {
      corruptedCount++;
      issues.push({
        documentId: docId,
        assetId: Number(doc.asset_id),
        companyId: Number(doc.company_id),
        originalFilename: String(doc.original_filename || ''),
        storageKey,
        storageSource: 'FILESYSTEM',
        issueType: 'CHECKSUM_MISMATCH',
        expectedSha256: expectedSha,
        actualSha256: actualSha,
        expectedSizeBytes: expectedSize,
        actualSizeBytes: stats.size,
      });
    } else if (expectedSize > 0 && stats.size !== expectedSize) {
      corruptedCount++;
      issues.push({
        documentId: docId,
        assetId: Number(doc.asset_id),
        companyId: Number(doc.company_id),
        originalFilename: String(doc.original_filename || ''),
        storageKey,
        storageSource: 'FILESYSTEM',
        issueType: 'SIZE_MISMATCH',
        expectedSha256: expectedSha,
        actualSha256: actualSha,
        expectedSizeBytes: expectedSize,
        actualSizeBytes: stats.size,
      });
    } else {
      verifiedCount++;
    }
  }

  // Detect orphaned filesystem files not referenced by any active or soft-deleted document row
  if (fs.existsSync(resolvedDocsDir)) {
    const allDocKeys = new Set<string>(
      (await activeDb.queryAll<{ storage_key: string }>('SELECT storage_key FROM asset_documents')).map((r) =>
        String(r.storage_key || '')
      )
    );
    const entries = fs.readdirSync(resolvedDocsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && !entry.name.startsWith('.') && !allDocKeys.has(entry.name)) {
        orphanedFilesystemFiles.push(entry.name);
      }
    }
  }

  return {
    checkedAt,
    consistent: missingCount === 0 && corruptedCount === 0,
    totalActiveDocuments: activeDocs.length,
    verifiedCount,
    missingCount,
    corruptedCount,
    orphanedFilesystemFiles,
    issues,
  };
}

function countFilesRecursive(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += countFilesRecursive(full);
    else if (entry.isFile()) total++;
  }
  return total;
}

/**
 * Deeply validates a backup file or archive (.inasset-db / .inasset-backup) in an isolated temp stage:
 * checks file SHA-256, safe archive entry paths, manifest v2 db_sha256, SQLite header, PRAGMA integrity_check,
 * and PRAGMA foreign_key_check.
 */
export async function verifyBackupArchiveDeep(
  safeBackupPath: string,
  expectedSha256: string,
  docsDirName = 'asset-documents',
  expectedScope?: string
): Promise<DeepBackupVerificationResult> {
  const checkedAt = new Date().toISOString();
  if (!fs.existsSync(safeBackupPath)) {
    return {
      verified: false,
      verificationClassification: 'FAILED',
      format: 'unknown',
      fileSha256Match: false,
      expectedHash: expectedSha256,
      actualHash: '',
      fileSize: 0,
      manifestFormatVersion: null,
      dbIntegrityOk: false,
      foreignKeyViolations: -1,
      includesDocuments: false,
      stagedDocumentFilesCount: 0,
      error: 'Backup file missing from storage disk.',
      checkedAt,
    };
  }

  const stats = fs.statSync(safeBackupPath);
  const actualHash = await calculateFileSha256Async(safeBackupPath);
  const fileSha256Match = timingSafeHexMatch(actualHash, expectedSha256);
  if (!fileSha256Match) {
    return {
      verified: false,
      verificationClassification: 'FAILED',
      format: 'unknown',
      fileSha256Match: false,
      expectedHash: expectedSha256,
      actualHash,
      fileSize: stats.size,
      manifestFormatVersion: null,
      dbIntegrityOk: false,
      foreignKeyViolations: -1,
      includesDocuments: false,
      stagedDocumentFilesCount: 0,
      error: 'SHA-256 digest mismatch between registered backup record and file on disk.',
      checkedAt,
    };
  }

  let stagedPayload: Awaited<ReturnType<typeof stageBackupPayload>> | null = null;
  try {
    stagedPayload = await stageBackupPayload(safeBackupPath, docsDirName);
    let documentCompleteness: DeepBackupVerificationResult['documentCompleteness'] | undefined;
    const stagedDb = new DatabaseSync(stagedPayload.stagedDbPath, { readOnly: true });
    try {
      const integrityRows = stagedDb.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
      assertExplicitIntegrityOk(integrityRows, 'Backup archive SQLite verification');
      const fkRows = stagedDb.prepare('PRAGMA foreign_key_check;').all() as Array<Record<string, any>>;
      assertZeroForeignKeyViolations(fkRows, 'Backup archive SQLite verification');

      // Verify DB-to-archive document attachment completeness for archives that bundle documents
      const hasAssetDocsTable = Boolean(
        stagedDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='asset_documents'").get()
      );
      if (hasAssetDocsTable) {
        const hasBlobTable = Boolean(
          stagedDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='asset_document_blobs'").get()
        );
        const blobDocIds = new Set<number>();
        if (hasBlobTable) {
          const blobRows = stagedDb.prepare('SELECT document_id FROM asset_document_blobs').all() as Array<{ document_id: number }>;
          for (const b of blobRows) blobDocIds.add(Number(b.document_id));
        }

        const docCols = (stagedDb.prepare('PRAGMA table_info(asset_documents)').all() as Array<{ name: string }>).map((c) => c.name);
        const hasDeletedAt = docCols.includes('deleted_at');
        const keyCol = docCols.includes('storage_key')
          ? 'storage_key'
          : docCols.includes('storage_path')
          ? 'storage_path'
          : null;
        const nameCol = docCols.includes('original_filename')
          ? 'original_filename'
          : docCols.includes('file_name')
          ? 'file_name'
          : null;
        const querySql = `SELECT id, ${keyCol ? `"${keyCol}" AS storage_ref` : 'NULL AS storage_ref'}, ${nameCol ? `"${nameCol}" AS doc_name` : 'NULL AS doc_name'} FROM asset_documents${hasDeletedAt ? ' WHERE deleted_at IS NULL' : ''}`;
        const dbDocs = stagedDb.prepare(querySql).all() as Array<{ id: number; storage_ref?: string | null; doc_name?: string | null }>;

        const referencedBasenames = new Set<string>();
        for (const d of dbDocs) {
          if (blobDocIds.has(Number(d.id))) continue;
          const rawPath = String(d.storage_ref || '').trim();
          if (!rawPath) continue;
          referencedBasenames.add(path.basename(rawPath));
        }

        const archiveFiles = new Set<string>();
        if (stagedPayload.stagedDocsDir && fs.existsSync(stagedPayload.stagedDocsDir)) {
          const walkNames = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) walkNames(full);
              else if (entry.isFile()) archiveFiles.add(entry.name);
            }
          };
          walkNames(stagedPayload.stagedDocsDir);
        }

        const missingFromArchive: string[] = [];
        for (const ref of referencedBasenames) {
          if (!archiveFiles.has(ref)) missingFromArchive.push(ref);
        }
        const orphanInArchive: string[] = [];
        for (const f of archiveFiles) {
          if (!referencedBasenames.has(f)) orphanInArchive.push(f);
        }

        documentCompleteness = {
          dbReferencedCount: referencedBasenames.size,
          archivePresentCount: archiveFiles.size,
          missingFromArchive,
          orphanInArchive,
          complete: stagedPayload.stagedDocsDir ? missingFromArchive.length === 0 : referencedBasenames.size === 0,
        };
      }
    } finally {
      stagedDb.close();
    }

    const docCount = stagedPayload.stagedDocsDir ? countFilesRecursive(stagedPayload.stagedDocsDir) : 0;
    const manifestVersion =
      stagedPayload.manifest && typeof stagedPayload.manifest.format_version === 'number'
        ? Number(stagedPayload.manifest.format_version)
        : null;

    const isFullVerified =
      stagedPayload.format === 'tar_gz' &&
      Boolean(stagedPayload.stagedDocsDir) &&
      (!documentCompleteness || documentCompleteness.complete);

    const verificationClassification: DeepBackupVerificationResult['verificationClassification'] = isFullVerified
      ? 'VERIFIED_FULL'
      : stagedPayload.format === 'sqlite'
      ? 'VERIFIED_DB_ONLY'
      : 'FAILED';

    if (stagedPayload.format === 'tar_gz' && documentCompleteness && !documentCompleteness.complete) {
      return {
        verified: false,
        verificationClassification: 'FAILED',
        format: stagedPayload.format,
        fileSha256Match: true,
        expectedHash: expectedSha256,
        actualHash,
        fileSize: stats.size,
        manifestFormatVersion: manifestVersion,
        dbIntegrityOk: true,
        foreignKeyViolations: 0,
        includesDocuments: Boolean(stagedPayload.stagedDocsDir),
        stagedDocumentFilesCount: docCount,
        documentCompleteness,
        error: `Backup archive attachment verification failed: ${documentCompleteness.missingFromArchive.length} database-referenced document(s) are missing from the archive (${documentCompleteness.missingFromArchive.slice(0, 5).join(', ')}).`,
        checkedAt,
      };
    }

    if (expectedScope === 'FULL' && verificationClassification !== 'VERIFIED_FULL') {
      return {
        verified: false,
        verificationClassification: 'FAILED',
        format: stagedPayload.format,
        fileSha256Match: true,
        expectedHash: expectedSha256,
        actualHash,
        fileSize: stats.size,
        manifestFormatVersion: manifestVersion,
        dbIntegrityOk: true,
        foreignKeyViolations: 0,
        includesDocuments: Boolean(stagedPayload.stagedDocsDir),
        stagedDocumentFilesCount: docCount,
        documentCompleteness,
        error: 'Backup was requested as FULL with documents, but the resulting archive does not qualify as VERIFIED_FULL.',
        checkedAt,
      };
    }

    return {
      verified: true,
      verificationClassification,
      format: stagedPayload.format,
      fileSha256Match: true,
      expectedHash: expectedSha256,
      actualHash,
      fileSize: stats.size,
      manifestFormatVersion: manifestVersion,
      dbIntegrityOk: true,
      foreignKeyViolations: 0,
      includesDocuments: Boolean(stagedPayload.stagedDocsDir),
      stagedDocumentFilesCount: docCount,
      documentCompleteness,
      error: null,
      checkedAt,
    };
  } catch (err: any) {
    return {
      verified: false,
      verificationClassification: 'FAILED',
      format: stagedPayload?.format ?? 'unknown',
      fileSha256Match,
      expectedHash: expectedSha256,
      actualHash,
      fileSize: stats.size,
      manifestFormatVersion: null,
      dbIntegrityOk: false,
      foreignKeyViolations: -1,
      includesDocuments: false,
      stagedDocumentFilesCount: 0,
      error: err?.message || 'Backup archive failed deep integrity validation.',
      checkedAt,
    };
  } finally {
    if (stagedPayload && fs.existsSync(stagedPayload.stageRootDir)) {
      fs.rmSync(stagedPayload.stageRootDir, { recursive: true, force: true });
    }
  }
}

export interface RecoverInterruptedRestoreParams {
  action: 'ROLLBACK' | 'COMPLETE_FORWARD';
  activeDb: IDatabaseProvider;
  dataDir: string;
  backupsDir: string;
  docsDir: string;
  actorUserId: number;
}

export interface RecoverInterruptedRestoreResult {
  success: true;
  action: 'ROLLBACK' | 'COMPLETE_FORWARD';
  message: string;
  markerCleared: true;
  integrityCheck: 'ok';
  foreignKeyViolations: 0;
  documentsReconciled: boolean;
  sessionsInvalidated: boolean;
  attachmentConsistency: AttachmentConsistencyReport;
  schedulersResumed: string[];
}

/**
 * Safely reconciles an interrupted restore detected via `.restore-in-progress.json`
 * (for example, after an abrupt crash between database commit and filesystem attachment replacement).
 */
export async function recoverInterruptedRestore(
  params: RecoverInterruptedRestoreParams
): Promise<RecoverInterruptedRestoreResult> {
  const { action, activeDb, dataDir, backupsDir, docsDir, actorUserId } = params;
  if (activeDb.dialect !== 'sqlite') {
    throw new RestoreFailureError(
      501,
      'Interrupted SQLite restore reconciliation is only supported for SQLite deployments.',
      { code: 'RESTORE_UNSUPPORTED_FOR_DIALECT', rolledBack: false }
    );
  }
  if (restoreInProgress) {
    throw new RestoreFailureError(409, 'A restore or recovery operation is already in progress.', {
      code: 'RESTORE_IN_PROGRESS',
      rolledBack: false,
    });
  }

  const marker = getInterruptedRestoreMarker(dataDir);
  if (!marker) {
    throw new HttpError(404, 'No interrupted restore marker exists. System does not require restore reconciliation.');
  }

  const resolvedDocsDir = path.resolve(marker.docsDir || docsDir);
  const docsParent = path.dirname(resolvedDocsDir);
  restoreInProgress = true;
  let stagedPayload: Awaited<ReturnType<typeof stageBackupPayload>> | null = null;
  let pendingCleanupDirs: string[] = [];

  const persistRecoveryMarker = (patch: Partial<InterruptedRestoreMarker>): InterruptedRestoreMarker => {
    const next: InterruptedRestoreMarker = {
      ...marker,
      ...patch,
      updatedAt: new Date().toISOString(),
      pid: process.pid,
      recoveryAttemptCount: Number(patch.recoveryAttemptCount ?? marker.recoveryAttemptCount ?? 0),
    };
    writeRestoreMarkerAtomic(dataDir, next);
    Object.assign(marker, next);
    return next;
  };

  try {
    let documentsReconciled = false;
    let sessionsInvalidated = false;
    let shouldEnforceAttachmentConsistency = Boolean(marker.includesDocuments);
    const attemptNum = Number(marker.recoveryAttemptCount ?? 0) + 1;

    if (action === 'ROLLBACK') {
      persistRecoveryMarker({
        phase: 'RECOVERING_ROLLBACK',
        recoveryAttemptCount: attemptNum,
      });

      // 1. Roll back live database FIRST from the durable pre-restore safety snapshot (always idempotent & repeatable)
      if (marker.safetyFilePath) {
        const safeSafetyPath = resolveConfinedPath(backupsDir, marker.safetyFilePath, 'safety snapshot');
        if (!fs.existsSync(safeSafetyPath)) {
          throw new RestoreFailureError(
            500,
            'Cannot roll back interrupted restore: pre-restore safety snapshot file is missing from backup storage.',
            { code: 'SAFETY_SNAPSHOT_MISSING', rolledBack: false }
          );
        }
        const safetyValidated = await validateStagedDatabaseAndBuildPlan(safeSafetyPath, activeDb, {
          allowStageMigrationUpgrade: false,
        });
        try {
          await applyDatabaseFromSnapshotTransactionally({
            liveDb: activeDb,
            sourceDb: safetyValidated.stagedDb,
            tablePlans: safetyValidated.tablePlans,
            liveRestorableTables: safetyValidated.liveRestorableTables,
            auditEvent: {
              targetId: Number(marker.backupId || 0),
              actorUserId,
              eventType: 'RESTORE_INTERRUPTED_ROLLED_BACK',
              reason: `Administrator rolled back interrupted restore of "${marker.backupFilename}" (attempt #${attemptNum}) using pre-restore safety snapshot.`,
            },
          });
          sessionsInvalidated = true;
        } finally {
          safetyValidated.stagedDb.close();
        }
      } else {
        await appendAuditLog(activeDb, {
          companyId: null,
          targetType: 'SYSTEM_RESTORE',
          targetId: Number(marker.backupId || 0),
          eventType: 'RESTORE_INTERRUPTED_ROLLED_BACK',
          actorUserId,
          reason: `Administrator cleared interrupted restore of "${marker.backupFilename}" (interrupted before DB commit, attempt #${attemptNum}).`,
        });
      }

      if (activeTestHooks?.simulateCrashDuringRecovery === 'AFTER_DB_ROLLBACK_BEFORE_DOCS') {
        throw new RestoreFailureError(
          500,
          'Simulated interruption during recovery after DB rollback before attachment restoration.',
          { code: 'SIMULATED_RECOVERY_CRASH', rolledBack: false }
        );
      }

      // 2. Restore original documents from rollback swap copy safely (never delete live dir before swap; defer cleanup until verified)
      if (marker.docsBackupSwapDir && fs.existsSync(marker.docsBackupSwapDir)) {
        fs.mkdirSync(docsParent, { recursive: true });
        if (fs.existsSync(resolvedDocsDir)) {
          const discardDir = path.join(
            docsParent,
            `.inasset-docs-discard-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
          );
          fs.renameSync(resolvedDocsDir, discardDir);
          pendingCleanupDirs.push(discardDir);
        }
        fs.renameSync(marker.docsBackupSwapDir, resolvedDocsDir);
        persistRecoveryMarker({ docsBackupSwapDir: null });
        documentsReconciled = true;
      }

      if (marker.stagedDocsTempDir && fs.existsSync(marker.stagedDocsTempDir)) {
        pendingCleanupDirs.push(marker.stagedDocsTempDir);
      }

      const priorMaint = Number(marker.priorMaintenanceMode ?? 0);
      await activeDb.execute(
        'UPDATE system_security_settings SET emergency_maintenance_mode = ?, updated_at = ? WHERE id = 1',
        [priorMaint, new Date().toISOString()]
      );
    } else {
      // COMPLETE_FORWARD: idempotently complete DB & attachment restore regardless of which post-snapshot phase was interrupted
      if (marker.phase === 'PREPARING_SAFETY_SNAPSHOT') {
        throw new RestoreFailureError(
          409,
          'Cannot complete restore forward because interruption occurred before database restore began. Execute ROLLBACK instead.',
          { code: 'COMPLETE_FORWARD_NOT_APPLICABLE', rolledBack: false }
        );
      }

      const initialPhase = marker.phase;
      persistRecoveryMarker({
        phase: 'RECOVERING_FORWARD',
        recoveryAttemptCount: attemptNum,
      });

      if (!marker.backupFilePath) {
        throw new RestoreFailureError(
          500,
          'Cannot complete interrupted restore forward: source backup file path is missing from recovery marker. Choose ROLLBACK instead.',
          { code: 'BACKUP_ARCHIVE_MISSING', rolledBack: false }
        );
      }

      const safeBackupPath = resolveConfinedPath(backupsDir, marker.backupFilePath, 'backup archive');
      if (!fs.existsSync(safeBackupPath)) {
        throw new RestoreFailureError(
          500,
          'Cannot complete forward restore: source backup archive is missing. Choose ROLLBACK instead.',
          { code: 'BACKUP_ARCHIVE_MISSING', rolledBack: false }
        );
      }

      stagedPayload = await stageBackupPayload(safeBackupPath, path.basename(resolvedDocsDir));
      if (stagedPayload.stagedDocsDir) {
        shouldEnforceAttachmentConsistency = true;
      }

      // If crash occurred before dbCommitted was durably recorded (e.g. APPLYING_DB_TRANSACTION before marker update),
      // idempotently re-apply the staged database snapshot transactionally so DB state is guaranteed complete!
      if (!marker.dbCommitted || initialPhase === 'APPLYING_DB_TRANSACTION') {
        const revalidated = await validateStagedDatabaseAndBuildPlan(stagedPayload.stagedDbPath, activeDb);
        try {
          await applyDatabaseFromSnapshotTransactionally({
            liveDb: activeDb,
            sourceDb: revalidated.stagedDb,
            tablePlans: revalidated.tablePlans,
            liveRestorableTables: revalidated.liveRestorableTables,
            auditEvent: {
              targetId: Number(marker.backupId || 0),
              actorUserId,
              eventType: 'RESTORE_INTERRUPTED_COMPLETED_FORWARD',
              reason: `Administrator completed interrupted restore of "${marker.backupFilename}" forward (re-applied DB snapshot idempotently, attempt #${attemptNum}).`,
            },
          });
          persistRecoveryMarker({ dbCommitted: true });
          sessionsInvalidated = true;
        } finally {
          revalidated.stagedDb.close();
        }
      } else {
        const preIntegrity = await activeDb.queryAll<Record<string, any>>('PRAGMA integrity_check;');
        assertExplicitIntegrityOk(preIntegrity, 'Interrupted restore forward-completion DB verification');
        const preFk = await activeDb.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
        assertZeroForeignKeyViolations(preFk, 'Interrupted restore forward-completion DB verification');
      }

      // Reconcile attachments whenever the archive contains documents (covers crashes right after DB commit, during rename, or before consistency check!)
      if (stagedPayload.stagedDocsDir) {
        fs.mkdirSync(docsParent, { recursive: true });
        const stagedCopy = path.join(
          docsParent,
          `.inasset-docs-recover-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
        );
        await copyDirectoryRecursive(stagedPayload.stagedDocsDir, stagedCopy);

        // Preserve original pre-restore docsBackupSwapDir if it already exists; otherwise persist a new rollback dir BEFORE renaming live docs!
        let preservedRollbackDir =
          marker.docsBackupSwapDir && fs.existsSync(marker.docsBackupSwapDir)
            ? marker.docsBackupSwapDir
            : null;

        if (!preservedRollbackDir && fs.existsSync(resolvedDocsDir)) {
          preservedRollbackDir = path.join(
            docsParent,
            `.inasset-docs-rollback-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
          );
          persistRecoveryMarker({
            docsBackupSwapDir: preservedRollbackDir,
            stagedDocsTempDir: stagedCopy,
          });
          fs.renameSync(resolvedDocsDir, preservedRollbackDir);
        } else if (fs.existsSync(resolvedDocsDir)) {
          const discardDir = path.join(
            docsParent,
            `.inasset-docs-discard-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
          );
          fs.renameSync(resolvedDocsDir, discardDir);
          pendingCleanupDirs.push(discardDir);
        }

        fs.renameSync(stagedCopy, resolvedDocsDir);
        if (preservedRollbackDir) {
          pendingCleanupDirs.push(preservedRollbackDir);
        }
        documentsReconciled = true;
      } else if (marker.docsBackupSwapDir && fs.existsSync(marker.docsBackupSwapDir)) {
        pendingCleanupDirs.push(marker.docsBackupSwapDir);
      }

      if (marker.stagedDocsTempDir && fs.existsSync(marker.stagedDocsTempDir)) {
        pendingCleanupDirs.push(marker.stagedDocsTempDir);
      }

      // Ensure all sessions remain invalidated and maintenance mode is cleanly cleared
      await activeDb.execute('DELETE FROM user_sessions');
      sessionsInvalidated = true;
      await activeDb.execute(
        'UPDATE system_security_settings SET emergency_maintenance_mode = 0, updated_at = ? WHERE id = 1',
        [new Date().toISOString()]
      );
      await appendAuditLog(activeDb, {
        companyId: null,
        targetType: 'SYSTEM_RESTORE',
        targetId: Number(marker.backupId || 0),
        eventType: 'RESTORE_INTERRUPTED_COMPLETED_FORWARD',
        actorUserId,
        reason: `Administrator completed interrupted restore of "${marker.backupFilename}" forward (attempt #${attemptNum}); verified DB and attachment reconciliation.`,
      });
    }

    if (activeTestHooks?.simulateCrashDuringRecovery === 'AFTER_DOCS_SWAP_BEFORE_VERIFY') {
      throw new RestoreFailureError(
        500,
        'Simulated interruption during recovery before final consistency validation.',
        { code: 'SIMULATED_RECOVERY_CRASH', rolledBack: false }
      );
    }

    // Explicit post-reconciliation verification BEFORE deleting ANY rollback artifact or clearing the marker!
    const finalIntegrity = await activeDb.queryAll<Record<string, any>>('PRAGMA integrity_check;');
    assertExplicitIntegrityOk(finalIntegrity, 'Post-reconciliation database verification');
    const finalFk = await activeDb.queryAll<Record<string, any>>('PRAGMA foreign_key_check;');
    assertZeroForeignKeyViolations(finalFk, 'Post-reconciliation database verification');

    const attachmentConsistency = await verifyAttachmentConsistency(activeDb, resolvedDocsDir);
    if (
      shouldEnforceAttachmentConsistency &&
      (attachmentConsistency.missingCount > 0 || attachmentConsistency.corruptedCount > 0)
    ) {
      throw new RestoreFailureError(
        500,
        `Post-reconciliation attachment consistency check failed (${attachmentConsistency.missingCount} missing, ${attachmentConsistency.corruptedCount} corrupted). Rollback artifacts and recovery marker were preserved for retry.`,
        { code: 'POST_RECOVERY_ATTACHMENT_CONSISTENCY_FAILED', rolledBack: false }
      );
    }

    // Remove temporary rollback / discard directories ONLY after ALL consistency checks succeeded
    for (const dirToClean of new Set(pendingCleanupDirs)) {
      if (dirToClean && dirToClean !== resolvedDocsDir && fs.existsSync(dirToClean)) {
        fs.rmSync(dirToClean, { recursive: true, force: true });
      }
    }

    // Clear marker LAST, strictly after verified success and cleanup
    clearInterruptedRestoreMarker(dataDir);
    const schedulersResumed = resumeAllRegisteredSchedulers();

    return {
      success: true,
      action,
      message:
        action === 'ROLLBACK'
          ? `Interrupted restore of "${marker.backupFilename}" was safely rolled back to pre-restore state and verified.`
          : `Interrupted restore of "${marker.backupFilename}" was completed forward and verified.`,
      markerCleared: true,
      integrityCheck: 'ok',
      foreignKeyViolations: 0,
      documentsReconciled,
      sessionsInvalidated,
      attachmentConsistency,
      schedulersResumed,
    };
  } finally {
    restoreInProgress = false;
    clearAuthorizationCache();
    if (stagedPayload && fs.existsSync(stagedPayload.stageRootDir)) {
      fs.rmSync(stagedPayload.stageRootDir, { recursive: true, force: true });
    }
  }
}

/**
 * Returns explicit architectural separation metadata across the 5 distinct recovery/backup layers
 * without exposing any secret values or raw file paths outside logical categories.
 */
export function getRecoveryLayerSeparationSummary(dataDir: string): RecoveryLayerSeparationItem[] {
  const resolved = path.resolve(dataDir);
  const dbExists = fs.existsSync(path.join(resolved, 'inasset.db'));
  const docsDir = path.join(resolved, 'asset-documents');
  const docsCount = fs.existsSync(docsDir) ? countFilesRecursive(docsDir) : 0;
  const runtimeCfgExists =
    fs.existsSync(path.join(resolved, 'db-runtime.enc.json')) ||
    fs.existsSync(path.join(resolved, 'runtime-db-config.json'));
  const installStateExists = fs.existsSync(path.join(resolved, 'installation-state.json'));
  const vaultExists =
    fs.existsSync(path.join(resolved, 'secrets-keyring.manifest.json')) &&
    fs.existsSync(path.join(resolved, 'secrets-vault.enc.json'));

  return [
    {
      layer: 'DATABASE',
      label: 'Operational Database',
      includedInStandardBackup: true,
      presentOnDisk: dbExists,
      artifactSummary: dbExists ? 'SQLite operational database (VACUUM INTO snapshot)' : 'External or uninitialized database',
      handlingGuidance: 'Included in standard database-only (.inasset-db) and full (.inasset-backup) backups with SHA-256 verification.',
    },
    {
      layer: 'ATTACHMENTS',
      label: 'Document Attachments',
      includedInStandardBackup: true,
      presentOnDisk: docsCount > 0,
      artifactSummary: `${docsCount} filesystem attachment file(s) plus database blob mirror where enabled`,
      handlingGuidance: 'Included in full (.inasset-backup) archives; verified against asset_documents SHA-256 hashes.',
    },
    {
      layer: 'ENCRYPTED_CONFIGURATION',
      label: 'Encrypted Database Runtime Configuration',
      includedInStandardBackup: false,
      presentOnDisk: runtimeCfgExists,
      artifactSummary: runtimeCfgExists ? 'Encrypted runtime provider descriptor present (excluded from DB backups)' : 'Default SQLite runtime configuration',
      handlingGuidance: 'Excluded from operational backups so restoring business data never overwrites target host database routing.',
    },
    {
      layer: 'INSTALLATION_STATE',
      label: 'Installation Lifecycle State',
      includedInStandardBackup: false,
      presentOnDisk: installStateExists,
      artifactSummary: installStateExists ? 'Durable installation-state.json guard active (excluded from DB backups)' : 'Not yet recorded',
      handlingGuidance: 'Kept strictly separate from operational database backups to prevent silent reprovisioning or replay attacks.',
    },
    {
      layer: 'PROTECTED_KEY_BACKUP',
      label: 'Secret Vault & Protected Key Backups',
      includedInStandardBackup: false,
      presentOnDisk: vaultExists,
      artifactSummary: vaultExists ? 'Two-level RMK/DEK encrypted vault active (strictly excluded from DB backups)' : 'Vault not initialized',
      handlingGuidance: 'NEVER bundled inside database backups. Export separately via Secret Management -> Protected Key Backup with a 14+ char passphrase.',
    },
  ];
}

// ============================================================================
// WAVE 6K: STREAMED LOCAL BACKUP UPLOAD STAGING, COMPREHENSIVE RESTORE PREVIEW
//          & UNIFIED VERIFIED BACKUP CREATION
// ============================================================================

export interface StagedUploadMetadata {
  uploadId: string;
  channel: 'ADMIN' | 'RECOVERY_CONSOLE';
  originalDisplayName: string;
  storedFilePath: string;
  sizeBytes: number;
  sha256: string;
  detectedFormat: 'sqlite' | 'tar_gz';
  uploadedBy: string;
  createdAt: string;
  expiresAt: string;
}

export interface BackupRestorePreviewCounts {
  companies: number;
  sites: number;
  assets: number;
  employees: number;
  financialProfiles: number;
  financialTransactions: number;
  glEntries: number;
  users: number;
  activeAdmins: number;
  rbacAssignments: number;
  documents: number;
}

export interface BackupRestorePreviewResult {
  valid: boolean;
  readyToRestore: boolean;
  sourceOrigin: 'LOCAL_UPLOAD' | 'SERVER_BACKUP' | 'RECOVERY_UPLOAD';
  uploadId?: string;
  backupId?: number;
  displayName: string;
  createdAt: string | null;
  format: 'sqlite' | 'tar_gz';
  databaseProvider: 'sqlite';
  archiveSizeBytes: number;
  sha256: string;
  integrityCheck: 'ok' | 'failed';
  foreignKeyViolations: number;
  backupSchemaVersion: string | null;
  latestSupportedSchemaVersion: string;
  schemaCompatibilityStatus:
    | 'CURRENT'
    | 'OLDER_SUPPORTED_UPGRADEABLE'
    | 'INCOMPATIBLE_NEWER'
    | 'TAMPERED_OR_INVALID';
  migrationsRequired: string[];
  includesDocuments: boolean;
  stagedAttachmentFilesCount: number;
  attachmentManifestVerified: boolean;
  restoredCounts: BackupRestorePreviewCounts;
  existingCountsToReplace: BackupRestorePreviewCounts | null;
  vaultCompatibility: {
    vaultState: string;
    vaultProtectorName: string;
    backupIncludesVaultKeys: false;
    externalAuthProvidersInBackup: string[];
    advisory: string;
  };
  identityRestorationPolicy: {
    activeAdminsInBackup: number;
    legacyNonScryptAccountsToQuarantine: number;
    adminCredentialPolicy: string;
    sessionInvalidationPolicy: string;
    vaultSeparationPolicy: string;
  };
  warnings: string[];
  blockingErrors: string[];
  inspectedAt: string;
}

function getStagingUploadsRoot(dataDir: string): string {
  const dir = path.join(path.resolve(dataDir), 'staging-uploads');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export function sanitizeDisplayBackupName(rawName: string | undefined | null): string {
  const base = path.basename(String(rawName || 'uploaded-backup.inasset-backup').trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120);
  return cleaned || 'uploaded-backup.inasset-backup';
}

export function purgeExpiredStagedUploads(dataDir: string): number {
  const root = path.join(path.resolve(dataDir), 'staging-uploads');
  if (!fs.existsSync(root)) return 0;
  let purged = 0;
  const nowMs = Date.now();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const entryDir = path.join(root, entry.name);
    const metaPath = path.join(entryDir, 'meta.json');
    let expired = false;
    try {
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StagedUploadMetadata;
        if (!meta.expiresAt || Date.parse(meta.expiresAt) <= nowMs) {
          expired = true;
        }
      } else {
        const stat = fs.statSync(entryDir);
        if (nowMs - stat.mtimeMs > STAGED_UPLOAD_TTL_MS) {
          expired = true;
        }
      }
    } catch {
      expired = true;
    }
    if (expired) {
      try {
        fs.rmSync(entryDir, { recursive: true, force: true });
        purged++;
      } catch {
        // Ignore cleanup races
      }
    }
  }
  return purged;
}

export function deleteStagedUpload(dataDir: string, uploadId: string): boolean {
  if (!SAFE_UPLOAD_ID_REGEX.test(uploadId)) {
    throw new HttpError(400, 'Invalid staged upload identifier.');
  }
  const root = getStagingUploadsRoot(dataDir);
  const targetDir = resolveConfinedPath(root, path.join(root, uploadId), 'staged upload');
  if (!fs.existsSync(targetDir)) return false;
  fs.rmSync(targetDir, { recursive: true, force: true });
  return true;
}

export function resolveStagedUpload(
  dataDir: string,
  uploadId: string,
  expectedChannel?: 'ADMIN' | 'RECOVERY_CONSOLE'
): StagedUploadMetadata {
  purgeExpiredStagedUploads(dataDir);
  if (!SAFE_UPLOAD_ID_REGEX.test(uploadId)) {
    throw new HttpError(400, 'Invalid staged upload identifier.');
  }
  const root = getStagingUploadsRoot(dataDir);
  const targetDir = resolveConfinedPath(root, path.join(root, uploadId), 'staged upload');
  const metaPath = path.join(targetDir, 'meta.json');
  if (!fs.existsSync(metaPath)) {
    throw new HttpError(404, 'Staged backup upload not found or has expired. Please upload the backup file again.');
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StagedUploadMetadata;
  if (Date.parse(meta.expiresAt) <= Date.now()) {
    deleteStagedUpload(dataDir, uploadId);
    throw new HttpError(410, 'Staged backup upload has expired. Please upload the backup file again.');
  }
  if (expectedChannel && meta.channel !== expectedChannel) {
    throw new HttpError(403, 'Staged backup upload belongs to a different authorization channel.');
  }
  const safeFile = resolveConfinedPath(targetDir, meta.storedFilePath, 'staged backup payload');
  if (!fs.existsSync(safeFile)) {
    deleteStagedUpload(dataDir, uploadId);
    throw new HttpError(404, 'Staged backup payload is missing on disk. Please upload again.');
  }
  return { ...meta, storedFilePath: safeFile };
}

/**
 * Receives a bounded, streamed binary backup upload into an isolated staging directory.
 * Computes SHA-256 incrementally, rejects oversized streams immediately, ignores untrusted
 * MIME types/filenames for format validation, and cleans up automatically on any error.
 */
export async function receiveStreamedBackupUpload(params: {
  stream: Readable;
  dataDir: string;
  originalFilename?: string;
  uploadedBy: string;
  channel: 'ADMIN' | 'RECOVERY_CONSOLE';
  maxBytes?: number;
}): Promise<StagedUploadMetadata> {
  purgeExpiredStagedUploads(params.dataDir);
  const maxBytes = params.maxBytes ?? getMaxBackupUploadBytes();
  const uploadId = `upl_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const stagingRoot = getStagingUploadsRoot(params.dataDir);
  const uploadDir = resolveConfinedPath(stagingRoot, path.join(stagingRoot, uploadId), 'staged upload dir');
  fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(uploadDir, 'payload.bin');

  let receivedBytes = 0;
  let abortedForSize = false;
  const hash = crypto.createHash('sha256');
  const writeStream = fs.createWriteStream(targetPath, { mode: 0o600 });

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        try {
          writeStream.destroy();
        } catch {}
        reject(err);
      };

      params.stream.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        receivedBytes += buf.length;
        if (receivedBytes > maxBytes) {
          abortedForSize = true;
          params.stream.pause();
          fail(
            new HttpError(
              413,
              `Backup upload exceeded maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB). Upload aborted and temporary staging cleaned up.`
            )
          );
          return;
        }
        hash.update(buf);
        if (!writeStream.write(buf)) {
          params.stream.pause();
          writeStream.once('drain', () => {
            if (!settled) params.stream.resume();
          });
        }
      });

      params.stream.on('end', () => {
        if (settled) return;
        writeStream.end(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
      });

      params.stream.on('aborted', () => {
        fail(new HttpError(400, 'Backup upload stream was aborted before completion.'));
      });
      params.stream.on('error', (err) => fail(err));
      writeStream.on('error', (err) => fail(err));
    });

    if (receivedBytes === 0) {
      throw new HttpError(400, 'Uploaded backup file is empty (0 bytes).');
    }

    // Format is strictly determined by magic bytes — never trust client filename or Content-Type!
    const detectedFormat = detectBackupFormat(targetPath);
    if (detectedFormat === 'unknown') {
      throw new HttpError(
        400,
        'Uploaded file is not a valid AssetPlus backup archive (.inasset-backup tar.gz or .inasset-db SQLite snapshot).'
      );
    }

    const nowMs = Date.now();
    const meta: StagedUploadMetadata = {
      uploadId,
      channel: params.channel,
      originalDisplayName: sanitizeDisplayBackupName(params.originalFilename),
      storedFilePath: targetPath,
      sizeBytes: receivedBytes,
      sha256: hash.digest('hex'),
      detectedFormat,
      uploadedBy: params.uploadedBy,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + STAGED_UPLOAD_TTL_MS).toISOString(),
    };
    fs.writeFileSync(path.join(uploadDir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
    return meta;
  } catch (err) {
    try {
      fs.rmSync(uploadDir, { recursive: true, force: true });
    } catch {}
    if (abortedForSize && err instanceof HttpError) throw err;
    throw err;
  }
}

function querySafeSqliteCount(db: DatabaseSync, tableName: string, tableSet: Set<string>, whereClause = ''): number {
  if (!tableSet.has(tableName) || !SAFE_SQL_IDENTIFIER.test(tableName)) return 0;
  try {
    const sql = whereClause
      ? `SELECT COUNT(*) AS cnt FROM "${tableName}" WHERE ${whereClause}`
      : `SELECT COUNT(*) AS cnt FROM "${tableName}"`;
    const row = db.prepare(sql).get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  } catch {
    return 0;
  }
}

async function queryLiveDbCounts(liveDb: IDatabaseProvider): Promise<BackupRestorePreviewCounts> {
  const tables = new Set(await liveDb.listTables());
  const countTable = async (tableName: string, whereClause = ''): Promise<number> => {
    if (!tables.has(tableName) || !SAFE_SQL_IDENTIFIER.test(tableName)) return 0;
    try {
      const sql = whereClause
        ? `SELECT COUNT(*) AS cnt FROM ${tableName} WHERE ${whereClause}`
        : `SELECT COUNT(*) AS cnt FROM ${tableName}`;
      const row = await liveDb.queryOne<{ cnt?: number }>(sql);
      return Number(row?.cnt ?? 0);
    } catch {
      return 0;
    }
  };

  return {
    companies: await countTable('companies'),
    sites: await countTable('sites'),
    assets: await countTable('assets'),
    employees: await countTable('employees'),
    financialProfiles: await countTable('asset_financial_profiles'),
    financialTransactions:
      (await countTable('asset_financial_transactions')) + (await countTable('depreciation_posting_batches')),
    glEntries: await countTable('gl_journal_entries'),
    users: await countTable('users'),
    activeAdmins: await countTable('users', "role_code = 'Administrator' AND is_active = 1"),
    rbacAssignments: await countTable('user_role_assignments'),
    documents: await countTable('asset_documents'),
  };
}

/**
 * Performs comprehensive isolated staging, cryptographic verification, schema-upgrade planning,
 * entity impact counting, Vault compatibility analysis, and Identity Restoration Policy summary
 * WITHOUT modifying the live database or live attachments.
 */
export async function inspectAndPreviewBackupArchive(params: {
  archivePath: string;
  expectedSha256?: string | null;
  docsDirName: string;
  displayName: string;
  sourceOrigin: 'LOCAL_UPLOAD' | 'SERVER_BACKUP' | 'RECOVERY_UPLOAD';
  uploadId?: string;
  backupId?: number;
  liveDb?: IDatabaseProvider | null;
}): Promise<BackupRestorePreviewResult> {
  const inspectedAt = new Date().toISOString();
  const latestSupportedSchemaVersion =
    SQLITE_MIGRATIONS[SQLITE_MIGRATIONS.length - 1]?.version || '2026.12.006';
  const stat = fs.statSync(params.archivePath);
  const actualSha256 = await calculateFileSha256Async(params.archivePath);

  if (params.expectedSha256 && !timingSafeHexMatch(actualSha256, params.expectedSha256)) {
    throw new HttpError(
      400,
      'Backup archive SHA-256 checksum mismatch detected. File may be corrupted or modified.'
    );
  }

  const staged = await stageBackupPayload(params.archivePath, params.docsDirName);
  const warnings: string[] = [];
  const blockingErrors: string[] = [];

  try {
    const db = new DatabaseSync(staged.stagedDbPath, { readOnly: true });
    let integrityOk = false;
    let fkViolations = 0;
    let backupSchemaVersion: string | null = null;
    let schemaCompatibilityStatus: BackupRestorePreviewResult['schemaCompatibilityStatus'] = 'CURRENT';
    let migrationsRequired: string[] = [];
    let restoredCounts: BackupRestorePreviewCounts = {
      companies: 0,
      sites: 0,
      assets: 0,
      employees: 0,
      financialProfiles: 0,
      financialTransactions: 0,
      glEntries: 0,
      users: 0,
      activeAdmins: 0,
      rbacAssignments: 0,
      documents: 0,
    };
    let legacyNonScryptAccountsToQuarantine = 0;
    let validActiveAdmins = 0;
    let externalAuthProvidersInBackup: string[] = [];

    try {
      const integrityRows = db.prepare('PRAGMA integrity_check;').all() as Array<Record<string, any>>;
      integrityOk =
        Array.isArray(integrityRows) &&
        integrityRows.length === 1 &&
        typeof integrityRows[0]?.integrity_check === 'string' &&
        integrityRows[0].integrity_check.toLowerCase() === 'ok';
      if (!integrityOk) {
        blockingErrors.push('Embedded SQLite database failed PRAGMA integrity_check.');
      }

      const fkRows = db.prepare('PRAGMA foreign_key_check;').all() as Array<Record<string, any>>;
      fkViolations = fkRows.length;
      if (fkViolations > 0) {
        blockingErrors.push(`Embedded SQLite database has ${fkViolations} foreign-key referential integrity violation(s).`);
      }

      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const tableSet = new Set(tableRows.map((t) => t.name));

      for (const reqTable of REQUIRED_CORE_TABLES) {
        if (!tableSet.has(reqTable)) {
          blockingErrors.push(`Backup database is missing required core table "${reqTable}".`);
        }
      }

      if (tableSet.has('schema_migrations')) {
        const recorded = db
          .prepare('SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version ASC')
          .all() as Array<{ version: string; checksum_sha256: string }>;
        if (recorded.length > 0) {
          backupSchemaVersion = recorded[recorded.length - 1].version;
        }
        const knownByVersion = new Map(SQLITE_MIGRATIONS.map((m) => [m.version, m]));
        const recordedSet = new Set<string>();
        for (const rec of recorded) {
          recordedSet.add(rec.version);
          const def = knownByVersion.get(rec.version);
          if (!def) {
            schemaCompatibilityStatus = 'INCOMPATIBLE_NEWER';
            blockingErrors.push(
              `Backup contains unrecognized or newer migration version "${rec.version}" unsupported by this runtime.`
            );
            continue;
          }
          const expectedChecksum = computeMigrationChecksum(def);
          const accepted = new Set([expectedChecksum, ...(def.acceptedLegacyChecksums || [])]);
          if (!accepted.has(rec.checksum_sha256)) {
            schemaCompatibilityStatus = 'TAMPERED_OR_INVALID';
            blockingErrors.push(
              `Backup migration checksum mismatch at version "${rec.version}". Archive schema appears tampered.`
            );
          }
        }
        migrationsRequired = SQLITE_MIGRATIONS.filter((m) => !recordedSet.has(m.version)).map(
          (m) => m.version
        );
        if (blockingErrors.length === 0 && migrationsRequired.length > 0) {
          schemaCompatibilityStatus = 'OLDER_SUPPORTED_UPGRADEABLE';
          warnings.push(
            `Older supported schema (${backupSchemaVersion || 'baseline'}) detected. ${migrationsRequired.length} forward migration(s) (${migrationsRequired[0]} → ${migrationsRequired[migrationsRequired.length - 1]}) will be applied cleanly in an isolated staging copy before activating.`
          );
        }
      }

      restoredCounts = {
        companies: querySafeSqliteCount(db, 'companies', tableSet),
        sites: querySafeSqliteCount(db, 'sites', tableSet),
        assets: querySafeSqliteCount(db, 'assets', tableSet),
        employees: querySafeSqliteCount(db, 'employees', tableSet),
        financialProfiles: querySafeSqliteCount(db, 'asset_financial_profiles', tableSet),
        financialTransactions:
          querySafeSqliteCount(db, 'asset_financial_transactions', tableSet) +
          querySafeSqliteCount(db, 'depreciation_posting_batches', tableSet),
        glEntries: querySafeSqliteCount(db, 'gl_journal_entries', tableSet),
        users: querySafeSqliteCount(db, 'users', tableSet),
        activeAdmins: querySafeSqliteCount(db, 'users', tableSet, "role_code = 'Administrator' AND is_active = 1"),
        rbacAssignments: querySafeSqliteCount(db, 'user_role_assignments', tableSet),
        documents: querySafeSqliteCount(db, 'asset_documents', tableSet),
      };

      if (tableSet.has('users')) {
        const userRows = db
          .prepare('SELECT id, role_code, auth_provider, password_hash, is_active FROM users')
          .all() as Array<{
          id: number;
          role_code: string;
          auth_provider?: string | null;
          password_hash?: string | null;
          is_active: number;
        }>;
        for (const u of userRows) {
          const provider = String(u.auth_provider || 'LOCAL').toUpperCase();
          if (provider === 'LOCAL') {
            const hashFmt = classifyPasswordHashFormat(u.password_hash);
            if (hashFmt !== 'scrypt') {
              legacyNonScryptAccountsToQuarantine++;
            } else if (u.role_code === 'Administrator' && Number(u.is_active) === 1) {
              validActiveAdmins++;
            }
          } else if (u.role_code === 'Administrator' && Number(u.is_active) === 1) {
            validActiveAdmins++;
          }
        }
        if (validActiveAdmins === 0) {
          blockingErrors.push(
            'Backup database contains zero active Administrator accounts with hardened credentials; restoring it would lock out administration.'
          );
        }
        if (legacyNonScryptAccountsToQuarantine > 0) {
          warnings.push(
            `${legacyNonScryptAccountsToQuarantine} local account(s) with legacy non-scrypt password hashes will be quarantined (deactivated for password reset) during restore.`
          );
        }
      }

      if (tableSet.has('auth_provider_configs')) {
        const authProvCols = new Set(
          (db.prepare('PRAGMA table_info("auth_provider_configs");').all() as Array<{ name: string }>).map(
            (c) => c.name
          )
        );
        const enabledCol = authProvCols.has('enabled')
          ? 'enabled'
          : authProvCols.has('is_enabled')
          ? 'is_enabled'
          : null;
        if (enabledCol) {
          const providerRows = db
            .prepare(`SELECT provider_id FROM auth_provider_configs WHERE "${enabledCol}" = 1 AND provider_id != 'LOCAL_AUTH'`)
            .all() as Array<{ provider_id: string }>;
          externalAuthProvidersInBackup = providerRows.map((r) => String(r.provider_id));
        }
      }

      // Cross-check staged filesystem attachments against asset_documents records when docs are included
      if (staged.stagedDocsDir && tableSet.has('asset_documents')) {
        const docCols = new Set(
          (db.prepare('PRAGMA table_info("asset_documents");').all() as Array<{ name: string }>).map((c) => c.name)
        );
        const keyCol = docCols.has('storage_key') ? 'storage_key' : docCols.has('file_path') ? 'file_path' : null;
        if (keyCol) {
          const whereDeleted = docCols.has('deleted_at') ? 'AND deleted_at IS NULL' : '';
          const docRows = db
            .prepare(`SELECT "${keyCol}" AS storage_key, sha256_hash FROM asset_documents WHERE "${keyCol}" IS NOT NULL ${whereDeleted}`)
            .all() as Array<{ storage_key: string; sha256_hash?: string | null }>;
          let missingStagedDocs = 0;
          let mismatchedStagedDocs = 0;
          const resolvedStagedDocs = path.resolve(staged.stagedDocsDir);
          for (const doc of docRows) {
            const relKey = String(doc.storage_key || '').replace(/^[/\\]+/, '');
            if (!relKey) continue;
            const candidateByRel = path.resolve(resolvedStagedDocs, relKey);
            const candidateByBase = path.resolve(resolvedStagedDocs, path.basename(relKey));
            const candidate =
              candidateByRel.startsWith(resolvedStagedDocs + path.sep) && fs.existsSync(candidateByRel)
                ? candidateByRel
                : candidateByBase.startsWith(resolvedStagedDocs + path.sep) && fs.existsSync(candidateByBase)
                ? candidateByBase
                : null;
            if (!candidate) {
              missingStagedDocs++;
              continue;
            }
            if (doc.sha256_hash) {
              const actualDocHash = await calculateFileSha256Async(candidate);
              if (!timingSafeHexMatch(actualDocHash, String(doc.sha256_hash))) {
                mismatchedStagedDocs++;
              }
            }
          }
          if (mismatchedStagedDocs > 0) {
            blockingErrors.push(
              `${mismatchedStagedDocs} staged document attachment(s) failed SHA-256 checksum verification against asset_documents.`
            );
          } else if (missingStagedDocs > 0) {
            warnings.push(
              `${missingStagedDocs} document metadata record(s) do not have a matching file inside the archive's attachments folder.`
            );
          }
        }
      }
    } finally {
      db.close();
    }

    const stagedAttachmentFilesCount = staged.stagedDocsDir ? countFilesRecursive(staged.stagedDocsDir) : 0;
    const existingCountsToReplace = params.liveDb ? await queryLiveDbCounts(params.liveDb) : null;

    let vaultState = 'UNINITIALIZED';
    let vaultProtectorName = 'Unavailable';
    try {
      const vs = getSecretManagementService().getStatus();
      vaultState = vs.vaultState;
      vaultProtectorName = vs.protector.displayName;
    } catch {
      // Non-fatal in cold inspection
    }

    if (vaultState === 'LOCKED_RECOVERY_REQUIRED') {
      warnings.push(
        'Secret Vault is currently locked. Restoring the operational database will NOT unlock the Vault; restore your Protected Key Backup separately.'
      );
    } else if (externalAuthProvidersInBackup.length > 0) {
      warnings.push(
        `Backup references external authentication provider(s) (${externalAuthProvidersInBackup.join(', ')}). Verify that matching SSO client secrets are present in the Secret Vault after restore.`
      );
    }

    const createdAtFromManifest =
      staged.manifest && typeof staged.manifest.timestamp === 'string'
        ? staged.manifest.timestamp
        : stat.mtime.toISOString();

    const readyToRestore = blockingErrors.length === 0 && integrityOk && fkViolations === 0;

    return {
      valid: readyToRestore,
      readyToRestore,
      sourceOrigin: params.sourceOrigin,
      uploadId: params.uploadId,
      backupId: params.backupId,
      displayName: params.displayName,
      createdAt: createdAtFromManifest,
      format: staged.format,
      databaseProvider: 'sqlite',
      archiveSizeBytes: stat.size,
      sha256: actualSha256,
      integrityCheck: integrityOk ? 'ok' : 'failed',
      foreignKeyViolations: fkViolations,
      backupSchemaVersion,
      latestSupportedSchemaVersion,
      schemaCompatibilityStatus,
      migrationsRequired,
      includesDocuments: Boolean(staged.stagedDocsDir),
      stagedAttachmentFilesCount,
      attachmentManifestVerified: Boolean(
        staged.manifest?.document_checksums && typeof staged.manifest.document_checksums === 'object'
      ),
      restoredCounts,
      existingCountsToReplace,
      vaultCompatibility: {
        vaultState,
        vaultProtectorName,
        backupIncludesVaultKeys: false,
        externalAuthProvidersInBackup,
        advisory:
          'Operational backups intentionally exclude Secret Vault keys, installation-state.json, and encrypted host DB routing. Existing host Vault custody remains untouched.',
      },
      identityRestorationPolicy: {
        activeAdminsInBackup: validActiveAdmins,
        legacyNonScryptAccountsToQuarantine,
        adminCredentialPolicy:
          'Restored user accounts and Administrator credentials from the backup become authoritative. No Administrator password is silently overwritten or reset.',
        sessionInvalidationPolicy:
          'All active user sessions and RBAC authorization caches are immediately invalidated upon restore completion. You will be signed out and must sign in using credentials from the restored backup.',
        vaultSeparationPolicy:
          'Protected Key Backups are managed separately from database backups under Secret Management.',
      },
      warnings,
      blockingErrors,
      inspectedAt,
    };
  } finally {
    if (fs.existsSync(staged.stageRootDir)) {
      fs.rmSync(staged.stageRootDir, { recursive: true, force: true });
    }
  }
}

/**
 * Promotes a verified staged upload into the authorized backups directory with a versioned,
 * non-overwriting filename and cleans up the temporary staging directory.
 */
export function promoteStagedUploadToBackupsDir(params: {
  dataDir: string;
  backupsDir: string;
  uploadId: string;
  expectedChannel: 'ADMIN' | 'RECOVERY_CONSOLE';
  prefix?: string;
}): {
  filename: string;
  filePath: string;
  sizeBytes: number;
  sha256: string;
  detectedFormat: 'sqlite' | 'tar_gz';
  originalDisplayName: string;
} {
  const meta = resolveStagedUpload(params.dataDir, params.uploadId, params.expectedChannel);
  if (!fs.existsSync(params.backupsDir)) {
    fs.mkdirSync(params.backupsDir, { recursive: true, mode: 0o700 });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = meta.detectedFormat === 'tar_gz' ? '.inasset-backup' : '.inasset-db';
  const baseRaw = meta.originalDisplayName.replace(/\.(inasset-backup|inasset-db|db|sqlite|tar\.gz|tgz)$/i, '');
  const cleanBase = baseRaw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'Backup';
  const prefix = params.prefix || (params.expectedChannel === 'RECOVERY_CONSOLE' ? 'RecoveryUpload' : 'LocalUpload');
  const finalFilename = `${prefix}_${cleanBase}_${timestamp}_${crypto.randomBytes(3).toString('hex')}${ext}`;
  const finalPath = resolveConfinedPath(params.backupsDir, path.join(params.backupsDir, finalFilename), 'backup archive');

  fs.copyFileSync(meta.storedFilePath, finalPath);
  const actualSha = calculateFileSha256Raw(finalPath);
  if (!timingSafeHexMatch(actualSha, meta.sha256)) {
    try {
      fs.unlinkSync(finalPath);
    } catch {}
    throw new HttpError(500, 'Staged upload integrity mismatch during promotion to backups directory.');
  }

  deleteStagedUpload(params.dataDir, params.uploadId);

  return {
    filename: finalFilename,
    filePath: finalPath,
    sizeBytes: meta.sizeBytes,
    sha256: actualSha,
    detectedFormat: meta.detectedFormat,
    originalDisplayName: meta.originalDisplayName,
  };
}

async function collectRelativeFileChecksums(rootDir: string): Promise<Record<string, string>> {
  const checksums: Record<string, string> = {};
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) return checksums;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const lstat = await fs.promises.lstat(fullPath);
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        await walk(fullPath);
      } else if (lstat.isFile()) {
        const rel = path.relative(resolvedRoot, fullPath).replace(/\\/g, '/');
        checksums[rel] = await calculateFileSha256Async(fullPath);
      }
    }
  };
  await walk(resolvedRoot);
  return checksums;
}

/**
 * Unified consistent snapshot creation engine reused by BOTH on-demand backups and
 * automated scheduled backups. Uses SQLite VACUUM INTO, packages full .inasset-backup
 * archives with document SHA-256 checksums, never overwrites existing archives, and
 * automatically deep-verifies the created archive before cataloging it.
 */
export async function createVerifiedBackupSnapshot(params: {
  activeDb: IDatabaseProvider;
  backupsDir: string;
  docsDir: string;
  backupType: 'MANUAL' | 'SCHEDULED' | 'SAFETY_SNAPSHOT';
  scope: string;
  includesDocuments: boolean;
  backupName?: string;
  notes?: string;
  actorUserId: number | null;
  sourceOrigin?: string;
}): Promise<{
  backupId: number;
  filename: string;
  filePath: string;
  fileSizeBytes: number;
  sha256: string;
  schemaVersion: string | null;
  includesDocuments: boolean;
  verified: boolean;
  verificationClassification: 'VERIFIED_FULL' | 'VERIFIED_DB_ONLY';
  verifiedAt: string;
}> {
  const { activeDb, backupsDir, docsDir, backupType, scope, includesDocuments, actorUserId } = params;
  if (activeDb.dialect !== 'sqlite') {
    throw new HttpError(
      501,
      'Local binary snapshot backup (VACUUM INTO) is only available when SQLite is the active database engine. For Microsoft SQL Server, use SQL Server BACKUP DATABASE, SQL Server Agent, or managed cloud backup policies.'
    );
  }

  const resolvedBackupsDir = path.resolve(backupsDir);
  if (!fs.existsSync(resolvedBackupsDir)) {
    fs.mkdirSync(resolvedBackupsDir, { recursive: true, mode: 0o700 });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const uniqueSuffix = crypto.randomBytes(3).toString('hex');
  const baseLabel = (params.backupName || `AssetPlus_${backupType}_${scope}_${timestamp}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 96);
  const tempDbName = `temp_${baseLabel}_${uniqueSuffix}.db`;
  const tempDbPath = resolveConfinedPath(resolvedBackupsDir, path.join(resolvedBackupsDir, tempDbName), 'temp snapshot');

  await activeDb.execute(`VACUUM INTO '${escapeSqlitePathLiteral(tempDbPath)}';`);

  const dbSha256 = await calculateFileSha256Async(tempDbPath);
  const latestMigrationRow = await activeDb
    .queryOne<{ version?: string }>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .catch(() => null);
  const schemaVersion = latestMigrationRow?.version || null;

  const preserveExistingIfPresent = async (targetPath: string, targetFilename: string) => {
    if (!fs.existsSync(targetPath)) return;
    const ext = targetFilename.endsWith('.inasset-backup')
      ? '.inasset-backup'
      : targetFilename.endsWith('.inasset-db')
      ? '.inasset-db'
      : path.extname(targetFilename);
    const base = targetFilename.slice(0, targetFilename.length - ext.length);
    const preservedFilename = `${base}_preserved_${timestamp}_${uniqueSuffix}${ext}`;
    const preservedPath = resolveConfinedPath(
      resolvedBackupsDir,
      path.join(resolvedBackupsDir, preservedFilename),
      'preserved backup'
    );
    fs.renameSync(targetPath, preservedPath);
    try {
      const existingRows = await activeDb.queryAll<{ id: number; notes?: string | null }>(
        'SELECT id, notes FROM backups WHERE file_path = ? OR filename = ?',
        [targetPath, targetFilename]
      );
      for (const row of existingRows) {
        const nextNotes = `${row.notes || ''} [Preserved prior version]`.trim();
        await activeDb.execute(
          'UPDATE backups SET filename = ?, file_path = ?, notes = ? WHERE id = ?',
          [preservedFilename, preservedPath, nextNotes, row.id]
        );
      }
    } catch {
      // Non-fatal
    }
  };

  let finalFilename = '';
  let finalFilePath = '';
  let actualIncludesDocs = false;

  const shouldBundleDocs = scope === 'FULL' && includesDocuments;
  if (shouldBundleDocs) {
    if (!fs.existsSync(docsDir)) {
      const consistencyBeforeBackup = await verifyAttachmentConsistency(activeDb, docsDir).catch(() => null);
      if (consistencyBeforeBackup && consistencyBeforeBackup.missingCount > 0) {
        if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
        throw new HttpError(
          500,
          `FULL backup aborted: attachment storage directory is missing while ${consistencyBeforeBackup.missingCount} active document(s) are referenced in the database.`
        );
      }
      fs.mkdirSync(docsDir, { recursive: true });
    }

    finalFilename = `${baseLabel}.inasset-backup`;
    finalFilePath = resolveConfinedPath(resolvedBackupsDir, path.join(resolvedBackupsDir, finalFilename), 'backup archive');
    await preserveExistingIfPresent(finalFilePath, finalFilename);

    const docChecksums = await collectRelativeFileChecksums(docsDir);
    const manifestName = `manifest_${baseLabel}_${uniqueSuffix}.json`;
    const manifestPath = resolveConfinedPath(resolvedBackupsDir, path.join(resolvedBackupsDir, manifestName), 'backup manifest');

    // Bundle external audit ledger checkpoint anchor if present for tamper-evident continuity across restore
    const auditCheckpointSrc = resolveRuntimeStoragePaths(path.dirname(resolvedBackupsDir)).auditCheckpointPath;
    let bundledCheckpointTmpPath: string | null = null;
    let auditCheckpointSha256: string | null = null;
    if (fs.existsSync(auditCheckpointSrc) && fs.lstatSync(auditCheckpointSrc).isFile()) {
      bundledCheckpointTmpPath = resolveConfinedPath(
        resolvedBackupsDir,
        path.join(resolvedBackupsDir, 'audit-ledger-checkpoints.json'),
        'audit checkpoint snapshot'
      );
      fs.copyFileSync(auditCheckpointSrc, bundledCheckpointTmpPath);
      auditCheckpointSha256 = await calculateFileSha256Async(bundledCheckpointTmpPath);
    }

    const manifest: Record<string, any> = {
      format_version: 2,
      app: 'AssetPlus Enterprise Edition',
      version: '6K',
      timestamp: new Date().toISOString(),
      scope,
      dialect: 'sqlite',
      schema_version: schemaVersion,
      db_filename: tempDbName,
      db_sha256: dbSha256,
      includes_documents: true,
      document_count: Object.keys(docChecksums).length,
      document_checksums: docChecksums,
      includes_database_blobs: true,
      ...(auditCheckpointSha256 ? { audit_checkpoint_sha256: auditCheckpointSha256 } : {}),
      excluded_recovery_layers: [
        'data/db-runtime.enc.json',
        'data/installation-state.json',
        'data/secrets-vault.enc.json',
        'data/secrets-keyring.manifest.json',
        'protected_key_backup',
      ],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const tarArgs = [
      '-czf',
      finalFilePath,
      '-C',
      resolvedBackupsDir,
      tempDbName,
      manifestName,
    ];
    if (bundledCheckpointTmpPath) {
      tarArgs.push('audit-ledger-checkpoints.json');
    }
    tarArgs.push('-C', path.dirname(path.resolve(docsDir)), path.basename(path.resolve(docsDir)));

    try {
      await runTar(tarArgs);
      actualIncludesDocs = true;
    } catch (tarErr: any) {
      // NEVER silently downgrade a FULL backup to a DB-only snapshot!
      if (fs.existsSync(finalFilePath)) {
        try {
          fs.unlinkSync(finalFilePath);
        } catch {}
      }
      throw new HttpError(
        500,
        `FULL backup archive packaging failed (${tarErr?.message || 'tar error'}). Refusing to silently downgrade FULL backup to DB-only snapshot.`
      );
    } finally {
      if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
      if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
      if (bundledCheckpointTmpPath && fs.existsSync(bundledCheckpointTmpPath)) {
        fs.unlinkSync(bundledCheckpointTmpPath);
      }
    }
  } else {
    finalFilename = `${baseLabel}.inasset-db`;
    finalFilePath = resolveConfinedPath(resolvedBackupsDir, path.join(resolvedBackupsDir, finalFilename), 'backup snapshot');
    await preserveExistingIfPresent(finalFilePath, finalFilename);
    fs.renameSync(tempDbPath, finalFilePath);
  }

  const stats = fs.statSync(finalFilePath);
  const sha256 = await calculateFileSha256Async(finalFilePath);

  // Automatic deep verification immediately after creation (enforces VERIFIED_FULL when FULL was requested)
  const deepCheck = await verifyBackupArchiveDeep(
    finalFilePath,
    sha256,
    path.basename(path.resolve(docsDir)),
    shouldBundleDocs ? 'FULL' : undefined
  );
  if (
    !deepCheck.verified ||
    !deepCheck.dbIntegrityOk ||
    deepCheck.foreignKeyViolations !== 0 ||
    deepCheck.verificationClassification === 'FAILED'
  ) {
    try {
      fs.unlinkSync(finalFilePath);
    } catch {}
    throw new HttpError(
      500,
      `Created backup snapshot failed post-creation deep verification: ${deepCheck.error || 'integrity check failed'}`
    );
  }

  const nowIso = new Date().toISOString();
  const backupId = await activeDb.withTransaction(async (tx) => {
    const insertedId = await tx.executeInsert(
      `INSERT INTO backups (
         filename, file_path, file_size_bytes, sha256_hash, backup_type,
         scope, includes_documents, notes, created_by_user_id, created_at, status,
         last_verified_at, verification_status, source_origin, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, 'VERIFIED', ?, ?)`,
      [
        finalFilename,
        finalFilePath,
        stats.size,
        sha256,
        backupType,
        actualIncludesDocs ? 'FULL' : 'DB_ONLY',
        actualIncludesDocs ? 1 : 0,
        params.notes || '',
        actorUserId,
        nowIso,
        deepCheck.checkedAt,
        params.sourceOrigin || 'SERVER_GENERATED',
        schemaVersion,
      ]
    );

    await appendAuditLog(tx, {
      companyId: null,
      targetType: 'SYSTEM_BACKUP',
      targetId: Number(insertedId),
      eventType: 'BACKUP_CREATED',
      actorUserId,
      occurredAt: nowIso,
      reason: `${backupType} backup generated and verified (${deepCheck.verificationClassification}): ${finalFilename} (SHA-256: ${sha256.slice(0, 16)}...)`,
    });

    return insertedId;
  });

  return {
    backupId: Number(backupId),
    filename: finalFilename,
    filePath: finalFilePath,
    fileSizeBytes: stats.size,
    sha256,
    schemaVersion,
    includesDocuments: actualIncludesDocs,
    verified: true,
    verificationClassification: deepCheck.verificationClassification,
    verifiedAt: deepCheck.checkedAt,
  };
}
