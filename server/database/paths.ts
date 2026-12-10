/**
 * Centralized Runtime Storage Paths, Filesystem Classification & Readiness Validation
 *
 * Importing this module MUST NEVER open, create, initialize, or modify a SQLite database
 * or touch filesystem directories at module-load time.
 *
 * Wave 6K Guarantees:
 *  - Single authoritative source of truth (`INASSET_DATA_DIR`) for all operational runtime artifacts:
 *    SQLite DB/WAL/SHM, document attachments, backup archives, recovery checkpoints,
 *    installation state, encrypted DB runtime config, Secret Vault & keyring, out-of-band
 *    migration jobs, upload staging, cutover/restore markers, and durable scheduler state.
 *  - Validates directory existence, permissions, write readiness, and available disk space.
 *  - NEVER silently falls back to an alternate or temporary directory when configured storage
 *    is unavailable or unwritable.
 *  - Honestly classifies ephemeral container overlays vs. persistent host/external storage.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DB_DIR = process.env.INASSET_DATA_DIR
  ? path.resolve(process.env.INASSET_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

export const DB_PATH = process.env.INASSET_DB_PATH
  ? path.resolve(process.env.INASSET_DB_PATH)
  : path.resolve(DB_DIR, 'inasset.db');

export const INSTALLATION_STATE_PATH = process.env.INASSET_INSTALLATION_STATE_PATH
  ? path.resolve(process.env.INASSET_INSTALLATION_STATE_PATH)
  : path.resolve(DB_DIR, 'installation-state.json');

export const DOCS_DIR = path.resolve(DB_DIR, 'asset-documents');
export const BACKUPS_DIR = path.resolve(DB_DIR, 'backups');
export const RECOVERY_CHECKPOINTS_DIR = path.resolve(DB_DIR, 'recovery-checkpoints');
export const MIGRATION_JOBS_DIR = path.resolve(DB_DIR, 'migration-jobs');
export const STAGING_UPLOADS_DIR = path.resolve(DB_DIR, 'staging-uploads');
export const SCHEDULER_STATE_PATH = path.resolve(DB_DIR, 'scheduler-state.json');

export type StoragePersistenceClassification =
  | 'EPHEMERAL_CONTAINER'
  | 'PERSISTENT_EXTERNAL'
  | 'PERSISTENT_LOCAL'
  | 'UNKNOWN';

export interface RuntimeStoragePaths {
  dataDir: string;
  configuredViaEnv: boolean;
  sqliteDbPath: string;
  sqliteWalPath: string;
  sqliteShmPath: string;
  docsDir: string;
  backupsDir: string;
  recoveryCheckpointsDir: string;
  installationStatePath: string;
  runtimeDbConfigPath: string;
  vaultManifestPath: string;
  vaultFilePath: string;
  migrationJobsDir: string;
  stagingUploadsDir: string;
  restoreMarkerPath: string;
  schedulerStatePath: string;
  auditCheckpointPath: string;
}

export interface StorageClassificationInfo {
  classification: StoragePersistenceClassification;
  isEphemeral: boolean;
  filesystemType: string;
  mountPoint: string | null;
  deviceSource: string | null;
  insideAppSourceTree: boolean;
  sqliteCompatible: boolean;
  sqliteCompatibilityReason: string;
  explanation: string;
}

export interface DiskSpaceSummary {
  available: boolean;
  totalBytes: number | null;
  freeBytes: number | null;
  usedBytes: number | null;
  freePercent: number | null;
}

export interface RuntimeStorageValidationResult {
  ready: boolean;
  configuredViaEnv: boolean;
  dataDir: string;
  sanitizedPathDisplay: string;
  exists: boolean;
  isDirectory: boolean;
  readable: boolean;
  writable: boolean;
  atomicRenameSupported: boolean;
  permissionsOctal: string | null;
  ownerUid: number | null;
  classification: StorageClassificationInfo;
  diskSpace: DiskSpaceSummary;
  errors: string[];
  warnings: string[];
  checkedAt: string;
}

/**
 * Resolves all operational runtime storage locations rooted in the active data directory.
 * Reads `process.env.INASSET_DATA_DIR` dynamically when no override is passed so isolated
 * test fixtures and runtime restarts always resolve consistently.
 */
