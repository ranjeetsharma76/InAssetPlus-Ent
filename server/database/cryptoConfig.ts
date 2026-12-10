/**
 * Encrypted Runtime Configuration Manager (Strictly Bridged to INDOZUKI Secret Management Service v2)
 *
 * Production runtime SQL Server credentials are stored EXCLUSIVELY inside the centralized two-level
 * RMK/DEK Secret Management Service (`db.mssql.primary`), completely outside SQLite.
 *
 * Phase 1 Hardening Guarantees:
 *   • Legacy plaintext `data/.inasset-config.key` fallback is RETIRED in production.
 *   • Production runtime path (`RUNTIME_CONFIG_PATH`) NEVER falls back to v1 encryption or local keyfiles;
 *     if Secret Management Service is locked or uninitialized, credential operations fail closed cleanly.
 *   • Passwords are NEVER written in plaintext or returned to clients.
 *   • Isolated custom-path unit tests remain supported via explicit key material or ephemeral in-memory test key
 *     (zero plaintext keyfiles written to disk).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DB_DIR } from './paths.ts';
import {
  getSecretManagementService,
  SYSTEM_SECRET_IDS,
  VaultLockedError,
} from '../secrets/secretManagementService.ts';
import {
  CutoverAuditEntry,
  DatabaseDialect,
  DocumentStorageMode,
  EncryptedRuntimeConfig,
  MssqlConnectionConfig,
  SanitizedMssqlProfile,
} from './types.ts';

export const RUNTIME_CONFIG_PATH = path.resolve(DB_DIR, 'db-runtime.enc.json');

const DEFAULT_RUNTIME_CONFIG: EncryptedRuntimeConfig = {
  version: 2,
  activeProvider: (process.env.DB_PROVIDER === 'mssql' ? 'mssql' : 'sqlite') as DatabaseDialect,
  documentStorageMode: 'filesystem',
  cutoverHistory: [],
};

// Ephemeral in-memory key strictly for isolated non-production custom-path unit tests (never persisted to disk)
const EPHEMERAL_TEST_FALLBACK_KEY = crypto.randomBytes(32);

export interface MasterKeyStatus {
  source: 'secret_management_service';
  envVarName: string;
  productionRecommended: boolean;
  managedHierarchy: boolean;
  vaultState: string;
  protectorDisplayName: string;
  activeRmkVersion: number;
  activeDekVersion: number;
}

/**
 * Resolves encryption key strictly for explicit-key or isolated custom-path unit tests.
 * NEVER reads or creates `data/.inasset-config.key` on disk.
 */
function resolveIsolatedTestKey(customKeyMaterial?: string): Buffer {
  if (customKeyMaterial && customKeyMaterial.trim().length >= 16) {
    return crypto.scryptSync(customKeyMaterial.trim(), 'inasset-db-vault-v1', 32);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Legacy v1 encryption fallback has been retired in production. Use SecretManagementService (v2 RMK/DEK).'
    );
  }
  return Buffer.from(EPHEMERAL_TEST_FALLBACK_KEY);
}

/**
 * Reports active encryption status strictly from SecretManagementService v2.
 * Never falls back to legacy `.inasset-config.key` files.
 */
export function getMasterKeyStatus(): MasterKeyStatus {
  const svc = getSecretManagementService();
  const status = svc.getStatus();
  return {
    source: 'secret_management_service',
    envVarName: status.protector.displayName,
    productionRecommended: status.protector.productionGrade && status.vaultState === 'HEALTHY',
    managedHierarchy: true,
    vaultState: status.vaultState,
    protectorDisplayName: status.protector.displayName,
    activeRmkVersion: status.activeRmkVersion,
    activeDekVersion: status.activeDekVersion,
  };
}

/**
 * Helper retained strictly for isolated unit tests & legacy migration test fixtures.
 * Never writes or reads `.inasset-config.key` on disk.
 */
