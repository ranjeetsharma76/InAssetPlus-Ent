/**
 * Wave 3A — Enterprise Installation Prerequisite & Compatibility Evaluator
 *
 * Performs read-only / non-destructive checks for:
 *  - Runtime compatibility (Node.js version, node:sqlite, mssql driver)
 *  - Database connectivity & provider readiness
 *  - Storage availability & directory write permissions (data/, backups/, asset-documents/)
 *  - Required configuration integrity
 *  - Secret protection availability & production-grade key protector readiness
 *  - Database migration / schema compatibility (detects incompatible or tampered versions)
 *  - Production deployment prerequisites (host anchor, non-dev protector, secure posture)
 *
 * Security:
 *  - Strictly invoked behind an authenticated setup or recovery session.
 *  - Never exposes raw secrets, master keys, connection passwords, or unredacted env dumps.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKUPS_DIR, DB_DIR, DB_PATH, DOCS_DIR } from '../database/paths.ts';
import {
  getActiveDb,
  getActiveDialect,
  getProviderStatus,
} from '../database/providerRegistry.ts';
import type { IDatabaseProvider } from '../database/types.ts';
import {
  computeMigrationChecksum,
  getMigrationsForProvider,
} from '../database/versionedMigrations.ts';
import { getSecretManagementService } from '../secrets/secretManagementService.ts';
import { resolveEnvironmentMode } from './installationLifecycle.ts';
import {
  InstallationPrerequisiteReport,
  PrerequisiteCheckItem,
} from './types.ts';

function checkDirectoryWritable(dirPath: string): { ok: boolean; detail: string } {
  try {
    const resolved = path.resolve(dirPath);
    if (!fs.existsSync(resolved)) {
      const parent = path.dirname(resolved);
      if (fs.existsSync(parent)) {
        fs.accessSync(parent, fs.constants.R_OK | fs.constants.W_OK);
        return { ok: true, detail: `Parent directory is writable; "${path.basename(resolved)}" will be created on setup.` };
      }
      return { ok: false, detail: `Directory and its parent do not exist.` };
    }
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
    return { ok: true, detail: `Readable and writable.` };
  } catch (err: any) {
    return { ok: false, detail: err?.code ? `Access denied (${err.code}).` : 'Directory is not writable.' };
  }
}

export interface SchemaCompatibilityCheckResult {
  compatible: boolean;
  status: 'COMPATIBLE' | 'UPGRADE_AVAILABLE' | 'EMPTY' | 'INCOMPATIBLE_NEWER_SCHEMA' | 'CHECKSUM_MISMATCH' | 'UNAVAILABLE';
  appliedCount: number;
  expectedCount: number;
  latestAppliedVersion: string | null;
  latestExpectedVersion: string | null;
  detail: string;
}

export async function evaluateDatabaseSchemaCompatibility(
  providerOverride?: IDatabaseProvider | null
): Promise<SchemaCompatibilityCheckResult> {
  const dialect = providerOverride ? providerOverride.dialect : getActiveDialect();
  const expectedMigrations = getMigrationsForProvider(dialect);
  const latestExpectedVersion = expectedMigrations[expectedMigrations.length - 1]?.version ?? null;

  if (!providerOverride && getProviderStatus() !== 'READY') {
    return {
      compatible: false,
      status: 'UNAVAILABLE',
      appliedCount: 0,
      expectedCount: expectedMigrations.length,
      latestAppliedVersion: null,
      latestExpectedVersion,
      detail: 'Database provider is not currently connected.',
    };
  }

  try {
    const db = providerOverride || getActiveDb();
    const hasTable = await db.tableExists('schema_migrations');
    if (!hasTable) {
      return {
        compatible: true,
        status: 'EMPTY',
        appliedCount: 0,
        expectedCount: expectedMigrations.length,
        latestAppliedVersion: null,
        latestExpectedVersion,
        detail: 'Target database has no schema_migrations table yet (ready for initial versioned migrations).',
      };
    }

    const applied = await db.queryAll<{ version: string; checksum_sha256: string }>(
      'SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version ASC'
    );
    const expectedByVersion = new Map(expectedMigrations.map((m) => [m.version, m]));
    const latestAppliedVersion = applied[applied.length - 1]?.version ?? null;

    for (const row of applied) {
      const def = expectedByVersion.get(row.version);
      if (!def) {
        return {
          compatible: false,
          status: 'INCOMPATIBLE_NEWER_SCHEMA',
          appliedCount: applied.length,
          expectedCount: expectedMigrations.length,
          latestAppliedVersion,
          latestExpectedVersion,
          detail: `Database contains unrecognized or newer migration '${row.version}' not supported by this application build.`,
        };
      }
      const expectedChecksum = computeMigrationChecksum(def);
      const accepted = new Set([expectedChecksum, ...(def.acceptedLegacyChecksums || [])]);
      if (row.checksum_sha256 && !accepted.has(row.checksum_sha256)) {
        return {
          compatible: false,
          status: 'CHECKSUM_MISMATCH',
          appliedCount: applied.length,
          expectedCount: expectedMigrations.length,
          latestAppliedVersion,
          latestExpectedVersion,
          detail: `Migration '${row.version}' checksum mismatch detected. Database schema may have been altered externally.`,
        };
      }
    }

    if (applied.length < expectedMigrations.length) {
      return {
        compatible: true,
        status: 'UPGRADE_AVAILABLE',
        appliedCount: applied.length,
        expectedCount: expectedMigrations.length,
        latestAppliedVersion,
        latestExpectedVersion,
        detail: `${expectedMigrations.length - applied.length} non-destructive versioned migration(s) ready to apply up to ${latestExpectedVersion}.`,
      };
    }

    return {
      compatible: true,
      status: 'COMPATIBLE',
      appliedCount: applied.length,
      expectedCount: expectedMigrations.length,
      latestAppliedVersion,
      latestExpectedVersion,
      detail: `All ${applied.length} versioned migrations verified through ${latestAppliedVersion}.`,
    };
  } catch (err: any) {
    return {
      compatible: false,
      status: 'UNAVAILABLE',
      appliedCount: 0,
      expectedCount: expectedMigrations.length,
      latestAppliedVersion: null,
      latestExpectedVersion,
      detail: err?.message || 'Unable to inspect schema_migrations table.',
    };
  }
}

export async function evaluateInstallationPrerequisites(options?: {
  dataDir?: string;
  sqliteDbPath?: string;
}): Promise<InstallationPrerequisiteReport> {
  const checks: PrerequisiteCheckItem[] = [];
  const envMode = resolveEnvironmentMode();
  const isProd = envMode === 'PRODUCTION';
  const dataDir = path.resolve(options?.dataDir || DB_DIR);
  const backupsDir = path.join(dataDir, path.basename(BACKUPS_DIR));
  const docsDir = path.join(dataDir, path.basename(DOCS_DIR));
  const sqlitePath = path.resolve(options?.sqliteDbPath || DB_PATH);

  // 1. Runtime Compatibility (Node.js >= 22.13.0 for unflagged node:sqlite)
  const [majorNodeStr, minorNodeStr] = process.versions.node.split('.');
  const majorNode = Number(majorNodeStr || 0);
  const minorNode = Number(minorNodeStr || 0);
  const meetsMinNode = majorNode > 22 || (majorNode === 22 && minorNode >= 13);
  let sqliteDriverOk = false;
  try {
    await import('node:sqlite');
    sqliteDriverOk = true;
  } catch {
    sqliteDriverOk = false;
  }
  let mssqlDriverOk = false;
  try {
    await import('mssql');
    mssqlDriverOk = true;
  } catch {
    mssqlDriverOk = false;
  }

  checks.push({
    id: 'runtime-node-version',
    category: 'RUNTIME',
    label: 'Node.js Runtime & Database Drivers',
    status: meetsMinNode && sqliteDriverOk ? 'PASS' : 'FAIL',
    blocking: true,
    summary: `Node.js v${process.versions.node} (${process.platform}/${process.arch}) · node:sqlite ${sqliteDriverOk ? 'available' : 'missing'} · mssql ${mssqlDriverOk ? 'available' : 'unavailable'}`,
    remediation: !meetsMinNode ? 'Upgrade runtime host to Node.js >=22.13.0 (LTS with unflagged node:sqlite) or Node 24 LTS.' : null,
  });

  // 2. Storage Availability & Free Space
  let freeBytes: number | null = null;
  try {
    const targetForStatfs = fs.existsSync(dataDir) ? dataDir : path.dirname(dataDir);
    if (typeof fs.statfsSync === 'function' && fs.existsSync(targetForStatfs)) {
      const statfs = fs.statfsSync(targetForStatfs);
      freeBytes = Number(statfs.bavail) * Number(statfs.bsize);
    }
  } catch {
    freeBytes = null;
  }
  const freeMb = freeBytes !== null ? Math.round(freeBytes / (1024 * 1024)) : null;
  checks.push({
    id: 'storage-capacity',
    category: 'STORAGE',
    label: 'Persistent Storage Availability',
    status: freeMb === null ? 'WARN' : freeMb >= 256 ? 'PASS' : freeMb >= 64 ? 'WARN' : 'FAIL',
    blocking: freeMb !== null && freeMb < 64,
    summary:
      freeMb !== null
        ? `${freeMb.toLocaleString()} MB free disk space on application data volume.`
        : 'Disk free-space telemetry unavailable on this host OS; verify at least 500 MB free space manually.',
    remediation: freeMb !== null && freeMb < 256 ? 'Provision additional disk capacity for operational database, attachments, and backups.' : null,
  });

  // 3. Directory Permissions
  const dataPerm = checkDirectoryWritable(dataDir);
  const docsPerm = checkDirectoryWritable(docsDir);
  const backupsPerm = checkDirectoryWritable(backupsDir);
  const permsOk = dataPerm.ok && docsPerm.ok && backupsPerm.ok;
  checks.push({
    id: 'storage-permissions',
    category: 'PERMISSIONS',
    label: 'Data, Attachment & Backup Directory Permissions',
    status: permsOk ? 'PASS' : 'FAIL',
    blocking: true,
    summary: permsOk
      ? 'Application data, attachment, and backup storage directories are readable and writable.'
      : `Permission check failed — data: ${dataPerm.detail} attachments: ${docsPerm.detail} backups: ${backupsPerm.detail}`,
    remediation: permsOk ? null : 'Grant read/write permissions to the service account on the configured application data directory.',
  });

  // 4. Database Connectivity
  const activeDialect = getActiveDialect();
  const providerStatus = getProviderStatus();
  const dbReady = providerStatus === 'READY';
  const existingSqliteFile = activeDialect === 'sqlite' && fs.existsSync(sqlitePath);
  checks.push({
    id: 'database-connectivity',
    category: 'DATABASE',
    label: 'Database Provider Connectivity',
    status: dbReady ? 'PASS' : 'WARN',
    blocking: false,
    summary: dbReady
      ? `Connected to active ${activeDialect === 'mssql' ? 'Microsoft SQL Server' : 'SQLite'} provider.${existingSqliteFile ? ' Existing SQLite database file detected.' : ''}`
      : `Active dialect '${activeDialect}' is currently '${providerStatus}'. Configure and test database connectivity in Step 3.`,
    remediation: dbReady ? null : 'Configure SQLite storage or test Microsoft SQL Server connectivity in the Database Configuration step.',
  });

  // 5. Database Schema / Migration Compatibility
  const schemaCompat = await evaluateDatabaseSchemaCompatibility();
  checks.push({
    id: 'database-schema-compat',
    category: 'MIGRATIONS',
    label: 'Database Schema & Migration Compatibility',
    status: schemaCompat.compatible ? 'PASS' : schemaCompat.status === 'UNAVAILABLE' ? 'WARN' : 'FAIL',
    blocking: schemaCompat.status === 'INCOMPATIBLE_NEWER_SCHEMA' || schemaCompat.status === 'CHECKSUM_MISMATCH',
    summary: schemaCompat.detail,
    remediation: !schemaCompat.compatible && schemaCompat.status !== 'UNAVAILABLE'
      ? 'Upgrade the application binary or use the Enterprise Recovery Console to inspect/restore a compatible database.'
      : null,
  });

  // 6. Secret Protection & Key Custody Availability
  let vaultState = 'UNINITIALIZED';
  let protectorName = 'Unavailable';
  let productionGradeProtector = false;
  try {
    const st = getSecretManagementService().getStatus();
    vaultState = st.vaultState;
    protectorName = st.protector.displayName;
    productionGradeProtector = Boolean(st.protector.productionGrade);
  } catch {
    vaultState = 'UNINITIALIZED';
  }
  const vaultBlocked = vaultState === 'LOCKED_RECOVERY_REQUIRED';
  checks.push({
    id: 'secret-protection',
    category: 'SECRET_PROTECTION',
    label: 'Envelope-Encryption Secret Vault & Key Protector',
    status: vaultBlocked
      ? 'FAIL'
      : vaultState === 'HEALTHY' && (productionGradeProtector || !isProd)
      ? 'PASS'
      : 'WARN',
    blocking: vaultBlocked || (isProd && !productionGradeProtector),
    summary: vaultBlocked
      ? `Secret Vault is locked (${protectorName}). Existing key material must be recovered before continuing.`
      : `Vault state: ${vaultState} · Protector: ${protectorName} (${productionGradeProtector ? 'Production-grade' : 'Development-only custody'}).`,
    remediation: vaultBlocked
      ? 'Use the Enterprise Recovery Console to restore from a Protected Key Backup.'
      : isProd && !productionGradeProtector
      ? 'Configure a production-grade key protector (Windows DPAPI service identity, Azure Key Vault Managed Identity, or externally mounted HSM/KMS key) before production use.'
      : null,
  });

  // 7. Required Configuration Hygiene
  const memoryMb = Math.round(os.totalmem() / (1024 * 1024));
  checks.push({
    id: 'required-configuration',
    category: 'CONFIGURATION',
    label: 'Host Memory & Core Runtime Configuration',
    status: memoryMb >= 512 ? 'PASS' : 'WARN',
    blocking: false,
    summary: `Host reports ${memoryMb.toLocaleString()} MB RAM · Environment mode: ${envMode}.`,
    remediation: memoryMb < 512 ? 'Allocate at least 1 GB RAM for enterprise multi-book depreciation and reporting workloads.' : null,
  });

  // 8. Production Deployment Prerequisites
  if (isProd) {
    const hasExternalAnchor = Boolean(
      process.env.INDOZUKI_HOST_ANCHOR_PATH?.trim() || process.env.INDOZUKI_KEYSTORE_DIR?.trim()
    );
    checks.push({
      id: 'production-prerequisites',
      category: 'PRODUCTION_READINESS',
      label: 'Production Deployment Safeguards',
      status: productionGradeProtector && hasExternalAnchor ? 'PASS' : 'WARN',
      blocking: false,
      summary: `Production mode active · Key protector: ${productionGradeProtector ? 'Production-grade' : 'Requires upgrade'} · External host anchor: ${hasExternalAnchor ? 'Configured outside data/' : 'Recommended (set INDOZUKI_KEYSTORE_DIR or INDOZUKI_HOST_ANCHOR_PATH)'}.`,
      remediation: !hasExternalAnchor
        ? 'Configure INDOZUKI_KEYSTORE_DIR or INDOZUKI_HOST_ANCHOR_PATH outside the runtime data directory so complete volume loss fails closed.'
        : null,
    });
  } else {
    checks.push({
      id: 'production-prerequisites',
      category: 'PRODUCTION_READINESS',
      label: 'Environment Posture Advisory',
      status: 'PASS',
      blocking: false,
      summary: `Running in ${envMode} mode. Production deployments require NODE_ENV=production, a production-grade key protector, and external keystore placement.`,
      remediation: null,
    });
  }

  const blockingFailures = checks.filter((c) => c.blocking && c.status === 'FAIL').length;
  const warnings = checks.filter((c) => c.status === 'WARN').length;

  return {
    checkedAt: new Date().toISOString(),
    overallReady: blockingFailures === 0,
    blockingFailures,
    warnings,
    environmentMode: envMode,
    checks,
  };
}