export function resolveRuntimeStoragePaths(overrideDataDir?: string): RuntimeStoragePaths {
  const envDataDir = process.env.INASSET_DATA_DIR?.trim() || '';
  const configuredViaEnv = !overrideDataDir && Boolean(envDataDir);
  const dataDir = overrideDataDir
    ? path.resolve(overrideDataDir)
    : envDataDir
    ? path.resolve(envDataDir)
    : DB_DIR;

  const sqliteDbPath =
    !overrideDataDir && process.env.INASSET_DB_PATH?.trim()
      ? path.resolve(process.env.INASSET_DB_PATH.trim())
      : path.resolve(dataDir, 'inasset.db');

  const installationStatePath =
    !overrideDataDir && process.env.INASSET_INSTALLATION_STATE_PATH?.trim()
      ? path.resolve(process.env.INASSET_INSTALLATION_STATE_PATH.trim())
      : path.resolve(dataDir, 'installation-state.json');

  return {
    dataDir,
    configuredViaEnv,
    sqliteDbPath,
    sqliteWalPath: `${sqliteDbPath}-wal`,
    sqliteShmPath: `${sqliteDbPath}-shm`,
    docsDir: path.resolve(dataDir, 'asset-documents'),
    backupsDir: path.resolve(dataDir, 'backups'),
    recoveryCheckpointsDir: path.resolve(dataDir, 'recovery-checkpoints'),
    installationStatePath,
    runtimeDbConfigPath: path.resolve(dataDir, 'db-runtime.enc.json'),
    vaultManifestPath: path.resolve(dataDir, 'secrets-keyring.manifest.json'),
    vaultFilePath: path.resolve(dataDir, 'secrets-vault.enc.json'),
    migrationJobsDir: path.resolve(dataDir, 'migration-jobs'),
    stagingUploadsDir: path.resolve(dataDir, 'staging-uploads'),
    restoreMarkerPath: path.resolve(dataDir, '.restore-in-progress.json'),
    schedulerStatePath: path.resolve(dataDir, 'scheduler-state.json'),
    auditCheckpointPath: path.resolve(dataDir, 'audit-ledger-checkpoints.json'),
  };
}

/**
 * Formats a server filesystem path cleanly for administrative display without leaking
 * environment credentials or home usernames unnecessarily.
 */
export function sanitizePathForDisplay(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const cwd = path.resolve(process.cwd());
  if (resolved === cwd) return '<app-root>';
  if (resolved.startsWith(cwd + path.sep)) {
    return `<app-root>/${resolved.slice(cwd.length + 1).replace(/\\/g, '/')}`;
  }
  return resolved;
}

function isRunningInContainerHeuristic(): boolean {
  try {
    if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) {
      return true;
    }
    if (fs.existsSync('/proc/1/cgroup')) {
      const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
      if (/docker|kubepods|containerd|lxc|podman|cloudrun|gvisor/i.test(cgroup)) {
        return true;
      }
    }
  } catch {
    // Ignore non-Linux / restricted /proc environments
  }
  return Boolean(
    process.env.K_SERVICE ||
      process.env.CLOUD_RUN_JOB ||
      process.env.KUBERNETES_SERVICE_HOST ||
      process.env.GOOGLE_CLOUD_WORKSTATIONS ||
      process.env.AISTUDIO_ENV
  );
}

interface LinuxMountEntry {
  source: string;
  mountPoint: string;
  fsType: string;
  options: string;
}

function readLinuxMountForPath(targetPath: string): LinuxMountEntry | null {
  if (process.platform !== 'linux') return null;
  try {
    if (!fs.existsSync('/proc/mounts')) return null;
    const raw = fs.readFileSync('/proc/mounts', 'utf8');
    const resolved = path.resolve(targetPath);
    let best: LinuxMountEntry | null = null;
    for (const line of raw.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [source, mountPointRaw, fsType, options] = parts;
      const mountPoint = mountPointRaw.replace(/\\040/g, ' ');
      const matches =
        mountPoint === '/' ||
        resolved === mountPoint ||
        resolved.startsWith(mountPoint.endsWith('/') ? mountPoint : `${mountPoint}/`);
      if (matches && (!best || mountPoint.length > best.mountPoint.length)) {
        best = { source, mountPoint, fsType, options };
      }
    }
    return best;
  } catch {
    return null;
  }
}

const EPHEMERAL_FS_TYPES = new Set([
  'overlay',
  'overlayfs',
  'tmpfs',
  'ramfs',
  'aufs',
  '9p',
  'fuse.overlayfs',
  'squashfs',
]);

const NETWORK_OR_EXTERNAL_FS_TYPES = new Set([
  'nfs',
  'nfs4',
  'cifs',
  'smb3',
  'smbfs',
  'fuse.gcsfuse',
  'fuse.s3fs',
  'glusterfs',
  'ceph',
  'lustre',
  'efs',
]);