export function encryptSecretPayload<T>(
  payload: T,
  customKeyMaterial?: string
): { iv: string; authTag: string; ciphertext: string } {
  const key = resolveIsolatedTestKey(customKeyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  plaintext.fill(0);
  key.fill(0);
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptSecretPayload<T>(
  envelope: { iv: string; authTag: string; ciphertext: string },
  customKeyMaterial?: string
): T {
  const key = resolveIsolatedTestKey(customKeyMaterial);
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const authTag = Buffer.from(envelope.authTag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      return JSON.parse(decrypted.toString('utf8')) as T;
    } finally {
      decrypted.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export function readRuntimeConfig(configPath = RUNTIME_CONFIG_PATH): EncryptedRuntimeConfig {
  try {
    if (!fs.existsSync(configPath)) {
      return { ...DEFAULT_RUNTIME_CONFIG, cutoverHistory: [] };
    }
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as EncryptedRuntimeConfig;
    return {
      ...DEFAULT_RUNTIME_CONFIG,
      ...parsed,
      cutoverHistory: Array.isArray(parsed.cutoverHistory) ? parsed.cutoverHistory : [],
    };
  } catch {
    return { ...DEFAULT_RUNTIME_CONFIG, cutoverHistory: [] };
  }
}

export function writeRuntimeConfig(
  config: EncryptedRuntimeConfig,
  configPath = RUNTIME_CONFIG_PATH
): void {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${configPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
}

export function sanitizeMssqlProfile(
  profile: MssqlConnectionConfig,
  meta?: Partial<SanitizedMssqlProfile>
): SanitizedMssqlProfile {
  return {
    server: profile.server,
    port: profile.port,
    database: profile.database,
    instanceName: profile.instanceName || undefined,
    authMode: profile.authMode,
    username: profile.username || undefined,
    hasPassword: Boolean(profile.password && profile.password.length > 0),
    domain: profile.domain || undefined,
    encrypt: profile.encrypt,
    trustServerCertificate: profile.trustServerCertificate,
    connectionTimeoutMs: profile.connectionTimeoutMs,
    requestTimeoutMs: profile.requestTimeoutMs,
    savedAt: meta?.savedAt,
    lastTestedAt: meta?.lastTestedAt,
    lastTestSuccess: meta?.lastTestSuccess,
    lastServerVersion: meta?.lastServerVersion,
  };
}

function isProductionRuntimeConfigPath(configPath: string): boolean {
  return path.resolve(configPath) === path.resolve(RUNTIME_CONFIG_PATH);
}

export function saveEncryptedMssqlProfile(
  profile: MssqlConnectionConfig,
  testInfo?: { testedAt?: string; success?: boolean; serverVersion?: string },
  configPath = RUNTIME_CONFIG_PATH,
  actor = 'admin:db_migration'
): SanitizedMssqlProfile {
  const current = readRuntimeConfig(configPath);

  // Production runtime config path MUST ALWAYS use SecretManagementService v2 (zero v1 fallback!)
  if (isProductionRuntimeConfigPath(configPath)) {
    const svc = getSecretManagementService();
    if (!svc.isUnlocked()) {
      throw new VaultLockedError(
        svc.getVaultState() === 'LOCKED_RECOVERY_REQUIRED'
          ? 'Cannot modify SQL Server credentials while Secret Vault is in Locked Recovery Mode. Restore from a Protected Key Backup first.'
          : 'Secret Management Service v2 is not unlocked. Legacy plaintext keyfile fallback has been retired.'
      );
    }

    let effectivePassword = profile.password;
    if (!effectivePassword || effectivePassword.trim() === '') {
      const existing = svc.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE);
      if (existing?.sensitiveValues?.password) {
        effectivePassword = existing.sensitiveValues.password;
      }
    }

    const fullProfile: MssqlConnectionConfig = {
      ...profile,
      password: effectivePassword,
    };

    const now = new Date().toISOString();
    const sanitized = sanitizeMssqlProfile(fullProfile, {
      savedAt: now,
      lastTestedAt: testInfo?.testedAt ?? current.profileMeta?.lastTestedAt,
      lastTestSuccess: testInfo?.success ?? current.profileMeta?.lastTestSuccess,
      lastServerVersion: testInfo?.serverVersion ?? current.profileMeta?.lastServerVersion,
    });

    svc.upsertSecretSync({
      id: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
      name: `SQL Server Profile (${fullProfile.database})`,
      category: 'database',
      description: 'Primary Microsoft SQL Server deployment & migration connection profile.',
      metadata: {
        server: fullProfile.server,
        port: fullProfile.port,
        database: fullProfile.database,
        instanceName: fullProfile.instanceName || '',
        authMode: fullProfile.authMode,
        username: fullProfile.username || '',
        domain: fullProfile.domain || '',
        encrypt: fullProfile.encrypt,
        trustServerCertificate: fullProfile.trustServerCertificate,
        connectionTimeoutMs: fullProfile.connectionTimeoutMs || 15000,
        requestTimeoutMs: fullProfile.requestTimeoutMs || 60000,
      },
      sensitiveValues: {
        password: fullProfile.password || '',
      },
      preserveExistingSensitiveFields: true,
      actor,
    });

    const next: EncryptedRuntimeConfig & { secretVaultRef?: string } = {
      ...current,
      version: 2,
      secretVaultRef: SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE,
      encryptedMssqlProfile: undefined,
      profileMeta: sanitized,
    };

    writeRuntimeConfig(next, configPath);
    return sanitized;
  }

  // Isolated custom-path unit test path (never touches production RUNTIME_CONFIG_PATH or disk keyfiles)
  let effectivePassword = profile.password;
  if ((!effectivePassword || effectivePassword.trim() === '') && current.encryptedMssqlProfile) {
    const existing = decryptSecretPayload<MssqlConnectionConfig>(current.encryptedMssqlProfile);
    effectivePassword = existing.password;
  }

  const fullProfile: MssqlConnectionConfig = {
    ...profile,
    password: effectivePassword,
  };

  const now = new Date().toISOString();
  const sanitized = sanitizeMssqlProfile(fullProfile, {
    savedAt: now,
    lastTestedAt: testInfo?.testedAt ?? current.profileMeta?.lastTestedAt,
    lastTestSuccess: testInfo?.success ?? current.profileMeta?.lastTestSuccess,
    lastServerVersion: testInfo?.serverVersion ?? current.profileMeta?.lastServerVersion,
  });

  const next: EncryptedRuntimeConfig = {
    ...current,
    encryptedMssqlProfile: encryptSecretPayload(fullProfile),
    profileMeta: sanitized,
  };

  writeRuntimeConfig(next, configPath);
  return sanitized;
}

export function getDecryptedMssqlProfile(
  configPath = RUNTIME_CONFIG_PATH
): MssqlConnectionConfig | null {
  if (isProductionRuntimeConfigPath(configPath)) {
    const svc = getSecretManagementService();
    if (svc.getVaultState() === 'LOCKED_RECOVERY_REQUIRED') {
      throw new VaultLockedError(
        'Secret Vault is in Locked Recovery Mode; SQL Server credentials cannot be decrypted until recovery completes.'
      );
    }
    if (svc.isUnlocked()) {
      const secret = svc.getDecryptedSecretInternal(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE);
      if (secret) {
        const m = secret.metadata;
        return {
          server: String(m.server || ''),
          port: Number(m.port || 1433),
          database: String(m.database || ''),
          instanceName: m.instanceName ? String(m.instanceName) : undefined,
          authMode: (String(m.authMode || 'sql') as any) || 'sql',
          username: m.username ? String(m.username) : '',
          password: secret.sensitiveValues.password || '',
          domain: m.domain ? String(m.domain) : undefined,
          encrypt: m.encrypt !== false,
          trustServerCertificate: Boolean(m.trustServerCertificate),
          connectionTimeoutMs: Number(m.connectionTimeoutMs || 15000),
          requestTimeoutMs: Number(m.requestTimeoutMs || 60000),
        };
      }
    }

    // Do NOT silently fall back to legacy v1 encryptedMssqlProfile / .inasset-config.key on production path.
    // Explicit hosting environment variables remain supported when no vault profile is stored.
    if (process.env.MSSQL_SERVER && process.env.MSSQL_DATABASE) {
      return {
        server: process.env.MSSQL_SERVER,
        port: Number(process.env.MSSQL_PORT || 1433),
        database: process.env.MSSQL_DATABASE,
        instanceName: process.env.MSSQL_INSTANCE || undefined,
        authMode: (process.env.MSSQL_AUTH_MODE as any) || 'sql',
        username: process.env.MSSQL_USER || '',
        password: process.env.MSSQL_PASSWORD || '',
        domain: process.env.MSSQL_DOMAIN || undefined,
        encrypt: process.env.MSSQL_ENCRYPT !== 'false',
        trustServerCertificate: process.env.MSSQL_TRUST_SERVER_CERT === 'true',
        connectionTimeoutMs: Number(process.env.MSSQL_CONNECT_TIMEOUT_MS || 15000),
        requestTimeoutMs: Number(process.env.MSSQL_REQUEST_TIMEOUT_MS || 60000),
      };
    }

    return null;
  }

  // Isolated custom-path unit test path
  const current = readRuntimeConfig(configPath);
  if (current.encryptedMssqlProfile) {
    return decryptSecretPayload<MssqlConnectionConfig>(current.encryptedMssqlProfile);
  }
  return null;
}

export function getSanitizedMssqlProfile(
  configPath = RUNTIME_CONFIG_PATH
): SanitizedMssqlProfile | null {
  const current = readRuntimeConfig(configPath);
  if (current.profileMeta) {
    return current.profileMeta;
  }
  if (isProductionRuntimeConfigPath(configPath)) {
    const svc = getSecretManagementService();
    const metaRec = svc.getSecretMetadata(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE);
    if (metaRec) {
      const m = metaRec.metadata;
      return {
        server: String(m.server || ''),
        port: Number(m.port || 1433),
        database: String(m.database || ''),
        instanceName: m.instanceName ? String(m.instanceName) : undefined,
        authMode: (String(m.authMode || 'sql') as any) || 'sql',
        username: m.username ? String(m.username) : undefined,
        hasPassword: metaRec.sensitiveFieldNames.includes('password'),
        domain: m.domain ? String(m.domain) : undefined,
        encrypt: m.encrypt !== false,
        trustServerCertificate: Boolean(m.trustServerCertificate),
        connectionTimeoutMs: Number(m.connectionTimeoutMs || 15000),
        requestTimeoutMs: Number(m.requestTimeoutMs || 60000),
        savedAt: metaRec.updatedAt,
      };
    }
  }
  try {
    const envProfile = getDecryptedMssqlProfile(configPath);
    return envProfile ? sanitizeMssqlProfile(envProfile) : null;
  } catch {
    return null;
  }
}

export function clearSavedMssqlProfile(configPath = RUNTIME_CONFIG_PATH, actor = 'admin:db_migration'): void {
  const current = readRuntimeConfig(configPath);
  if (current.activeProvider === 'mssql') {
    throw new Error('Cannot remove SQL Server profile while SQL Server is the active database. Rollback to SQLite first.');
  }
  if (isProductionRuntimeConfigPath(configPath)) {
    const svc = getSecretManagementService();
    if (svc.isUnlocked()) {
      svc.deleteSecret(SYSTEM_SECRET_IDS.PRIMARY_MSSQL_PROFILE, actor);
    }
  }
  const next: EncryptedRuntimeConfig & { secretVaultRef?: string } = {
    ...current,
    secretVaultRef: undefined,
    encryptedMssqlProfile: undefined,
    profileMeta: undefined,
  };
  writeRuntimeConfig(next, configPath);
}

export function recordCutoverState(params: {
  toProvider: DatabaseDialect;
  databaseName: string;
  sqlitePath?: string;
  isRollback?: boolean;
  documentStorageMode?: DocumentStorageMode;
  targetDocumentsDir?: string;
  jobId?: string;
  actorUserId?: number;
  actorUsername?: string;
  notes?: string;
  configPath?: string;
}): EncryptedRuntimeConfig {
  const configPath = params.configPath ?? RUNTIME_CONFIG_PATH;
  const current = readRuntimeConfig(configPath);
  const now = new Date().toISOString();
  const isRollback = params.isRollback ?? (params.toProvider === 'sqlite' && !params.jobId);
  const action: CutoverAuditEntry['action'] =
    params.toProvider === 'mssql'
      ? 'CUTOVER_TO_MSSQL'
      : isRollback
      ? 'ROLLBACK_TO_SQLITE'
      : 'CUTOVER_TO_SQLITE';

  const entry: CutoverAuditEntry = {
    id: `cutover_${crypto.randomUUID().slice(0, 8)}`,
    action,
    fromProvider: current.activeProvider,
    toProvider: params.toProvider,
    databaseName: params.databaseName,
    jobId: params.jobId,
    actorUserId: params.actorUserId,
    actorUsername: params.actorUsername,
    timestamp: now,
    notes: params.notes,
  };

  const next: EncryptedRuntimeConfig = {
    ...current,
    activeProvider: params.toProvider,
    activeSqlitePath:
      params.toProvider === 'sqlite'
        ? params.sqlitePath ?? params.databaseName ?? current.activeSqlitePath
        : current.activeSqlitePath,
    documentStorageMode: params.documentStorageMode ?? current.documentStorageMode,
    targetDocumentsDir: params.targetDocumentsDir ?? current.targetDocumentsDir,
    lastSuccessfulJobId: params.jobId ?? current.lastSuccessfulJobId,
    lastCutoverAt: !isRollback ? now : current.lastCutoverAt,
    lastRollbackAt: isRollback ? now : current.lastRollbackAt,
    cutoverHistory: [entry, ...current.cutoverHistory].slice(0, 50),
  };

  writeRuntimeConfig(next, configPath);
  return next;
}