/**
 * Honestly classifies whether a target directory resides on ephemeral container storage,
 * persistent local host storage, or persistent external/network storage.
 */
export function classifyStoragePath(targetPath: string): StorageClassificationInfo {
  const resolved = path.resolve(targetPath);
  const cwd = path.resolve(process.cwd());
  const insideAppSourceTree =
    resolved === cwd || resolved.startsWith(cwd + path.sep);

  // Explicit operator/environment override for known ephemeral test/container harnesses
  const envHint = String(process.env.INASSET_STORAGE_CLASS_OVERRIDE || '').trim().toUpperCase();
  if (envHint === 'EPHEMERAL_CONTAINER') {
    return {
      classification: 'EPHEMERAL_CONTAINER',
      isEphemeral: true,
      filesystemType: 'container-overlay',
      mountPoint: '/',
      deviceSource: 'ephemeral',
      insideAppSourceTree,
      sqliteCompatible: true,
      sqliteCompatibilityReason: 'Container overlay supports SQLite locally, but data is ephemeral and lost on container recreation.',
      explanation: 'Environment explicitly classified as ephemeral container storage.',
    };
  }

  if (process.platform === 'win32') {
    const isUncShare = resolved.startsWith('\\\\');
    return {
      classification: isUncShare ? 'PERSISTENT_EXTERNAL' : 'PERSISTENT_LOCAL',
      isEphemeral: false,
      filesystemType: isUncShare ? 'SMB/UNC' : 'NTFS/Local',
      mountPoint: path.parse(resolved).root || null,
      deviceSource: isUncShare ? 'UNC' : 'local-disk',
      insideAppSourceTree,
      sqliteCompatible: !isUncShare,
      sqliteCompatibilityReason: isUncShare
        ? 'SMB/UNC network shares do not safely support SQLite WAL/SHM file locking; use local NTFS disk for SQLite or switch to Microsoft SQL Server.'
        : 'Local Windows NTFS volume supports SQLite WAL locking and atomic renames.',
      explanation: isUncShare
        ? 'Network UNC share detected on Windows host (unsuitable for SQLite database files; suitable only for archived backups).'
        : insideAppSourceTree
        ? 'Local Windows host filesystem inside application directory. Recommend configuring INASSET_DATA_DIR outside the application folder (e.g., C:\\ProgramData\\AssetPlus\\data).'
        : 'Persistent local Windows host directory independent of application source files.',
    };
  }

  const mount = readLinuxMountForPath(resolved);
  const inContainer = isRunningInContainerHeuristic();

  if (mount) {
    const fsLower = mount.fsType.toLowerCase();
    const sourceLower = mount.source.toLowerCase();

    if (NETWORK_OR_EXTERNAL_FS_TYPES.has(fsLower)) {
      return {
        classification: 'PERSISTENT_EXTERNAL',
        isEphemeral: false,
        filesystemType: mount.fsType,
        mountPoint: mount.mountPoint,
        deviceSource: mount.source,
        insideAppSourceTree,
        sqliteCompatible: false,
        sqliteCompatibilityReason: `Network/FUSE filesystem (${mount.fsType}) does not guarantee POSIX byte-range/WAL lock semantics required by SQLite. Use local block storage for SQLite or deploy on Microsoft SQL Server.`,
        explanation: `Mounted external/network filesystem (${mount.fsType} at ${mount.mountPoint}).`,
      };
    }

    const isEphemeralMount =
      EPHEMERAL_FS_TYPES.has(fsLower) ||
      (sourceLower === 'none' && mount.mountPoint === '/') ||
      (inContainer && mount.mountPoint === '/');

    if (isEphemeralMount) {
      return {
        classification: 'EPHEMERAL_CONTAINER',
        isEphemeral: true,
        filesystemType: mount.fsType,
        mountPoint: mount.mountPoint,
        deviceSource: mount.source,
        insideAppSourceTree,
        sqliteCompatible: fsLower !== 'squashfs',
        sqliteCompatibilityReason:
          fsLower === 'squashfs'
            ? 'Read-only squashfs cannot host SQLite databases.'
            : 'Ephemeral container layer allows SQLite execution, but all data is lost when the container is recreated.',
        explanation:
          'Directory resides on an ephemeral container filesystem (overlay/tmpfs/root container layer). Data written here will be lost whenever the container is recreated or recycled. Download external backups regularly or deploy with a persistent host volume / INASSET_DATA_DIR.',
      };
    }

    // Dedicated volume mounted inside a container (not root '/') -> persistent mounted volume
    if (inContainer && mount.mountPoint !== '/' && !EPHEMERAL_FS_TYPES.has(fsLower)) {
      return {
        classification: 'PERSISTENT_EXTERNAL',
        isEphemeral: false,
        filesystemType: mount.fsType,
        mountPoint: mount.mountPoint,
        deviceSource: mount.source,
        insideAppSourceTree,
        sqliteCompatible: true,
        sqliteCompatibilityReason: `Dedicated block volume (${mount.fsType}) supports POSIX locks and SQLite WAL mode.`,
        explanation: `Dedicated mounted volume (${mount.fsType} at ${mount.mountPoint}) independent of container root layer.`,
      };
    }

    return {
      classification: 'PERSISTENT_LOCAL',
      isEphemeral: false,
      filesystemType: mount.fsType,
      mountPoint: mount.mountPoint,
      deviceSource: mount.source,
      insideAppSourceTree,
      sqliteCompatible: true,
      sqliteCompatibilityReason: `Local host filesystem (${mount.fsType}) supports POSIX locks and SQLite WAL mode.`,
      explanation: insideAppSourceTree
        ? `Local host filesystem (${mount.fsType}) inside application folder. Configure INASSET_DATA_DIR outside the application source tree for upgrade safety.`
        : `Persistent local host filesystem (${mount.fsType} at ${mount.mountPoint}) independent of application source files.`,
    };
  }

  return {
    classification: inContainer ? 'EPHEMERAL_CONTAINER' : 'UNKNOWN',
    isEphemeral: inContainer,
    filesystemType: 'unknown',
    mountPoint: null,
    deviceSource: null,
    insideAppSourceTree,
    sqliteCompatible: true,
    sqliteCompatibilityReason: 'Filesystem mount metadata unavailable; verify local block-storage compatibility before production SQLite deployment.',
    explanation: inContainer
      ? 'Container runtime detected without verified persistent mount metadata. Treat storage as ephemeral until a persistent volume is verified.'
      : 'Filesystem persistence metadata could not be determined on this host.',
  };
}

export function inspectDiskSpace(targetPath: string): DiskSpaceSummary {
  try {
    let probePath = path.resolve(targetPath);
    while (!fs.existsSync(probePath)) {
      const parent = path.dirname(probePath);
      if (parent === probePath) break;
      probePath = parent;
    }
    if (typeof (fs as any).statfsSync === 'function') {
      const stats = (fs as any).statfsSync(probePath);
      const bsize = Number(stats.bsize || 0);
      const blocks = Number(stats.blocks || 0);
      const bavail = Number(stats.bavail ?? stats.bfree ?? 0);
      const totalBytes = bsize * blocks;
      const freeBytes = bsize * bavail;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const freePercent = totalBytes > 0 ? Number(((freeBytes / totalBytes) * 100).toFixed(1)) : null;
      return {
        available: true,
        totalBytes,
        freeBytes,
        usedBytes,
        freePercent,
      };
    }
  } catch {
    // Non-fatal on platforms without statfsSync
  }
  return {
    available: false,
    totalBytes: null,
    freeBytes: null,
    usedBytes: null,
    freePercent: null,
  };
}

/**
 * Validates directory existence, type, ownership/permissions, atomic write readiness,
 * disk space, and persistence classification.
 *
 * NEVER silently falls back to an alternate path if `INASSET_DATA_DIR` is explicitly
 * configured and unavailable or unwritable.
 */
export function validateRuntimeDataDirectory(options?: {
  dataDir?: string;
  createIfMissing?: boolean;
  explicitEnvConfigured?: boolean;
}): RuntimeStorageValidationResult {
  const checkedAt = new Date().toISOString();
  const envConfigured =
    options?.explicitEnvConfigured !== undefined
      ? Boolean(options.explicitEnvConfigured)
      : !options?.dataDir && Boolean(process.env.INASSET_DATA_DIR?.trim());
  const resolvedDir = path.resolve(
    options?.dataDir ||
      (process.env.INASSET_DATA_DIR?.trim()
        ? process.env.INASSET_DATA_DIR.trim()
        : DB_DIR)
  );
  const errors: string[] = [];
  const warnings: string[] = [];

  let exists = false;
  let isDirectory = false;
  let readable = false;
  let writable = false;
  let atomicRenameSupported = false;
  let permissionsOctal: string | null = null;
  let ownerUid: number | null = null;

  try {
    if (!fs.existsSync(resolvedDir)) {
      if (options?.createIfMissing !== false) {
        const parent = path.dirname(resolvedDir);
        // When INASSET_DATA_DIR is explicitly configured, refuse to silently mask a missing parent drive/mount
        if (envConfigured && !fs.existsSync(parent)) {
          errors.push(
            `Configured INASSET_DATA_DIR parent path "${parent}" does not exist or its storage mount is unavailable. Refusing to fall back to an alternate directory.`
          );
        } else {
          fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
        }
      } else {
        errors.push(`Runtime data directory "${resolvedDir}" does not exist.`);
      }
    }

    if (fs.existsSync(resolvedDir)) {
      exists = true;
      const stat = fs.statSync(resolvedDir);
      isDirectory = stat.isDirectory();
      permissionsOctal = (stat.mode & 0o777).toString(8).padStart(3, '0');
      ownerUid = typeof stat.uid === 'number' ? stat.uid : null;
      if (!isDirectory) {
        errors.push(`Configured runtime data path "${resolvedDir}" is not a directory.`);
      }
    }
  } catch (err: any) {
    errors.push(
      `Unable to access or create runtime data directory "${resolvedDir}": ${err?.message || 'filesystem error'}`
    );
  }

  if (exists && isDirectory) {
    try {
      fs.accessSync(resolvedDir, fs.constants.R_OK);
      readable = true;
    } catch (err: any) {
      errors.push(`Runtime data directory is not readable: ${err?.message || 'permission denied'}`);
    }

    try {
      fs.accessSync(resolvedDir, fs.constants.W_OK);
      const probeSrc = path.join(
        resolvedDir,
        `.inasset-write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`
      );
      const probeDst = `${probeSrc}.renamed`;
      try {
        const fd = fs.openSync(probeSrc, 'w', 0o600);
        try {
          fs.writeSync(fd, 'ok', 0, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        writable = true;
        fs.renameSync(probeSrc, probeDst);
        atomicRenameSupported = true;
      } finally {
        if (fs.existsSync(probeSrc)) {
          try {
            fs.unlinkSync(probeSrc);
          } catch {}
        }
        if (fs.existsSync(probeDst)) {
          try {
            fs.unlinkSync(probeDst);
          } catch {}
        }
      }
    } catch (err: any) {
      errors.push(
        `Runtime data directory "${resolvedDir}" failed write/fsync/atomic-rename verification: ${err?.message || 'permission denied'}`
      );
    }
  }

  const classification = classifyStoragePath(resolvedDir);
  const diskSpace = inspectDiskSpace(resolvedDir);

  if (classification.isEphemeral) {
    warnings.push(
      'Application storage is running on an ephemeral container filesystem. All runtime data will be lost when the container is recycled unless backed up externally or deployed with persistent storage (INASSET_DATA_DIR).'
    );
  }
  if (!classification.sqliteCompatible) {
    warnings.push(classification.sqliteCompatibilityReason);
  }
  if (classification.insideAppSourceTree && !classification.isEphemeral) {
    warnings.push(
      'Runtime data directory is inside the application source directory. Set INASSET_DATA_DIR to a dedicated persistent folder outside source/build files.'
    );
  }
  if (diskSpace.available && diskSpace.freeBytes !== null && diskSpace.freeBytes < 256 * 1024 * 1024) {
    warnings.push('Available free disk space in the runtime data volume is below 256 MB.');
  }

  const ready = errors.length === 0 && exists && isDirectory && readable && writable && atomicRenameSupported;

  return {
    ready,
    configuredViaEnv: envConfigured,
    dataDir: resolvedDir,
    sanitizedPathDisplay: sanitizePathForDisplay(resolvedDir),
    exists,
    isDirectory,
    readable,
    writable,
    atomicRenameSupported,
    permissionsOctal,
    ownerUid,
    classification,
    diskSpace,
    errors,
    warnings,
    checkedAt,
  };
}

/**
 * Explicitly ensures all centralized local application storage directories exist
 * when needed by SQLite storage, document storage, backups, checkpoints, or staging.
 */
export function ensureDataDirectories(overrideDataDir?: string): RuntimeStoragePaths {
  const paths = resolveRuntimeStoragePaths(overrideDataDir);
  const validation = validateRuntimeDataDirectory({
    dataDir: paths.dataDir,
    createIfMissing: true,
    explicitEnvConfigured: paths.configuredViaEnv,
  });
  if (!validation.ready) {
    throw new Error(
      `Configured persistent data storage is unavailable (${paths.dataDir}): ${validation.errors.join(' ')}`
    );
  }

  for (const dir of [
    paths.dataDir,
    paths.docsDir,
    paths.backupsDir,
    paths.recoveryCheckpointsDir,
    paths.migrationJobsDir,
    paths.stagingUploadsDir,
  ]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  return paths;
}
